// A machine adapter: how the Bridge actually drives one kind of machine.
// Adapters: sim (built in), shell (any command-line tool, e.g. OpenFOAM), later serial (Arduino).

import type { JobValues } from "../../protocol/connector.ts";
import type { JobEvent, JobRequest } from "../../protocol/protocol.ts";

/**
 * What an adapter is asked to run: the job and its values, already checked
 * against the connector's limits by the Bridge. The ticket text is context only.
 */
export type RunRequest = JobRequest & { job: string; values: JobValues };

export type JobContext = {
  /** Report progress, a result file, etc. */
  emit(event: Exclude<JobEvent, { kind: "ask" | "needs_help" | "done" | "failed" | "fault" }>): void;
  /** Ask the requester a question in Jira; resolves with their reply. */
  ask(question: string): Promise<string>;
  /**
   * Ask a person to do one physical step ("Unplug laptop-01 from power").
   * Legion puts it on their Jira board; resolves when they mark it Done.
   * Check afterwards that it really was done, where the machine can tell.
   */
  needsHelp(step: string): Promise<void>;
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
  run(request: RunRequest, context: JobContext): Promise<JobOutcome>;
  selfCheck(): Promise<{ passed: boolean; detail: string }>;
}

export type { UnitSetup as UnitConfig } from "./connector.ts";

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
