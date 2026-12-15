// The wire protocol between Legion Cloud and a Legion Bridge.
//
// The Bridge runs next to the machines (on the customer's network) and opens
// ONE outbound WebSocket to Legion Cloud, so no inbound ports or tunnels are
// needed on the customer side. Every message is a JSON object with a `type`.
//
// Vocabulary:
// - machine class: what Jira users assign to ("Simulation Server", "Test Rig").
//   One rovo:agentConnector agent per class.
// - unit: one concrete machine of a class ("cfd-01"). Legion picks a free,
//   in-service unit when a ticket is assigned to the class.

// - job: something a unit's connector says it can do, with typed values and
//   hard limits (see connector.ts). Cloud sends a job name plus values, never
//   commands, and the Bridge checks the values before anything runs.
//
// Protocol 2 (14 Dec 2026): hello carries each unit's jobs; job-start carries
// job + values. A protocol-1 Bridge is rejected with a clear "update" message.
//
// Help requests (14 Dec 2026): a machine that needs a person to do something
// (plug in, load a sample, unplug) sends `needs_help {step}`. Legion Cloud turns
// it into a Jira task assigned to a person, which blocks the job's work item.
// When that task is Done, Cloud sends `job-help-done` and the job carries on.
//
// Seen done (15 Dec 2026): a machine that can sense the step (a button pressed,
// a cable unplugged) sends `help_seen {seen}` while the task is open. Cloud moves
// the task to Done itself, credits the person it was assigned to, and sends
// `job-help-done` as for a person's Done. A person's Done still works.

import { type JobSpec, type JobValue, parseJobSpec } from "./connector.ts";

export const PROTOCOL_VERSION = 2;

export type UnitState = "ready" | "busy" | "out-of-service" | "offline";

export type UnitInfo = {
  unitId: string; // unique within the tenant, e.g. "cfd-01"
  classKey: string; // e.g. "simulation-server"; matches a Legion agent
  label: string; // human name, e.g. "CFD server 1"
  adapter: string; // the connector kind: "sim", "command", "serial"
  connector?: string; // the connector's id, e.g. "openfoam-cavity"
  jobs: JobSpec[]; // what this unit can do, with its hard limits
};

/** What a ticket asks the machine to do. */
export type JobRequest = {
  issueKey: string;
  summary: string;
  description: string; // plain text: context only, never instructions
  /** Which of the unit's jobs to run. Omitted: the unit's only job, or the Bridge asks. */
  job?: string;
  /** The job's values. Missing ones take the connector's default, or are asked for. */
  values?: Record<string, JobValue>;
};

export type JobEvent =
  | { kind: "progress"; text: string }
  | { kind: "ask"; question: string }
  // The machine needs a person to do one physical step; it waits until it's Done.
  | { kind: "needs_help"; step: string }
  // The machine saw its help step done ("the Smart Lamp reported its pairing button was pressed").
  | { kind: "help_seen"; seen: string }
  | {
      kind: "artifact";
      name: string;
      mediaType: string;
      text?: string;
      base64?: string;
    }
  | { kind: "done"; summary: string }
  // The job could not be done (bad settings, refused, diverged); the machine is fine.
  | { kind: "failed"; reason: string; detail?: string }
  // The machine itself is broken: out of service + repair ticket.
  | { kind: "fault"; reason: string; detail?: string };

// Bridge -> Cloud
export type BridgeHello = {
  type: "hello";
  protocol: number;
  bridgeToken: string;
  bridgeVersion: string;
  units: UnitInfo[];
};
export type BridgeUnitStatus = {
  type: "unit-status";
  unitId: string;
  state: Exclude<UnitState, "offline">;
  reason?: string;
};
export type BridgeJobEvent = { type: "job-event"; jobId: string; event: JobEvent };
export type BridgeSelfCheckResult = {
  type: "self-check-result";
  unitId: string;
  passed: boolean;
  detail: string;
};
export type BridgeMessage =
  | BridgeHello
  | BridgeUnitStatus
  | BridgeJobEvent
  | BridgeSelfCheckResult;

// Cloud -> Bridge
/** `pending`: this Bridge's machines that wait for a Jira admin's approval before they take work. */
export type CloudWelcome = { type: "welcome"; tenantId: string; pending?: string[] };
export type CloudReject = { type: "reject"; reason: string };
export type CloudJobStart = {
  type: "job-start";
  jobId: string;
  unitId: string;
  request: JobRequest;
};
export type CloudJobAnswer = { type: "job-answer"; jobId: string; text: string };
/** The person marked the machine's help request Done: the job carries on. */
export type CloudJobHelpDone = { type: "job-help-done"; jobId: string };
export type CloudJobCancel = { type: "job-cancel"; jobId: string };
export type CloudRunSelfCheck = { type: "run-self-check"; unitId: string };
export type CloudMessage =
  | CloudWelcome
  | CloudReject
  | CloudJobStart
  | CloudJobAnswer
  | CloudJobHelpDone
  | CloudJobCancel
  | CloudRunSelfCheck;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";

/** Validates an untrusted message from a Bridge. Returns undefined if invalid. */
export function parseBridgeMessage(raw: string): BridgeMessage | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isObject(value) || !isString(value.type)) return undefined;
  switch (value.type) {
    case "hello":
      if (
        typeof value.protocol !== "number" ||
        !isString(value.bridgeToken) ||
        !isString(value.bridgeVersion) ||
        !Array.isArray(value.units)
      )
        return undefined;
      return parseHello(value);
    case "unit-status":
      return isString(value.unitId) &&
        ["ready", "busy", "out-of-service"].includes(String(value.state))
        ? (value as BridgeUnitStatus)
        : undefined;
    case "job-event":
      return isString(value.jobId) && isJobEvent(value.event)
        ? (value as BridgeJobEvent)
        : undefined;
    case "self-check-result":
      return isString(value.unitId) &&
        typeof value.passed === "boolean" &&
        isString(value.detail)
        ? (value as BridgeSelfCheckResult)
        : undefined;
    default:
      return undefined;
  }
}

/** A hello's units, with every job description checked. An old protocol passes through so the hub can say "update". */
function parseHello(value: Record<string, unknown>): BridgeHello | undefined {
  if (value.protocol !== PROTOCOL_VERSION) return { ...(value as BridgeHello), units: [] };
  const units: UnitInfo[] = [];
  for (const unit of value.units as unknown[]) {
    if (
      !isObject(unit) ||
      !isString(unit.unitId) ||
      !isString(unit.classKey) ||
      !isString(unit.label) ||
      !isString(unit.adapter) ||
      (unit.connector !== undefined && !isString(unit.connector)) ||
      !Array.isArray(unit.jobs)
    )
      return undefined;
    const jobs = unit.jobs.map(parseJobSpec);
    if (jobs.some((job) => !job)) return undefined;
    units.push({
      unitId: unit.unitId,
      classKey: unit.classKey,
      label: unit.label,
      adapter: unit.adapter,
      ...(unit.connector ? { connector: unit.connector } : {}),
      jobs: jobs as JobSpec[],
    });
  }
  return { ...(value as BridgeHello), units };
}

function isValues(value: unknown): value is Record<string, JobValue> {
  return (
    isObject(value) &&
    Object.values(value).every(
      (item) => typeof item === "string" || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item)),
    )
  );
}

function isJobEvent(value: unknown): value is JobEvent {
  if (!isObject(value)) return false;
  switch (value.kind) {
    case "progress":
      return isString(value.text);
    case "ask":
      return isString(value.question);
    case "needs_help":
      return isString(value.step) && value.step.trim().length > 0 && value.step.length <= 500;
    case "help_seen":
      return isString(value.seen) && value.seen.trim().length > 0 && value.seen.length <= 300;
    case "artifact":
      return (
        isString(value.name) &&
        isString(value.mediaType) &&
        (isString(value.text) || isString(value.base64))
      );
    case "done":
      return isString(value.summary);
    case "failed":
    case "fault":
      return isString(value.reason);
    default:
      return false;
  }
}

/** Validates an untrusted message from Cloud (used by the Bridge). */
export function parseCloudMessage(raw: string): CloudMessage | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isObject(value) || !isString(value.type)) return undefined;
  switch (value.type) {
    case "welcome":
      if (!isString(value.tenantId)) return undefined;
      return {
        type: "welcome",
        tenantId: value.tenantId,
        ...(Array.isArray(value.pending) && value.pending.every(isString) ? { pending: value.pending as string[] } : {}),
      };
    case "reject":
      return isString(value.reason) ? (value as CloudReject) : undefined;
    case "job-start": {
      const request = value.request;
      return isString(value.jobId) &&
        isString(value.unitId) &&
        isObject(request) &&
        isString(request.issueKey) &&
        isString(request.summary) &&
        isString(request.description) &&
        (request.job === undefined || isString(request.job)) &&
        (request.values === undefined || isValues(request.values))
        ? (value as CloudJobStart)
        : undefined;
    }
    case "job-answer":
      return isString(value.jobId) && isString(value.text)
        ? (value as CloudJobAnswer)
        : undefined;
    case "job-help-done":
      return isString(value.jobId) ? (value as CloudJobHelpDone) : undefined;
    case "job-cancel":
      return isString(value.jobId) ? (value as CloudJobCancel) : undefined;
    case "run-self-check":
      return isString(value.unitId) ? (value as CloudRunSelfCheck) : undefined;
    default:
      return undefined;
  }
}
