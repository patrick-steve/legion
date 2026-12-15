// Legion Bridge: dials out to Legion Cloud and runs jobs on local machines.
//
// The Bridge is the machine's guard. Every job that arrives is checked against
// the machine's connector (the jobs it offers and the hard limits on their
// values) BEFORE an adapter is called. Out-of-limit or unknown values end the
// job as "failed" with the reason; nothing is started and the machine stays
// ready. This holds even if Legion Cloud itself sends the job.

import {
  checkValue,
  checkValues,
  type JobSpec,
  type JobValues,
  questionFor,
  readAnswer,
  refusalText,
  unreadableText,
} from "../../protocol/connector.ts";
import {
  type BridgeMessage,
  type CloudMessage,
  type JobRequest,
  PROTOCOL_VERSION,
  parseCloudMessage,
} from "../../protocol/protocol.ts";
import { type Adapter, CanceledError, type UnitConfig } from "./adapter.ts";
import { type Connector, connectorFor, expandCommand } from "./connector.ts";
import { createShellAdapter } from "./shell.ts";
import { createSimAdapter } from "./sim.ts";

export const BRIDGE_VERSION = "0.2.1"; // = package.json version (checked by a test)

export type AdapterFactory = (options: Record<string, unknown>) => Adapter;
/** Adapters by connector kind. "shell" is the old name of "command". */
export const ADAPTERS: Record<string, AdapterFactory> = {
  sim: createSimAdapter,
  command: createShellAdapter,
  shell: createShellAdapter,
};

export type BridgeConfig = {
  cloudUrl: string;
  token: string;
  units: UnitConfig[];
  /** Folder that relative connector paths are read from (default: the current folder). */
  baseDir?: string;
};

type Logger = { info(message: string): void; warn(message: string): void };

type ActiveJob = { unitId: string; abort: AbortController; answer?: (text: string) => void; helped?: () => void };

type Unit = { setup: UnitConfig; connector: Connector; adapter: Adapter };

/** How many times the Bridge re-asks for a value it couldn't use. */
const ASK_ATTEMPTS = 3;

/** The adapter options for a unit: what its connector says to run, plus local options. */
function adapterOptions(setup: UnitConfig, connector: Connector): Record<string, unknown> {
  const local = setup.options ?? {};
  if (!setup.connector || !["command", "shell"].includes(connector.kind)) return local;
  const jobs = Object.fromEntries(
    connector.jobs.filter((job) => job.run?.command).map((job) => [job.id, expandCommand(job.run!.command!, connector)]),
  );
  // The machine's own name, so a tool can say "Unplug pc-01" in a help request.
  const env = { ...((local.env as Record<string, string> | undefined) ?? {}), LEGION_UNIT: setup.unitId, LEGION_UNIT_LABEL: setup.label };
  // Each job's limits too, so a tool that changes a value mid-run (a retry) stays inside them.
  const limits = Object.fromEntries(connector.jobs.map((job) => [job.id, job.values]));
  return {
    ...local,
    jobs,
    limits,
    env,
    ...(connector.selfCheck?.command ? { selfCheck: expandCommand(connector.selfCheck.command, connector) } : {}),
    ...(local.cwd === undefined && connector.dir ? { cwd: connector.dir } : {}),
  };
}

export class Bridge {
  private config: BridgeConfig;
  private units = new Map<string, Unit>();
  private log: Logger;
  private socket: WebSocket | undefined;
  private jobs = new Map<string, ActiveJob>();
  private stopped = false;
  private retryMs = 1000;
  private onState: (state: "connected" | "rejected" | "disconnected", detail?: string, pending?: string[]) => void;
  /** This Bridge's machines that wait for a Jira admin's approval (from the last welcome). */
  pending: string[] = [];

  constructor(
    config: BridgeConfig,
    options: {
      log?: Logger;
      adapters?: Record<string, AdapterFactory>;
      onState?: (state: "connected" | "rejected" | "disconnected", detail?: string, pending?: string[]) => void;
    } = {},
  ) {
    this.config = config;
    this.log = options.log ?? { info: () => {}, warn: () => {} };
    this.onState = options.onState ?? (() => {});
    const factories = { ...ADAPTERS, ...options.adapters };
    for (const setup of config.units) {
      const connector = connectorFor(setup, config.baseDir);
      const factory = factories[connector.kind];
      if (!factory) throw new Error(`${setup.unitId}: no adapter for connector kind "${connector.kind}"`);
      this.units.set(setup.unitId, { setup, connector, adapter: factory(adapterOptions(setup, connector)) });
    }
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    for (const job of this.jobs.values()) job.abort.abort();
    this.socket?.close();
  }

  private send(message: BridgeMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private connect(): void {
    const url = this.config.cloudUrl.replace(/^http/, "ws").replace(/\/+$/, "") + "/bridge";
    const socket = new WebSocket(url);
    this.socket = socket;
    let rejected = false;
    socket.addEventListener("open", () => {
      this.send({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        bridgeToken: this.config.token,
        bridgeVersion: BRIDGE_VERSION,
        units: [...this.units.values()].map(({ setup, connector }) => ({
          unitId: setup.unitId,
          classKey: setup.classKey,
          label: setup.label,
          adapter: connector.kind,
          connector: connector.id,
          // The limits travel with the hello so Jira can show and narrow them; the commands stay here.
          jobs: connector.jobs.map(({ run: _run, ...spec }) => spec),
        })),
      });
    });
    socket.addEventListener("message", (event) => {
      const message = parseCloudMessage(String(event.data));
      if (!message) return;
      if (message.type === "reject") rejected = true;
      this.handle(message);
    });
    socket.addEventListener("close", () => {
      for (const job of this.jobs.values()) job.abort.abort();
      this.jobs.clear();
      if (rejected) {
        this.stopped = true;
        return;
      }
      this.onState("disconnected");
      if (this.stopped) return;
      this.log.warn(`[bridge] disconnected; retrying in ${Math.round(this.retryMs / 1000)}s`);
      setTimeout(() => {
        if (!this.stopped) this.connect();
      }, this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 30_000);
    });
    socket.addEventListener("error", () => {
      // "close" follows and handles the retry.
    });
  }

  private handle(message: CloudMessage): void {
    switch (message.type) {
      case "welcome":
        this.retryMs = 1000;
        this.pending = message.pending ?? [];
        this.log.info(`[bridge] connected (${this.units.size} machine(s)${this.pending.length ? `, ${this.pending.length} waiting for approval` : ""})`);
        this.onState("connected", message.tenantId, this.pending);
        return;
      case "reject":
        this.log.warn(`[bridge] rejected by Legion Cloud: ${message.reason}`);
        this.onState("rejected", message.reason);
        return;
      case "job-start":
        void this.runJob(message.jobId, message.unitId, message.request);
        return;
      case "job-answer":
        this.jobs.get(message.jobId)?.answer?.(message.text);
        return;
      case "job-help-done":
        this.jobs.get(message.jobId)?.helped?.();
        return;
      case "job-cancel":
        this.jobs.get(message.jobId)?.abort.abort();
        return;
      case "run-self-check":
        void this.selfCheck(message.unitId);
        return;
    }
  }

  /**
   * Turns a request into a job and values this machine accepts, or a refusal.
   * Asks the requester for a job or value only when one is missing; a value
   * outside the limits is never asked about, it is refused.
   */
  private async prepare(
    unit: Unit,
    request: JobRequest,
    ask: (question: string) => Promise<string>,
  ): Promise<{ job: string; values: JobValues } | { refused: string; detail?: string }> {
    const { connector, setup } = unit;
    const offered = connector.jobs.map((job) => `${job.label} (${job.id})`).join(", ");
    let spec: JobSpec | undefined = request.job
      ? connector.jobs.find((job) => job.id === request.job)
      : connector.jobs.length === 1
        ? connector.jobs[0]
        : undefined;
    if (request.job && !spec) return { refused: `${setup.label} doesn't offer a job called "${request.job}".`, detail: `It offers: ${offered}.` };
    for (let attempt = 0; !spec && attempt < ASK_ATTEMPTS; attempt++) {
      const answer = (await ask(`Which job should ${setup.label} run? ${offered}`)).trim().toLowerCase();
      spec = connector.jobs.find((job) => job.id.toLowerCase() === answer || job.label.toLowerCase() === answer);
    }
    if (!spec) return { refused: "No job was chosen.", detail: `${setup.label} offers: ${offered}.` };

    // People read the machine's name ("PC 1"); the id (pc-01) is for JQL and logs.
    const who = setup.label;
    const check = checkValues(spec, request.values ?? {}, who);
    if (check.outside.length || check.unknown.length)
      return {
        refused: refusalText(check, who),
        // For the run record: where the limit lives and who can change it.
        detail:
          `The limits live in the connector "${connector.id}" on the computer next to ${who}, under its owner's control. ` +
          `Legion Cloud and Jira can only narrow them, never raise them. ${who} is still ready.`,
      };

    const values = { ...check.values };
    for (const key of check.missing) {
      const valueSpec = spec.values[key]!;
      let problem = "";
      for (let attempt = 0; attempt < ASK_ATTEMPTS && !(key in values); attempt++) {
        const answer = await ask(`${problem ? `${problem}\n` : ""}${questionFor(key, valueSpec)}`);
        const value = readAnswer(valueSpec, answer);
        problem = value === undefined ? unreadableText(key, valueSpec, answer) : (checkValue(key, valueSpec, value, who) ?? "");
        if (value !== undefined && !problem) values[key] = value;
      }
      if (!(key in values)) return { refused: `No usable value for ${valueSpec.label ?? key} was given.`, detail: problem || undefined };
    }
    return { job: spec.id, values };
  }

  private async runJob(jobId: string, unitId: string, request: JobRequest): Promise<void> {
    const unit = this.units.get(unitId);
    if (!unit) {
      this.send({ type: "job-event", jobId, event: { kind: "fault", reason: `Unknown unit ${unitId}` } });
      return;
    }
    const job: ActiveJob = { unitId, abort: new AbortController() };
    this.jobs.set(jobId, job);
    const ask = (question: string) =>
      new Promise<string>((resolve, reject) => {
        if (job.abort.signal.aborted) return reject(new CanceledError());
        job.answer = (text) => {
          job.answer = undefined;
          resolve(text);
        };
        job.abort.signal.addEventListener("abort", () => reject(new CanceledError()), { once: true });
        this.send({ type: "job-event", jobId, event: { kind: "ask", question } });
      });
    const needsHelp = (step: string) =>
      new Promise<void>((resolve, reject) => {
        if (job.abort.signal.aborted) return reject(new CanceledError());
        job.helped = () => {
          job.helped = undefined;
          resolve();
        };
        job.abort.signal.addEventListener("abort", () => reject(new CanceledError()), { once: true });
        this.log.info(`[bridge] ${unitId} needs help on ${request.issueKey}: ${step}`);
        this.send({ type: "job-event", jobId, event: { kind: "needs_help", step: step.trim().slice(0, 500) } });
      });
    try {
      const prepared = await this.prepare(unit, request, ask);
      if ("refused" in prepared) {
        this.log.warn(`[bridge] ${unitId} refused ${request.issueKey}: ${prepared.refused}`);
        if (!job.abort.signal.aborted)
          this.send({ type: "job-event", jobId, event: { kind: "failed", reason: prepared.refused, ...(prepared.detail ? { detail: prepared.detail } : {}) } });
        return;
      }
      this.log.info(`[bridge] ${unitId} starting ${request.issueKey} (${prepared.job})`);
      const outcome = await unit.adapter.run(
        { ...request, job: prepared.job, values: prepared.values },
        { signal: job.abort.signal, emit: (event) => this.send({ type: "job-event", jobId, event }), ask, needsHelp },
      );
      if (!job.abort.signal.aborted) this.send({ type: "job-event", jobId, event: outcome });
      this.log.info(`[bridge] ${unitId} ${outcome.kind} ${request.issueKey}`);
    } catch (error) {
      if (error instanceof CanceledError || job.abort.signal.aborted) {
        this.log.info(`[bridge] ${unitId} canceled ${request.issueKey}`);
      } else {
        const reason = error instanceof Error ? error.message : String(error);
        this.send({ type: "job-event", jobId, event: { kind: "fault", reason } });
      }
    } finally {
      this.jobs.delete(jobId);
    }
  }

  private async selfCheck(unitId: string): Promise<void> {
    const unit = this.units.get(unitId);
    if (!unit) return;
    try {
      const result = await unit.adapter.selfCheck();
      this.send({ type: "self-check-result", unitId, ...result });
    } catch (error) {
      this.send({ type: "self-check-result", unitId, passed: false, detail: String(error) });
    }
  }
}
