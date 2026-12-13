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

export const PROTOCOL_VERSION = 1;

export type UnitState = "ready" | "busy" | "out-of-service" | "offline";

export type UnitInfo = {
  unitId: string; // unique within the tenant, e.g. "cfd-01"
  classKey: string; // e.g. "simulation-server"; matches a Legion agent
  label: string; // human name, e.g. "CFD server 1"
  adapter: string; // e.g. "sim", "shell", "serial"
};

/** What a ticket asks the machine to do. */
export type JobRequest = {
  issueKey: string;
  summary: string;
  description: string; // plain text
};

export type JobEvent =
  | { kind: "progress"; text: string }
  | { kind: "ask"; question: string }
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
export type CloudWelcome = { type: "welcome"; tenantId: string };
export type CloudReject = { type: "reject"; reason: string };
export type CloudJobStart = {
  type: "job-start";
  jobId: string;
  unitId: string;
  request: JobRequest;
};
export type CloudJobAnswer = { type: "job-answer"; jobId: string; text: string };
export type CloudJobCancel = { type: "job-cancel"; jobId: string };
export type CloudRunSelfCheck = { type: "run-self-check"; unitId: string };
export type CloudMessage =
  | CloudWelcome
  | CloudReject
  | CloudJobStart
  | CloudJobAnswer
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
        !Array.isArray(value.units) ||
        !value.units.every(
          (unit) =>
            isObject(unit) &&
            isString(unit.unitId) &&
            isString(unit.classKey) &&
            isString(unit.label) &&
            isString(unit.adapter),
        )
      )
        return undefined;
      return value as BridgeHello;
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

function isJobEvent(value: unknown): value is JobEvent {
  if (!isObject(value)) return false;
  switch (value.kind) {
    case "progress":
      return isString(value.text);
    case "ask":
      return isString(value.question);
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
      return isString(value.tenantId) ? (value as CloudWelcome) : undefined;
    case "reject":
      return isString(value.reason) ? (value as CloudReject) : undefined;
    case "job-start": {
      const request = value.request;
      return isString(value.jobId) &&
        isString(value.unitId) &&
        isObject(request) &&
        isString(request.issueKey) &&
        isString(request.summary) &&
        isString(request.description)
        ? (value as CloudJobStart)
        : undefined;
    }
    case "job-answer":
      return isString(value.jobId) && isString(value.text)
        ? (value as CloudJobAnswer)
        : undefined;
    case "job-cancel":
      return isString(value.jobId) ? (value as CloudJobCancel) : undefined;
    case "run-self-check":
      return isString(value.unitId) ? (value as CloudRunSelfCheck) : undefined;
    default:
      return undefined;
  }
}
