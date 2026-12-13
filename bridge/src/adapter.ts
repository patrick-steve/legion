// A machine adapter: how the Bridge actually drives one kind of machine.
// Adapters: sim (built in), shell (any command-line tool, e.g. OpenFOAM), later serial (Arduino).

import type { JobEvent, JobRequest } from "../../protocol/protocol.ts";

export type JobContext = {
  /** Report progress, a result file, etc. */
  emit(event: Exclude<JobEvent, { kind: "ask" | "done" | "failed" | "fault" }>): void;
  /** Ask the requester a question in Jira; resolves with their reply. */
  ask(question: string): Promise<string>;
  /** Aborted when the job is canceled from Jira. */
  signal: AbortSignal;
};

/**
 * What a run ends with. "failed": the job could not be done but the machine is
 * fine (stays in service). "fault": the machine is broken (out of service +
 * repair ticket). A thrown error counts as a fault.
 */
export type JobOutcome =
  | { kind: "done"; summary: string }
  | { kind: "failed"; reason: string; detail?: string }
  | { kind: "fault"; reason: string; detail?: string };

export interface Adapter {
  run(request: JobRequest, context: JobContext): Promise<JobOutcome>;
  selfCheck(): Promise<{ passed: boolean; detail: string }>;
}

export type UnitConfig = {
  unitId: string;
  classKey: string;
  label: string;
  adapter: string;
  options?: Record<string, unknown>;
};

export class CanceledError extends Error {
  constructor() {
    super("canceled");
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CanceledError());
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CanceledError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
