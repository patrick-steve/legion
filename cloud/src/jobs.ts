// The job engine: turns "this work item was assigned to <machine class>" into a
// run on one concrete unit, and handles everything after that:
// - permission gate (only listed operators, if the class has a list);
// - pool: pick a free, in-service, online unit; queue when all are busy;
// - relay progress / questions / results between the machine and the ticket;
// - on a machine fault: take the unit out of service, raise a repair ticket that
//   blocks the request, and list recent results from that unit to double-check;
// - back in service only after the unit's self-check passes.
// It knows nothing about A2A; the executor adapts JobUpdates to A2A events.

import { checkValues, describeJob, type JobSpec, type JobValues, readAnswer, refusalText, unreadableText } from "../../protocol/connector.ts";
import type { CloudMessage, JobEvent, JobRequest } from "../../protocol/protocol.ts";
import { type JiraClient, JiraError } from "./jira.ts";
import { helpDescription, PRODUCT_NAME, repairDescription, RUN_PROPERTY, runProperty, runRecord } from "./record.ts";
import type { Run, Store, StoredUnit } from "./store.ts";

export interface BridgeLink {
  isOnline(tenantId: string, unitId: string): boolean;
  send(tenantId: string, unitId: string, message: CloudMessage): boolean;
}

/** What to say when a machine type has no machine on the site (Jira lists every type as an assignee). */
export const notConnected = (name: string) =>
  `No ${name} is connected on this site yet. ${HOW_TO_CONNECT}`;
export const HOW_TO_CONNECT =
  "To connect one, a Jira admin opens ⚙ Settings → Marketplace apps → Legion machines and follows Connect a machine. To try Legion first, they can add the practice machine there with one click: a Simulation Server that Legion hosts.";

export type JobUpdate =
  | { kind: "queued"; position: number; busy: number; unit?: string }
  | { kind: "assigned"; unit: StoredUnit }
  | Exclude<JobEvent, { kind: "fault" | "needs_help" | "help_seen" }>
  /** The machine asked a person for one step; helpIssueKey is the Jira task (null if Jira isn't reachable). */
  | { kind: "needs_help"; step: string; helpIssueKey: string | null; assigneeName: string | null }
  | { kind: "fault"; reason: string; repairIssueKey: string | null }
  | { kind: "unavailable"; message: string }
  | { kind: "canceled" };

export type JobSink = (update: JobUpdate) => void;

export type StartInput = {
  tenantId: string;
  taskId: string;
  classKey: string;
  request: JobRequest;
  requestedBy: string | null;
  viaAgent: string | null;
  /** The person an AI agent proposed the run for, when requestedBy approved it. */
  actingFor?: string | null;
  invocationType: string | null;
  /** Set when an automation rule or another app assigned it (not a person). */
  requesterKind?: "automation" | "app" | null;
  requesterName?: string | null;
  /** A specific unit the requester asked for (else Legion reads one from the work item, or uses any free unit). */
  unitId?: string | null;
  /** A reason to refuse before anything else is checked (e.g. a job saved for another machine type). */
  refusal?: string;
  /** True when Legion started the run itself: questions go out as comments. */
  answerByComment?: boolean;
  jira?: JiraClient;
  sink: JobSink;
};

export type StartResult =
  | { ok: true; runId: string }
  | { ok: false; reason: "not-permitted" | "out-of-scope" | "unavailable"; message: string; runId: string };

type Job = {
  runId: string;
  tenantId: string;
  classKey: string;
  request: JobRequest;
  sink: JobSink;
  jira?: JiraClient;
  unitId?: string;
  /** Only this unit may run the job (the requester asked for it). */
  wantUnitId?: string;
  waiting: boolean;
  question?: string;
  /** An AI agent's pick for the question, waiting for a person to approve it. */
  suggestion?: Suggestion;
  answerByComment: boolean;
  /** The open help request, while the machine waits for a person. */
  /** seen: the machine saw the step done before its Jira task existed. */
  help?: { step: string; issueKey: string | null; assignee?: string | null; seen?: string };
};

/** An AI agent's answer to a machine's question. It goes to the machine only when a person approves it. */
export type Suggestion = { agentName: string; actingFor: string | null; answer: string; reason: string; at: string };

/** A help request closed this way means "not done": the job stops instead of carrying on. */
const NOT_DONE = /won'?t|wont|declin|cancel|reject|duplicate|cannot|can'?t|abandon/i;

type Logger = { warn(object: unknown, message: string): void };

export type JobManagerOptions = {
  store: Store;
  link: BridgeLink;
  classNames: Record<string, string>;
  now?: () => Date;
  newId?: () => string;
  log?: Logger;
  selfCheckTimeoutMs?: number;
};

export class JobManager {
  private store: Store;
  private link: BridgeLink;
  private classNames: Record<string, string>;
  private now: () => Date;
  private newId: () => string;
  private log: Logger;
  private selfCheckTimeoutMs: number;
  private jobs = new Map<string, Job>();
  /** A run's In Progress move, so its Done move waits for it. */
  private statusMoves = new Map<string, Promise<void>>();
  private queues = new Map<string, Job[]>();
  private selfChecks = new Map<string, (result: { passed: boolean; detail: string }) => void>();
  /** Pending Jira writes, so tests (and shutdown) can wait for them. */
  private pending = new Set<Promise<unknown>>();
  /** Jira writes still in flight per work item ("tenant issueKey"): result files, the run record. */
  private writing = new Map<string, number>();

  constructor(options: JobManagerOptions) {
    this.store = options.store;
    this.link = options.link;
    this.classNames = options.classNames;
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => crypto.randomUUID());
    this.log = options.log ?? { warn: () => {} };
    this.selfCheckTimeoutMs = options.selfCheckTimeoutMs ?? 60_000;
  }

  className(classKey: string): string {
    return this.classNames[classKey] ?? classKey;
  }

  async settled(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  private background(promise: Promise<unknown>, what: string, workItem?: { tenantId: string; issueKey: string }): void {
    const key = workItem ? `${workItem.tenantId} ${workItem.issueKey}` : undefined;
    if (key) this.writing.set(key, (this.writing.get(key) ?? 0) + 1);
    const tracked = promise.catch((error) => this.log.warn({ error: String(error) }, `[jobs] ${what} failed`));
    this.pending.add(tracked);
    void tracked.finally(() => {
      this.pending.delete(tracked);
      if (!key) return;
      const left = (this.writing.get(key) ?? 1) - 1;
      if (left > 0) this.writing.set(key, left);
      else this.writing.delete(key);
    });
  }

  /**
   * True while a run's result files or record are still being written to the
   * work item, so "finished" is never reported before they're there.
   */
  isWriting(tenantId: string, issueKey: string): boolean {
    return this.writing.has(`${tenantId} ${issueKey}`);
  }

  private event(runId: string, kind: string, text: string): void {
    this.store.addRunEvent({ runId, at: this.now().toISOString(), kind, text });
  }

  // --- start ---------------------------------------------------------------
  async start(input: StartInput): Promise<StartResult> {
    const runId = this.newId();
    const run: Run = {
      id: runId,
      tenantId: input.tenantId,
      taskId: input.taskId,
      issueKey: input.request.issueKey,
      classKey: input.classKey,
      unitId: null,
      requestedBy: input.requestedBy,
      viaAgent: input.viaAgent,
      actingFor: input.actingFor ?? null,
      invocationType: input.invocationType,
      startedAt: this.now().toISOString(),
      endedAt: null,
      outcome: "running",
      summary: null,
      repairIssueKey: null,
      requesterKind: input.requesterKind ?? null,
      requesterName: input.requesterName ?? null,
    };
    this.store.createRun(run);
    this.event(runId, "requested", `Requested: ${input.request.summary}`);

    const operators = this.store.operators(input.tenantId, input.classKey);
    if (operators.length && (!input.requestedBy || !operators.includes(input.requestedBy))) {
      const message = `Only listed operators can run the ${this.className(input.classKey)}. Ask an operator to assign it, or ask an admin to add you.`;
      this.handBack(runId, input);
      this.finishRun(runId, "rejected", message, input.jira);
      return { ok: false, reason: "not-permitted", message, runId };
    }

    const units = this.store.units(input.tenantId, input.classKey);
    const wanted = input.unitId
      ? units.find((unit) => unit.unitId === input.unitId)
      : unitNamedIn(units, `${input.request.summary}\n${input.request.description ?? ""}`, this.className(input.classKey));
    if (wanted) this.event(runId, "asked-for", `Asked for ${wanted.label} (${wanted.unitId})`);
    if (input.unitId && !wanted) {
      // Asked for one machine that can't take work here: never fall back to another one.
      const known = this.store.unit(input.tenantId, input.unitId);
      const message =
        known && !known.approved
          ? `${known.label} (${known.unitId}) is waiting for a Jira admin to approve it on Legion's admin page. Nothing ran.`
          : `There is no ${this.className(input.classKey)} called "${input.unitId}". Nothing ran.`;
      this.event(runId, "refused", message);
      this.handBack(runId, input);
      this.finishRun(runId, "rejected", message, input.jira);
      return { ok: false, reason: "unavailable", message, runId };
    }

    const refusal = input.refusal ?? this.checkRequest(input.request, wanted ? [wanted] : units, wanted ? undefined : this.className(input.classKey));
    const chosen = this.jobSpec(input.request.job, wanted ? [wanted] : units);
    if (chosen && !refusal) {
      const check = checkValues(chosen, input.request.values ?? {}, wanted?.unitId);
      this.event(runId, "job", `Job: ${chosen.label}: ${describeJob(chosen, check.values)}`);
    }
    if (refusal) {
      this.event(runId, "refused", refusal);
      this.handBack(runId, input);
      this.finishRun(runId, "rejected", refusal, input.jira);
      return { ok: false, reason: "out-of-scope", message: refusal, runId };
    }

    const job: Job = {
      runId,
      tenantId: input.tenantId,
      classKey: input.classKey,
      request: input.request,
      sink: input.sink,
      jira: input.jira,
      wantUnitId: wanted?.unitId,
      waiting: false,
      answerByComment: input.answerByComment === true,
    };
    this.jobs.set(runId, job);
    if (this.dispatchToFreeUnit(job)) return { ok: true, runId };

    const inService = this.eligible(job, units).filter(
      (unit) => unit.state !== "out-of-service" && this.link.isOnline(input.tenantId, unit.unitId),
    );
    if (inService.length) {
      const queue = this.queue(job.tenantId, job.classKey);
      queue.push(job);
      this.event(
        runId,
        "queued",
        wanted ? `Queued: waiting for ${wanted.label}, position ${queue.length}` : `Queued: all ${inService.length} busy, position ${queue.length}`,
      );
      input.sink({ kind: "queued", position: queue.length, busy: inService.length, unit: wanted?.label });
      return { ok: true, runId };
    }

    this.jobs.delete(runId);
    const message = this.unavailableMessage(input.tenantId, input.classKey, this.eligible(job, units), wanted);
    this.finishRun(runId, "failed", message, input.jira);
    return { ok: false, reason: "unavailable", message, runId };
  }

  /**
   * A refused work item must not sit on the machine as if it were queued: give it
   * back to the person who assigned it, or unassign it if a rule or app did.
   */
  private handBack(runId: string, input: StartInput): void {
    if (!input.jira) return;
    const person = input.requesterKind ? null : input.requestedBy;
    this.event(
      runId,
      "handback",
      person ? "Handed the work item back to the person who assigned it." : "Unassigned the work item so it doesn't wait on the machine.",
    );
    this.background(input.jira.assign(input.request.issueKey, person), "hand back");
  }

  /** The live run waiting on this help request, if any. */
  private jobForHelp(tenantId: string, helpIssueKey: string): Job | undefined {
    return [...this.jobs.values()].find((job) => job.tenantId === tenantId && job.help?.issueKey === helpIssueKey);
  }

  /** A job is running on this unit, or queued for it alone. */
  hasWorkFor(tenantId: string, unitId: string): boolean {
    return [...this.jobs.values()].some((job) => job.tenantId === tenantId && (job.unitId === unitId || job.wantUnitId === unitId));
  }

  /** The live (running, queued or waiting) run for a work item, if any. */
  activeRunForIssue(tenantId: string, issueKey: string): { runId: string; waiting: boolean; question?: string; machine?: string } | undefined {
    for (const job of this.jobs.values())
      if (job.tenantId === tenantId && job.request.issueKey === issueKey) {
        const machine = job.unitId ? this.store.unit(tenantId, job.unitId)?.label : undefined;
        return { runId: job.runId, waiting: job.waiting, question: job.question, ...(machine ? { machine } : {}) };
      }
    return undefined;
  }

  /** The live run each unit holds, for the machines page: its work item, and the help request it waits on. */
  liveRunsByUnit(tenantId: string): Map<string, { runId: string; issueKey: string; waiting: boolean; needsHelp: boolean; helpIssueKey: string | null }> {
    const live = new Map<string, { runId: string; issueKey: string; waiting: boolean; needsHelp: boolean; helpIssueKey: string | null }>();
    for (const job of this.jobs.values())
      if (job.tenantId === tenantId && job.unitId)
        // needsHelp from the moment the machine asks, before its Jira task exists.
        live.set(job.unitId, { runId: job.runId, issueKey: job.request.issueKey, waiting: job.waiting, needsHelp: Boolean(job.help), helpIssueKey: job.help?.issueKey ?? null });
    return live;
  }

  /**
   * A comment on the work item answers the machine's question, for runs Legion
   * started itself (Jira's agent panel isn't there for those).
   */
  answerFromComment(tenantId: string, issueKey: string, authorAccountId: string, text: string): "answered" | "not-waiting" | "not-permitted" {
    const job = [...this.jobs.values()].find(
      (candidate) => candidate.tenantId === tenantId && candidate.request.issueKey === issueKey && candidate.answerByComment && candidate.waiting,
    );
    if (!job) return "not-waiting";
    const operators = this.store.operators(tenantId, job.classKey);
    if (operators.length && !operators.includes(authorAccountId)) return "not-permitted";
    return this.answer(job.runId, text) ? "answered" : "not-waiting";
  }

  /**
   * An AI agent suggests an answer to the machine's question ("Agents propose.
   * People approve."). Nothing reaches the machine until a person approves it
   * (answerFromPanel) or gives their own answer.
   */
  suggestAnswer(
    tenantId: string,
    issueKey: string,
    input: { agentName: string; actingFor: string | null; actingForName?: string | null; answer: string; reason: string },
  ): { ok: true; question: string } | { ok: false; reason: "not-waiting" } {
    const job = this.waitingJob(tenantId, issueKey);
    if (!job) return { ok: false, reason: "not-waiting" };
    job.suggestion = {
      agentName: input.agentName,
      actingFor: input.actingFor,
      answer: input.answer,
      reason: input.reason,
      at: this.now().toISOString(),
    };
    const forWhom = input.actingForName ? `, acting for ${input.actingForName}` : "";
    this.event(
      job.runId,
      "suggest",
      `Suggested by ${input.agentName} (AI agent)${forWhom}: ${input.answer.replace(/[.\s]+$/, "")}${input.reason ? `. Reason: ${input.reason.replace(/[.\s]+$/, "")}` : ""}. Waiting for a person to approve.`,
    );
    return { ok: true, question: job.question ?? "" };
  }

  /**
   * A person answers the machine's question in Legion's panel: their own answer,
   * or the AI agent's suggestion, approved. Works for every run, whoever started it.
   */
  answerFromPanel(
    tenantId: string,
    issueKey: string,
    input: { accountId: string; name?: string | null; text?: string; approveSuggestion?: boolean },
  ): "answered" | "not-waiting" | "not-permitted" | "no-suggestion" {
    const job = this.waitingJob(tenantId, issueKey);
    if (!job) return "not-waiting";
    const operators = this.store.operators(tenantId, job.classKey);
    if (operators.length && !operators.includes(input.accountId)) return "not-permitted";
    const who = input.name || "a person";
    if (input.approveSuggestion) {
      const suggestion = job.suggestion;
      if (!suggestion) return "no-suggestion";
      return this.answer(job.runId, suggestion.answer, `suggested by ${suggestion.agentName} (AI agent), approved by ${who}`)
        ? "answered"
        : "not-waiting";
    }
    const text = input.text?.trim();
    if (!text) return "not-waiting";
    return this.answer(job.runId, text, `from ${who}`) ? "answered" : "not-waiting";
  }

  private waitingJob(tenantId: string, issueKey: string): Job | undefined {
    return [...this.jobs.values()].find(
      (candidate) => candidate.tenantId === tenantId && candidate.request.issueKey === issueKey && candidate.waiting && Boolean(candidate.unitId),
    );
  }

  /**
   * The early check on a job and its values, against the limits each unit's
   * connector announced. Refuses only when no unit could take it. The Bridge
   * checks again before running (it is the real guard); this check means a
   * request beyond the limits is refused on the ticket and never sent.
   */
  private checkRequest(request: JobRequest, units: StoredUnit[], className?: string): string | undefined {
    if (request.job === undefined && request.values === undefined) return undefined;
    const declaring = units.filter((unit) => unit.jobs.length);
    if (!declaring.length) return undefined; // older Bridges declare no jobs: the Bridge decides
    const reasons: string[] = [];
    for (const unit of declaring) {
      const spec = request.job ? unit.jobs.find((job) => job.id === request.job) : unit.jobs.length === 1 ? unit.jobs[0] : undefined;
      if (!spec) {
        if (request.job) reasons.push(`${unit.label} doesn't offer a job called "${request.job}"`);
        else return undefined; // several jobs and none named: the machine asks which
        continue;
      }
      const check = checkValues(spec, request.values ?? {}, unit.label);
      if (!check.outside.length && !check.unknown.length) return undefined;
      reasons.push(refusalText(check, unit.label));
    }
    // Any free unit would do and every one says no: when they share the same
    // limits, the limit belongs to the type ("over the Computer's limit").
    if (declaring.length > 1 && className) {
      const asType = declaring.map((unit) => {
        const spec = request.job ? unit.jobs.find((job) => job.id === request.job) : unit.jobs[0];
        return spec ? refusalText(checkValues(spec, request.values ?? {}, `the ${className}`), `the ${className}`) : undefined;
      });
      if (asType[0] && asType.every((text) => text === asType[0])) return asType[0].replace(/^Refused: the /, "Refused: The ");
    }
    return reasons[0]?.startsWith("Refused:") ? reasons[0] : `Refused: ${reasons[0]}. Nothing ran.`;
  }

  /** The job a request names, as the first unit offering it describes it. */
  private jobSpec(jobId: string | undefined, units: StoredUnit[]): JobSpec | undefined {
    for (const unit of units) {
      const spec = jobId ? unit.jobs.find((job) => job.id === jobId) : unit.jobs.length === 1 ? unit.jobs[0] : undefined;
      if (spec) return spec;
    }
    return undefined;
  }

  /**
   * Checks a job someone wants to save on a work item (the job form), before
   * anything is assigned. Values arrive as typed in the form; empty means the
   * connector's default, or a question when it runs. Same limits and the same
   * words as a refusal on the ticket.
   */
  checkJob(
    tenantId: string,
    classKey: string,
    input: { job: string; values: Record<string, string>; unitId?: string | null },
  ): { ok: true; values: JobValues; sentence: string; missing: string[] } | { ok: false; message: string } {
    const all = this.store.units(tenantId, classKey);
    const className = this.className(classKey);
    const wanted = input.unitId ? all.find((unit) => unit.unitId === input.unitId) : undefined;
    if (input.unitId && !wanted) return { ok: false, message: `There is no ${className} called "${input.unitId}".` };
    const units = wanted ? [wanted] : all;
    if (!units.length) return { ok: false, message: this.nothingConnected(tenantId, classKey) };
    const spec = this.jobSpec(input.job, units);
    if (!spec) return { ok: false, message: `${wanted ? wanted.label : `No ${className}`} offers a job called "${input.job}".` };
    const values: JobValues = {};
    for (const [key, raw] of Object.entries(input.values)) {
      const valueSpec = spec.values[key];
      if (!valueSpec || !raw.trim()) continue;
      const value = readAnswer(valueSpec, raw);
      if (value === undefined) return { ok: false, message: unreadableText(key, valueSpec, raw) };
      values[key] = value;
    }
    const refusal = this.checkRequest({ issueKey: "", summary: "", description: "", job: spec.id, values }, units, wanted ? undefined : className);
    if (refusal) return { ok: false, message: refusal };
    const check = checkValues(spec, values, (wanted ?? units[0])!.label);
    const who = wanted ? wanted.label : units.length === 1 ? units[0]!.label : `A free ${className}`;
    return {
      ok: true,
      values,
      missing: check.missing.map((key) => spec.values[key]?.label ?? key),
      sentence: `${who} will ${describeJob(spec, check.values)}.`,
    };
  }

  /** What a work item's live run is doing right now, for the panel on the work item. */
  liveState(tenantId: string, issueKey: string):
    | {
        runId: string;
        queued: boolean;
        unitId: string | null;
        question: string | null;
        suggestion: Suggestion | null;
        help: { step: string; issueKey: string | null } | null;
      }
    | undefined {
    for (const job of this.jobs.values())
      if (job.tenantId === tenantId && job.request.issueKey === issueKey)
        return {
          runId: job.runId,
          queued: !job.unitId,
          unitId: job.unitId ?? null,
          question: job.waiting ? (job.question ?? null) : null,
          suggestion: job.waiting && job.suggestion ? { ...job.suggestion } : null,
          help: job.help ? { ...job.help } : null,
        };
    return undefined;
  }

  /** The units a job may run on: the one it asked for, or the whole pool. */
  private eligible(job: Job, units: StoredUnit[]): StoredUnit[] {
    return job.wantUnitId ? units.filter((unit) => unit.unitId === job.wantUnitId) : units;
  }

  /** No approved machine of this type: say so, and name any that wait for an admin's approval. */
  private nothingConnected(tenantId: string, classKey: string): string {
    const name = this.className(classKey);
    const waiting = this.store.pendingUnits(tenantId).filter((unit) => unit.classKey === classKey);
    if (!waiting.length) return `${notConnected(name)} Nothing ran.`;
    const names = waiting.map((unit) => `${unit.label} (${unit.unitId})`).join(", ");
    return `No ${name} can take work yet: ${names} ${waiting.length === 1 ? "is" : "are"} waiting for a Jira admin to approve ${waiting.length === 1 ? "it" : "them"} on Legion's admin page. Nothing ran.`;
  }

  private unavailableMessage(tenantId: string, classKey: string, units: StoredUnit[], wanted?: StoredUnit): string {
    const name = this.className(classKey);
    if (wanted) {
      const why = wanted.state === "out-of-service" ? `out of service (${wanted.reason ?? "fault"})` : "offline";
      return `${wanted.label} was asked for, but it is ${why}. Remove "${wanted.unitId}" from the work item to use any free ${name}.`;
    }
    if (!units.length) return this.nothingConnected(tenantId, classKey);
    const parts = units.map((unit) =>
      unit.state === "out-of-service"
        ? `${unit.label}: out of service (${unit.reason ?? "fault"})`
        : `${unit.label}: offline`,
    );
    return `No ${name} is available right now. ${parts.join("; ")}.`;
  }

  private queue(tenantId: string, classKey: string): Job[] {
    const key = `${tenantId}|${classKey}`;
    let queue = this.queues.get(key);
    if (!queue) this.queues.set(key, (queue = []));
    return queue;
  }

  private dispatchToFreeUnit(job: Job): boolean {
    const candidates = this.eligible(job, this.store.units(job.tenantId, job.classKey)).filter(
      (unit) => unit.state === "ready" && this.link.isOnline(job.tenantId, unit.unitId),
    );
    for (const unit of candidates) {
      const sent = this.link.send(job.tenantId, unit.unitId, {
        type: "job-start",
        jobId: job.runId,
        unitId: unit.unitId,
        request: job.request,
      });
      if (!sent) continue;
      this.store.setUnitState(job.tenantId, unit.unitId, "busy");
      job.unitId = unit.unitId;
      this.store.updateRun(job.runId, { unitId: unit.unitId });
      this.event(job.runId, "assigned", `Picked ${unit.label} (${unit.unitId})`);
      job.sink({ kind: "assigned", unit: { ...unit, state: "busy" } });
      // A teammate moves its own ticket: In Progress while the machine works on it.
      if (job.jira) {
        const moving = this.moveWorkItem(job.runId, job.request.issueKey, job.jira, "indeterminate");
        this.statusMoves.set(job.runId, moving);
        this.background(moving, "work item status");
      }
      return true;
    }
    return false;
  }

  /** Starts queued jobs on any unit that became free. */
  pump(tenantId: string, classKey?: string): void {
    for (const [key, queue] of this.queues) {
      const [queueTenant, queueClass] = key.split("|");
      if (queueTenant !== tenantId || (classKey && queueClass !== classKey)) continue;
      // First come, first served among jobs that can run now: a job waiting for one
      // particular unit doesn't hold up jobs that any free unit can take.
      for (let index = 0; index < queue.length; ) {
        const next = queue[index];
        if (next && this.dispatchToFreeUnit(next)) queue.splice(index, 1);
        else index++;
      }
      const units = this.store.units(tenantId, queueClass);
      for (const job of [...queue]) {
        const eligible = this.eligible(job, units);
        const inService = eligible.filter((unit) => unit.state !== "out-of-service" && this.link.isOnline(tenantId, unit.unitId));
        if (inService.length) continue;
        queue.splice(queue.indexOf(job), 1);
        const wanted = job.wantUnitId ? eligible[0] : undefined;
        const message = this.unavailableMessage(tenantId, job.classKey, eligible, wanted);
        this.jobs.delete(job.runId);
        this.finishRun(job.runId, "failed", message, job.jira);
        job.sink({ kind: "unavailable", message });
      }
    }
  }

  // --- events from the machine ----------------------------------------------
  onJobEvent(tenantId: string, jobId: string, event: JobEvent): void {
    const job = this.jobs.get(jobId);
    if (!job || job.tenantId !== tenantId) return;
    switch (event.kind) {
      case "progress":
        this.event(job.runId, "progress", event.text);
        job.sink(event);
        return;
      case "ask":
        job.waiting = true;
        job.question = event.question;
        job.suggestion = undefined; // a new question: an older suggestion doesn't answer it
        this.store.updateRun(job.runId, { outcome: "waiting-for-input" });
        this.event(job.runId, "ask", `Asked: ${event.question}`);
        job.sink(event);
        return;
      case "needs_help":
        this.background(this.askForHelp(job, event.step), "help request");
        return;
      case "help_seen":
        if (!job.help) return; // already Done by a person: the machine has its go-ahead
        job.help.seen = event.seen;
        if (job.help.issueKey || !job.jira) this.background(this.helpSeen(job), "help seen");
        // else: the task is still being created; askForHelp closes it once it exists
        return;
      case "artifact":
        this.event(job.runId, "artifact", `Result: ${event.name}`);
        // Every result file lands on the work item, text or binary.
        if ((event.base64 || event.text !== undefined) && job.jira) {
          const jira = job.jira;
          const data = event.base64
            ? Uint8Array.from(Buffer.from(event.base64, "base64"))
            : new TextEncoder().encode(event.text ?? "");
          this.background(jira.attach(job.request.issueKey, event.name, event.mediaType, data), "attachment", {
            tenantId: job.tenantId,
            issueKey: job.request.issueKey,
          });
        }
        job.sink(event);
        return;
      case "done":
        this.completeJob(job, event.summary);
        return;
      case "failed":
        this.failJob(job, event.reason, event.detail);
        return;
      case "fault":
        this.faultJob(job, event.reason, event.detail);
        return;
    }
  }

  // --- help requests ---------------------------------------------------------
  /**
   * Who does the step: the person who assigned the job when they may run this
   * machine type, else its first listed operator. A rule or an app can't plug
   * anything in, so then it's an operator, or nobody (the task is unassigned).
   */
  private helperFor(job: Job): string | null {
    const run = this.store.run(job.runId);
    const person = run && !run.requesterKind ? run.requestedBy : null;
    const operators = this.store.operators(job.tenantId, job.classKey);
    if (!operators.length) return person;
    return person && operators.includes(person) ? person : (operators[0] ?? null);
  }

  private async askForHelp(job: Job, step: string): Promise<void> {
    job.help = { step, issueKey: null };
    this.store.updateRun(job.runId, { outcome: "needs-help" });
    this.event(job.runId, "help", `Needs help: ${step}`);
    const unit = job.unitId ? this.store.unit(job.tenantId, job.unitId) : undefined;
    if (!job.jira || !unit) {
      job.sink({ kind: "needs_help", step, helpIssueKey: null, assigneeName: null });
      return;
    }
    const jira = job.jira;
    // Whoever did this step for this machine (or its type) before gets it first.
    const before = this.store.fixedBefore(job.tenantId, unit.unitId, unit.classKey, "help", step);
    const helper = before?.fixedBy ?? this.helperFor(job);
    let key: string;
    try {
      key = await jira.createIssue({
        projectKey: job.request.issueKey.split("-")[0] ?? "",
        summary: `${unit.label} needs help: ${step}`,
        description: helpDescription({
          unit,
          className: this.className(unit.classKey),
          run: this.store.run(job.runId) as Run,
          step,
          fixedBefore: before,
          labelOf: (unitId) => this.store.unit(job.tenantId, unitId)?.label ?? unitId,
        }),
        labels: ["legion-help", `legion-unit-${unit.unitId}`],
      });
      this.store.recordProblem({ tenantId: job.tenantId, issueKey: key, unitId: unit.unitId, classKey: unit.classKey, kind: "help", problem: step });
    } catch (error) {
      // Without a task nobody would know, and the machine would wait for ever: stop cleanly.
      this.log.warn({ error: String(error) }, "[jobs] could not create the help request");
      if (!this.jobs.has(job.runId)) return;
      this.link.send(job.tenantId, unit.unitId, { type: "job-cancel", jobId: job.runId });
      this.failJob(job, `${unit.label} needed a person ("${step}"), but Legion couldn't create the help request in Jira`, String(error).slice(0, 300));
      return;
    }
    if (!this.jobs.has(job.runId)) {
      // Canceled while the task was being created.
      await jira.addComment(key, note(`No longer needed: ${job.request.issueKey} was stopped before anyone started.`)).catch(() => {});
      return;
    }
    job.help.issueKey = key;
    job.help.assignee = helper;
    const assigneeName = helper ? ((await jira.displayName(helper)) ?? null) : null;
    if (helper)
      await jira.assign(key, helper).catch((error) => this.log.warn({ error: String(error) }, "[jobs] could not assign the help request"));
    await jira.linkBlocks(key, job.request.issueKey).catch((error) => this.log.warn({ error: String(error) }, "[jobs] could not link the help request"));
    this.event(
      job.runId,
      "help",
      `Help request ${key} ${assigneeName ? `assigned to ${assigneeName}` : "created (nobody to assign it to)"}${before && assigneeName ? ` (did it before, in ${before.issueKey})` : ""}`,
    );
    job.sink({ kind: "needs_help", step, helpIssueKey: key, assigneeName });
    if (job.help?.issueKey === key && job.help.seen) await this.helpSeen(job);
  }

  /**
   * The machine saw its help step done: Legion moves the task to Done itself,
   * credits the person it was assigned to, and the job carries on. Jira then
   * reports the task closed, which finds nothing waiting.
   */
  private async helpSeen(job: Job): Promise<void> {
    const help = job.help;
    if (!help?.seen || !job.unitId) return;
    job.help = undefined;
    const unit = this.store.unit(job.tenantId, job.unitId);
    const label = unit?.label ?? "The machine";
    const at = new Date().toISOString().slice(11, 19);
    const key = help.issueKey;
    let closed = false;
    if (key && job.jira) {
      const jira = job.jira;
      // Credit whoever the task is assigned to now: someone may have taken it over since Legion assigned it.
      const now = await jira.getIssue(key).then((issue) => issue.assigneeId, () => undefined);
      const doer = now === undefined ? (help.assignee ?? null) : now;
      const name = doer ? ((await jira.displayName(doer)) ?? null) : null;
      try {
        await jira.transitionToDone(key);
        closed = true;
        await jira.addComment(key, note(`${label} saw this done: ${help.seen} at ${at} UTC. ${PRODUCT_NAME} closed this task${name ? ` for ${name}` : ""}.`));
        if (doer) this.store.problemFixed(job.tenantId, key, doer);
      } catch (error) {
        this.log.warn({ error: String(error) }, "[jobs] could not close the help request");
        this.event(job.runId, "progress", `${label} saw ${key} done, but ${PRODUCT_NAME} couldn't move it to Done in Jira. Carrying on; close it by hand.`);
      }
    }
    if (!this.jobs.has(job.runId)) return;
    this.store.updateRun(job.runId, { outcome: "running" });
    const text = closed ? `${key} is Done: ${label} saw it done (${help.seen}). Carrying on.` : `${label} saw it done (${help.seen}). Carrying on.`;
    this.event(job.runId, "helped", text);
    this.link.send(job.tenantId, job.unitId, { type: "job-help-done", jobId: job.runId });
    job.sink({ kind: "progress", text });
  }

  /**
   * A help request was closed in Jira. Done: the job carries on. Closed as
   * Won't Do (or similar): the job stops, nothing more runs, the machine stays in service.
   */
  async helpClosed(
    tenantId: string,
    helpIssueKey: string,
    closed: { byAccountId?: string | null; resolution?: string | null; status?: string | null },
  ): Promise<"resumed" | "stopped" | "not-waiting"> {
    const job = this.jobForHelp(tenantId, helpIssueKey);
    if (!job || !job.help || !job.unitId) return "not-waiting";
    const step = job.help.step;
    const how = closed.resolution ?? closed.status ?? "Done";
    const by = closed.byAccountId && job.jira ? ((await job.jira.displayName(closed.byAccountId)) ?? null) : null;
    if (!this.jobs.has(job.runId) || job.help?.issueKey !== helpIssueKey) return "not-waiting";
    job.help = undefined;
    if (NOT_DONE.test(how)) {
      this.event(job.runId, "helped", `Help request ${helpIssueKey} closed as ${how}${by ? ` by ${by}` : ""}`);
      this.link.send(job.tenantId, job.unitId, { type: "job-cancel", jobId: job.runId });
      this.failJob(job, `The help request ${helpIssueKey} ("${step}") was closed as ${how}, so the job stopped. Nothing more ran.`);
      return "stopped";
    }
    this.store.updateRun(job.runId, { outcome: "running" });
    if (closed.byAccountId) this.store.problemFixed(tenantId, helpIssueKey, closed.byAccountId);
    const text = `${helpIssueKey} is Done${by ? ` (${by})` : ""}. Carrying on.`;
    this.event(job.runId, "helped", text);
    this.link.send(job.tenantId, job.unitId, { type: "job-help-done", jobId: job.runId });
    job.sink({ kind: "progress", text });
    return "resumed";
  }

  /** The job ended while a person still had its help request: tell them it's no longer needed. */
  private releaseHelp(job: Job, why: string): void {
    const key = job.help?.issueKey;
    job.help = undefined;
    if (!key || !job.jira) return;
    this.background(job.jira.addComment(key, note(`No longer needed: ${why}`)), "help request note");
  }

  /** The job could not be done, but the machine is fine: it stays in service. */
  private failJob(job: Job, reason: string, detail?: string): void {
    this.jobs.delete(job.runId);
    this.releaseHelp(job, `${job.request.issueKey} ended (${reason}).`);
    this.event(job.runId, "failed", `Failed: ${reason}`);
    if (detail) this.event(job.runId, "detail", detail);
    if (job.unitId) this.store.setUnitState(job.tenantId, job.unitId, "ready");
    this.finishRun(job.runId, "failed", reason, job.jira);
    job.sink({ kind: "failed", reason, detail });
    this.pump(job.tenantId, job.classKey);
  }

  private completeJob(job: Job, summary: string): void {
    this.jobs.delete(job.runId);
    this.releaseHelp(job, `${job.request.issueKey} finished without it.`);
    this.event(job.runId, "done", summary);
    if (job.unitId) this.store.setUnitState(job.tenantId, job.unitId, "ready");
    this.finishRun(job.runId, "completed", summary, job.jira);
    job.sink({ kind: "done", summary });
    this.pump(job.tenantId, job.classKey);
  }

  private faultJob(job: Job, reason: string, detail?: string): void {
    this.jobs.delete(job.runId);
    this.releaseHelp(job, `the machine reported a fault (${reason}) and is out of service.`);
    this.event(job.runId, "fault", `Fault: ${reason}`);
    const unitId = job.unitId;
    if (unitId) this.store.setUnitState(job.tenantId, unitId, "out-of-service", reason);
    const finish = async () => {
      let repairIssueKey: string | null = null;
      const unit = unitId ? this.store.unit(job.tenantId, unitId) : undefined;
      if (job.jira && unit) {
        try {
          repairIssueKey = await this.raiseRepair(job, unit, reason, detail);
        } catch (error) {
          this.log.warn({ error: String(error) }, "[jobs] repair ticket failed");
        }
      }
      if (repairIssueKey) this.store.updateRun(job.runId, { repairIssueKey });
      this.finishRun(job.runId, "failed", reason, job.jira);
      job.sink({ kind: "fault", reason, repairIssueKey });
      this.pump(job.tenantId, job.classKey);
    };
    this.background(finish(), "fault handling");
  }

  private async raiseRepair(job: Job, unit: StoredUnit, reason: string, detail?: string): Promise<string> {
    const jira = job.jira as JiraClient;
    const run = this.store.run(job.runId) as Run;
    const tenant = this.store.tenant(job.tenantId);
    const projectKey = tenant?.repairProjectKey ?? job.request.issueKey.split("-")[0] ?? "";
    // Whoever fixed this fault on this machine (or its type) before gets the ticket.
    const before = this.store.fixedBefore(job.tenantId, unit.unitId, unit.classKey, "repair", reason);
    const key = await jira.createIssue({
      projectKey,
      summary: `Repair: ${unit.label} (${unit.unitId}) — ${reason}`,
      description: repairDescription({
        unit,
        className: this.className(unit.classKey),
        run,
        reason,
        detail,
        recentRuns: this.store.runsForUnit(job.tenantId, unit.unitId, 10),
        fixedBefore: before,
        labelOf: (unitId) => this.store.unit(job.tenantId, unitId)?.label ?? unitId,
      }),
      labels: ["legion-repair", `legion-unit-${unit.unitId}`],
    });
    this.store.recordProblem({ tenantId: job.tenantId, issueKey: key, unitId: unit.unitId, classKey: unit.classKey, kind: "repair", problem: reason });
    let fixer: string | null = null;
    if (before) {
      try {
        await jira.assign(key, before.fixedBy);
        fixer = (await jira.displayName(before.fixedBy)) ?? "the person who fixed it before";
      } catch (error) {
        this.log.warn({ error: String(error) }, "[jobs] could not assign the repair ticket");
      }
    }
    this.event(
      job.runId,
      "repair",
      `Repair ticket ${key} raised; ${unit.label} out of service${fixer && before ? `. Assigned to ${fixer}, who fixed the same fault in ${before.issueKey}` : ""}`,
    );
    try {
      await jira.linkBlocks(key, job.request.issueKey);
    } catch (error) {
      this.log.warn({ error: String(error) }, "[jobs] could not link repair ticket");
    }
    return key;
  }

  /**
   * Moves the work item to In Progress (a run started) or Done (it passed), and
   * says so in the run's steps. If the workflow has no such transition, or the
   * app may not change it, it says that instead; the run itself never fails on it.
   */
  private async moveWorkItem(runId: string, issueKey: string, jira: JiraClient, category: "indeterminate" | "done"): Promise<void> {
    const result = await jira.moveToCategory(issueKey, category);
    if (result.moved) this.event(runId, "status", `Moved ${issueKey} to ${result.to}`);
    else if (result.reason !== "already there")
      this.event(runId, "status", `Left ${issueKey}${result.from ? ` in ${result.from}` : ""}: ${result.reason}`);
  }

  private finishRun(runId: string, outcome: Run["outcome"], summary: string, jira?: JiraClient): void {
    this.store.updateRun(runId, { outcome, summary, endedAt: this.now().toISOString() });
    if (!jira) return;
    const run = this.store.run(runId) as Run;
    const unit = run.unitId ? this.store.unit(run.tenantId, run.unitId) : undefined;
    // A run that passed moves its work item to Done first, so the record says so. A failed run leaves it where it is.
    const record = async () => {
      // After its In Progress move, however short the run, so Done is where it ends up.
      await this.statusMoves.get(runId)?.catch(() => {});
      this.statusMoves.delete(runId);
      if (outcome === "completed" && run.unitId) await this.moveWorkItem(runId, run.issueKey, jira, "done");
      await jira.addComment(
        run.issueKey,
        runRecord({ run, unit, className: this.className(run.classKey), events: this.store.runEvents(runId) }),
      );
    };
    this.background(record(), "run record", { tenantId: run.tenantId, issueKey: run.issueKey });
    // The same facts as searchable data on the work item (JQL: legionMachine, legionOutcome…).
    this.background(this.writeRunData(run.tenantId, run.issueKey, jira), "run data", { tenantId: run.tenantId, issueKey: run.issueKey });
  }

  /** Writes a work item's searchable run data from its finished runs, and notes which runs it includes. */
  async writeRunData(tenantId: string, issueKey: string, jira: JiraClient): Promise<void> {
    const finished = this.store
      .runsForIssueSince(tenantId, issueKey, "1970-01-01")
      .filter((run) => ["completed", "failed", "rejected", "canceled"].includes(run.outcome));
    const latest = finished[0];
    if (!latest) return;
    const unit = latest.unitId ? this.store.unit(tenantId, latest.unitId) : undefined;
    const data = runProperty({ run: latest, unit, className: this.className(latest.classKey), events: this.store.runEvents(latest.id), finished });
    await jira.setProperty(issueKey, RUN_PROPERTY, data);
    this.store.markIndexed(tenantId, issueKey, finished.map((run) => run.id));
  }

  /**
   * Work items whose runs ended before their data could be written (an older
   * Legion, or Jira was unreachable) get it now, a few at a time. Called when
   * a fresh app token arrives (at least hourly).
   */
  async writeMissingRunData(tenantId: string, jira: JiraClient, limit = 25): Promise<number> {
    let written = 0;
    for (const issueKey of this.store.unindexedIssues(tenantId, limit)) {
      try {
        await this.writeRunData(tenantId, issueKey, jira);
        written++;
      } catch (error) {
        // A deleted work item, or no permission: don't retry it every hour.
        if (error instanceof JiraError && (error.status === 404 || error.status === 403)) {
          const runs = this.store.runsForIssueSince(tenantId, issueKey, "1970-01-01").map((run) => run.id);
          this.store.markIndexed(tenantId, issueKey, runs);
        } else this.log.warn({ issueKey, error: String(error) }, "[jobs] run data not written");
      }
    }
    return written;
  }

  // --- answers, cancel, disconnects -------------------------------------------
  answer(runId: string, text: string, how?: string): boolean {
    const job = this.jobs.get(runId);
    if (!job || !job.waiting || !job.unitId) return false;
    job.waiting = false;
    job.question = undefined;
    job.suggestion = undefined;
    this.store.updateRun(runId, { outcome: "running" });
    this.event(runId, "answer", `Answer: ${text}${how ? ` (${how})` : ""}`);
    return this.link.send(job.tenantId, job.unitId, { type: "job-answer", jobId: runId, text });
  }

  /** Re-attaches a new sink to a live job (e.g. when Jira resumes a task). */
  rebind(runId: string, sink: JobSink, options: { taskId?: string } = {}): boolean {
    const job = this.jobs.get(runId);
    if (!job) return false;
    job.sink = sink;
    if (options.taskId) {
      // Jira's agent session took over a run Legion started: answers come from there now.
      job.answerByComment = false;
      this.store.updateRun(runId, { taskId: options.taskId });
    }
    return true;
  }

  isWaiting(runId: string): boolean {
    return this.jobs.get(runId)?.waiting === true;
  }

  cancel(runId: string): void {
    const job = this.jobs.get(runId);
    if (!job) return;
    this.jobs.delete(runId);
    for (const queue of this.queues.values()) {
      const index = queue.indexOf(job);
      if (index >= 0) queue.splice(index, 1);
    }
    if (job.unitId) {
      this.link.send(job.tenantId, job.unitId, { type: "job-cancel", jobId: runId });
      this.store.setUnitState(job.tenantId, job.unitId, "ready");
    }
    this.releaseHelp(job, `${job.request.issueKey} was canceled.`);
    this.event(runId, "canceled", "Canceled from Jira");
    this.finishRun(runId, "canceled", "Canceled from Jira", job.jira);
    job.sink({ kind: "canceled" });
    this.pump(job.tenantId, job.classKey);
  }

  onBridgeDisconnected(tenantId: string, unitIds: string[]): void {
    for (const job of [...this.jobs.values()]) {
      if (job.tenantId !== tenantId || !job.unitId || !unitIds.includes(job.unitId)) continue;
      this.jobs.delete(job.runId);
      const message = `Lost the connection to ${job.unitId} mid-run. The machine itself was not marked faulty.`;
      this.releaseHelp(job, `${job.request.issueKey} stopped: ${message}`);
      this.event(job.runId, "fault", message);
      this.store.setUnitState(tenantId, job.unitId, "ready");
      this.finishRun(job.runId, "failed", message, job.jira);
      job.sink({ kind: "unavailable", message });
    }
    this.pump(tenantId);
  }

  // --- back in service --------------------------------------------------------
  /** Asks the unit to run its self-check; returns it to the pool only if it passes. */
  async requestSelfCheck(
    tenantId: string,
    unitId: string,
    options: { jira?: JiraClient; repairIssueKey?: string; byAccountId?: string | null } = {},
  ): Promise<{ passed: boolean; detail: string }> {
    const key = `${tenantId}|${unitId}`;
    const result = await new Promise<{ passed: boolean; detail: string }>((resolve) => {
      if (!this.link.send(tenantId, unitId, { type: "run-self-check", unitId })) {
        resolve({ passed: false, detail: "The machine's bridge is offline." });
        return;
      }
      const timer = setTimeout(() => {
        this.selfChecks.delete(key);
        resolve({ passed: false, detail: "Self-check timed out." });
      }, this.selfCheckTimeoutMs);
      this.selfChecks.set(key, (value) => {
        clearTimeout(timer);
        this.selfChecks.delete(key);
        resolve(value);
      });
    });
    const unit = this.store.unit(tenantId, unitId);
    if (result.passed) {
      this.store.setUnitState(tenantId, unitId, "ready");
      this.pump(tenantId, unit?.classKey);
      // A repair counts as fixed only once the machine passes its own self-check.
      if (options.repairIssueKey && options.byAccountId) this.store.problemFixed(tenantId, options.repairIssueKey, options.byAccountId);
    }
    if (options.jira && options.repairIssueKey) {
      const verdict = result.passed
        ? `✅ Self-check passed: ${result.detail}. ${unit?.label ?? unitId} is back in service.`
        : `❌ Self-check failed: ${result.detail}. ${unit?.label ?? unitId} stays out of service.`;
      this.background(
        options.jira.addComment(options.repairIssueKey, {
          type: "doc",
          version: 1,
          content: [{ type: "paragraph", content: [{ type: "text", text: verdict }] }],
        }),
        "self-check comment",
      );
    }
    return result;
  }

  onSelfCheckResult(tenantId: string, unitId: string, passed: boolean, detail: string): void {
    this.selfChecks.get(`${tenantId}|${unitId}`)?.({ passed, detail });
  }
}

const note = (value: string) => ({
  type: "doc" as const,
  version: 1 as const,
  content: [{ type: "paragraph", content: [{ type: "text", text: value }] }],
});

const boundary = (text: string) =>
  new RegExp(`(^|[^a-z0-9])${text.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9])`);

/**
 * What people call a unit: its id ("cfd-02"), its label ("CFD Server 2"), and
 * the machine type plus its number ("Simulation Server 2").
 */
function namesOf(unit: { unitId: string; label: string }, className?: string): string[] {
  const names = [unit.unitId, unit.label];
  const number = /(\d+)\s*$/.exec(unit.label)?.[1] ?? /(\d+)\s*$/.exec(unit.unitId)?.[1];
  if (className && number) names.push(`${className} ${Number(number)}`, `${className} ${number}`);
  return names.map((name) => name.toLowerCase());
}

/** A unit by any of its names, case-insensitive. */
export function findUnit<T extends { unitId: string; label: string }>(units: T[], name: string, className?: string): T | undefined {
  const wanted = name.trim().toLowerCase().replace(/\s+/g, " ");
  return units.find((unit) => namesOf(unit, className).includes(wanted));
}

/**
 * The unit a work item names ("run on cfd-02", "use Simulation Server 2"), if it
 * names exactly one; otherwise any free unit of the class will do.
 */
export function unitNamedIn<T extends { unitId: string; label: string }>(units: T[], text: string, className?: string): T | undefined {
  const haystack = text.toLowerCase().replace(/\s+/g, " ");
  const named = units.filter((unit) => namesOf(unit, className).some((name) => boundary(name).test(haystack)));
  return named.length === 1 ? named[0] : undefined;
}
