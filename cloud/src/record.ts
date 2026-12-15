// The run record Legion writes onto the work item, and the repair ticket body.
// Wording rule (user decisions, 8 and 14 Dec 2026): when an AI agent assigned the
// machine, the record reads "Assigned by <agent> (AI agent) · approved by <person>"
// (Rovo, confirmed per run). A coding agent over MCP only proposes a run; a person
// approves it in Legion's panel: "Proposed by <agent> via MCP (AI agent), acting
// for <person> · approved by <person>". "Agents propose. People approve."

import type { Adf } from "./jira.ts";
import type { FixedBefore, Run, RunEvent, StoredUnit } from "./store.ts";

export const PRODUCT_NAME = "Legion"; // the only place to rename the product

const text = (value: string, marks?: unknown[]) =>
  marks ? { type: "text", text: value, marks } : { type: "text", text: value };
const bold = (value: string) => text(value, [{ type: "strong" }]);
const mention = (accountId: string) => ({ type: "mention", attrs: { id: accountId } });
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const bullets = (items: unknown[][]) => ({
  type: "bulletList",
  content: items.map((content) => ({ type: "listItem", content: [paragraph(...content)] })),
});
const doc = (...content: unknown[]): Adf => ({ type: "doc", version: 1, content });

const HOW: Record<string, string> = {
  ISSUE_ASSIGNMENT: "work item assigned to the machine",
  ISSUE_MANUAL_TRIGGER: "started from Agent sessions",
  ISSUE_WORKFLOW_ASSIGNMENT: "workflow transition",
  ISSUE_COMMENT_MENTION: "@mention in a comment",
  AUTOMATION: "automation rule",
  LEGION_TRIGGER: "assignment picked up by " + PRODUCT_NAME,
};

/**
 * The latest run's facts as data on the work item (issue property "legion-run"),
 * which Legion's manifest indexes for JQL: legionMachine = "cfd-01" AND
 * legionOutcome = "Failed". `machines` keeps every machine the work item ran on.
 */
export const RUN_PROPERTY = "legion-run";

export const STATE_WORDS: Record<string, string> = {
  completed: "Done",
  failed: "Failed",
  rejected: "Not run",
  canceled: "Canceled",
  running: "Running",
  "waiting-for-input": "Waiting for an answer",
  "needs-help": "Needs help",
};

/**
 * The date format Jira indexes for entity properties: [YYYY]-[MM]-[DD]T[hh]:[mm]:[ss]Z,
 * with no fractional seconds (a value like 2026-12-15T03:04:05.123+0000 is silently not indexed).
 */
const jiraDate = (iso: string | null) => (iso ? new Date(iso).toISOString().replace(/\.\d{3}Z$/, "Z") : null);

export type RunProperty = {
  runId: string;
  machine: string | null;
  machineName: string | null;
  machineType: string;
  outcome: string;
  job: string | null;
  summary: string | null;
  startedAt: string | null;
  endedAt: string | null;
  by: string | null;
  agent: string | null;
  repair: string | null;
  machines: string[];
  runs: number;
};

/** The work item's data from its finished runs (newest first): the latest run's facts, plus every machine and the count. */
export function runProperty(input: { run: Run; unit?: StoredUnit; className: string; events: RunEvent[]; finished: Run[] }): RunProperty {
  const { run, unit } = input;
  const machines = [...new Set(input.finished.map((each) => each.unitId).filter((id): id is string => Boolean(id)))].reverse();
  const jobLine = input.events.find((event) => event.kind === "job")?.text.replace(/^Job: /, "");
  return {
    runId: run.id,
    machine: unit?.unitId ?? run.unitId,
    machineName: unit?.label ?? null,
    machineType: input.className,
    outcome: STATE_WORDS[run.outcome] ?? run.outcome,
    // The job's name, without its values ("Lid-driven cavity flow").
    job: jobLine ? jobLine.replace(/ \(.*$/, "") : null,
    summary: run.summary ? run.summary.slice(0, 250) : null,
    startedAt: jiraDate(run.startedAt),
    endedAt: jiraDate(run.endedAt),
    by: run.requestedBy,
    agent: run.viaAgent,
    repair: run.repairIssueKey,
    machines: machines.slice(-50),
    runs: input.finished.length,
  };
}

/** Suffix the MCP tools add to an agent's name ("Claude Code via MCP"). Keep in step with forge/src/mcp.js. */
export const VIA_MCP = " via MCP";

export function assignedByLine(
  run: Pick<Run, "requestedBy" | "viaAgent" | "requesterKind" | "requesterName" | "actingFor">,
): unknown[] {
  if (run.requesterKind)
    return [
      bold("Assigned by: "),
      text(`${run.requesterName ?? "unknown"} (${run.requesterKind === "automation" ? "automation rule" : "app"})`),
    ];
  const person = run.requestedBy ? mention(run.requestedBy) : text("unknown");
  if (!run.viaAgent) return [bold("Assigned by: "), person];
  // An agent's proposal, approved by a person's click in Legion's panel.
  if (run.actingFor)
    return [bold("Proposed by: "), text(`${run.viaAgent} (AI agent), acting for `), mention(run.actingFor), text(" · approved by "), person];
  // A coding agent over MCP acts for the person who connected it, without a
  // per-run confirmation, so it never claims an approval that didn't happen.
  // Rovo's Dispatcher asks the person to confirm each assignment: "approved by".
  return run.viaAgent.endsWith(VIA_MCP)
    ? [bold("Assigned by: "), text(`${run.viaAgent} (AI agent), acting for `), person]
    : [bold("Assigned by: "), text(`${run.viaAgent} (AI agent) · approved by `), person];
}

function duration(startIso: string, endIso: string | null): string {
  if (!endIso) return "";
  const seconds = Math.max(0, Math.round((Date.parse(endIso) - Date.parse(startIso)) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

// The same state words as Legion's panel and the agent tools: Running, Waiting for an answer, Needs help, Done.
const OUTCOME: Record<string, string> = {
  completed: "✅ Done",
  failed: "❌ Failed",
  rejected: "⛔ Not run",
  canceled: "⏹ Canceled",
  running: "⏳ Running",
  "waiting-for-input": "❓ Waiting for an answer",
  "needs-help": "🙋 Needs help",
};

export function runRecord(input: {
  run: Run;
  unit: StoredUnit | undefined;
  className: string;
  events: RunEvent[];
}): Adf {
  const { run, unit, className, events } = input;
  const machine = unit ? `${unit.label} (${unit.unitId}) · ${className}` : className;
  const lines: unknown[][] = [
    [bold("Machine: "), text(machine)],
    assignedByLine(run),
    [bold("How: "), text(HOW[run.invocationType ?? ""] ?? run.invocationType ?? "unknown")],
    [
      bold("Ran: "),
      text(
        `${run.startedAt.replace("T", " ").slice(0, 19)} UTC` +
          (run.endedAt ? ` → ${duration(run.startedAt, run.endedAt)}` : ""),
      ),
    ],
    [
      bold("Outcome: "),
      text(`${OUTCOME[run.outcome] ?? run.outcome}${run.summary ? ` — ${run.summary}` : ""}`),
    ],
  ];
  if (run.repairIssueKey) {
    // "Assigned to Priya, who fixed the same fault in PLAT-100", when someone fixed it before.
    const assigned = events.find((event) => event.kind === "repair")?.text.split(". Assigned to ")[1];
    lines.push([bold("Repair ticket: "), text(`${run.repairIssueKey} (machine taken out of service)${assigned ? `, assigned to ${assigned}` : ""}`)]);
  }
  const shown = events.filter((event) =>
    ["job", "progress", "ask", "suggest", "answer", "help", "helped", "failed", "detail", "fault", "asked-for", "queued", "assigned", "handback", "status"].includes(event.kind),
  );
  // The job line (what was approved) always stays, however long the run.
  const job = shown.find((event) => event.kind === "job");
  const recent = shown.slice(-15);
  const steps = (job && !recent.includes(job) ? [job, ...recent.slice(1)] : recent).map((event) => [text(`${event.at.slice(11, 19)}  ${event.text}`)]);
  return doc(
    paragraph(bold(`🛠️ ${PRODUCT_NAME} run record`)),
    bullets(lines),
    ...(steps.length ? [paragraph(bold("Steps")), bullets(steps)] : []),
    paragraph(text(`Run ${run.id}`, [{ type: "code" }])),
  );
}

/** "Fixed before: @Pat fixed the same problem on this machine in PLAT-12 (3 Dec 2026)." */
function fixedBeforeLine(before: FixedBefore, labelOf: (unitId: string) => string): unknown {
  const when = new Date(before.fixedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  return paragraph(
    bold("Fixed before: "),
    mention(before.fixedBy),
    text(
      ` fixed the same problem on ${before.sameMachine ? "this machine" : labelOf(before.unitId)} in ${before.issueKey} (${when}), so ${PRODUCT_NAME} assigned this to them.`,
    ),
  );
}

export function repairDescription(input: {
  unit: StoredUnit;
  className: string;
  run: Run;
  reason: string;
  detail?: string;
  recentRuns: Run[];
  fixedBefore?: FixedBefore;
  labelOf?: (unitId: string) => string;
}): Adf {
  const { unit, className, run, reason, detail, recentRuns } = input;
  const labelOf = input.labelOf ?? ((unitId: string) => unitId);
  const since = recentRuns.filter((other) => other.id !== run.id && other.outcome === "completed");
  return doc(
    paragraph(
      text(`${PRODUCT_NAME} took `),
      bold(`${unit.label} (${unit.unitId})`),
      text(` out of service after a fault during ${run.issueKey}.`),
    ),
    bullets([
      [bold("Fault: "), text(reason)],
      ...(detail ? [[bold("Detail: "), text(detail.slice(0, 2000))]] : []),
      [bold("Machine class: "), text(className)],
      [bold("Failed run: "), text(`${run.id} on ${run.issueKey}`)],
    ]),
    ...(input.fixedBefore ? [fixedBeforeLine(input.fixedBefore, labelOf)] : []),
    paragraph(bold("Recent results from this machine to double-check")),
    since.length
      ? bullets(since.slice(0, 10).map((other) => [text(`${other.issueKey} — ${other.startedAt.slice(0, 16).replace("T", " ")} — ${other.summary ?? ""}`)]))
      : paragraph(text("None recorded.")),
    paragraph(
      bold("Back in service: "),
      text(`when this ticket is resolved, ${PRODUCT_NAME} runs the machine's self-check first and only returns it to the pool if it passes.`),
    ),
  );
}

/** The body of a help request: the one step, why it blocks, and what happens on Done. */
export function helpDescription(input: {
  unit: StoredUnit;
  className: string;
  run: Run;
  step: string;
  fixedBefore?: FixedBefore;
  labelOf?: (unitId: string) => string;
}): Adf {
  const { unit, className, run, step } = input;
  const labelOf = input.labelOf ?? ((unitId: string) => unitId);
  return doc(
    paragraph(bold(`${unit.label} (${unit.unitId})`), text(` needs a person for one step of ${run.issueKey}:`)),
    paragraph(bold(step)),
    bullets([
      [bold("Waiting: "), text(`${run.issueKey} is paused on this step. This task blocks it.`)],
      [bold("When it's done: "), text(`move this task to Done. ${unit.label} carries on by itself, and checks the step where it can.`)],
      [bold("Can't do it? "), text(`close it as Won't Do (or similar) and the job stops cleanly. Nothing more runs.`)],
      [bold("Machine type: "), text(className)],
    ]),
    ...(input.fixedBefore ? [fixedBeforeLine(input.fixedBefore, labelOf)] : []),
    paragraph(text(`Asked by ${PRODUCT_NAME} for run ${run.id}`)),
  );
}

export function plain(adf: Adf): string {
  return JSON.stringify(adf);
}
