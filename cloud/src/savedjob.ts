// The job saved on a work item by Legion's panel (the job form), kept as the
// Jira issue property "legion-job". When the work item is assigned to a
// machine type, by a person, a rule or Rovo, the run uses that job and those
// values. Anyone who can edit the work item can change it, so it is treated
// as untrusted input: the limits are checked again by Legion Cloud and by the
// Bridge next to the machine.

import type { JobValue } from "../../protocol/connector.ts";

export const SAVED_JOB_PROPERTY = "legion-job";

export type SavedJob = {
  classKey: string;
  job: string;
  values: Record<string, JobValue>;
  unitId: string | null;
  /** Set while an AI agent's proposed run waits for a person's Approve: the agent's name. */
  pendingProposal?: string;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads the property's value; undefined when it isn't a saved job. */
export function parseSavedJob(raw: unknown): SavedJob | undefined {
  if (!isObject(raw) || typeof raw.classKey !== "string" || typeof raw.job !== "string" || !raw.job) return undefined;
  const values: Record<string, JobValue> = {};
  if (raw.values !== undefined) {
    if (!isObject(raw.values)) return undefined;
    for (const [key, value] of Object.entries(raw.values)) {
      if (typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) values[key] = value;
      else return undefined;
    }
  }
  const unitId = typeof raw.unitId === "string" && raw.unitId ? raw.unitId : null;
  const proposal = isObject(raw.proposal) ? raw.proposal : undefined;
  const pending =
    proposal?.status === "pending" ? (typeof proposal.agentName === "string" && proposal.agentName ? proposal.agentName.slice(0, 60) : "An AI agent") : undefined;
  return { classKey: raw.classKey, job: raw.job.slice(0, 64), values, unitId, ...(pending ? { pendingProposal: pending } : {}) };
}

/**
 * What a run takes from the saved job: the job, its values and a pinned unit.
 * A job saved for another machine type is not run on this one: the person is
 * told which type it was saved for.
 */
export function useSavedJob(
  saved: SavedJob | undefined,
  classKey: string,
  className: (key: string) => string,
): { job?: string; values?: Record<string, JobValue>; unitId?: string | null } | { mismatch: string } {
  if (!saved) return {};
  // "Agents propose. People approve.": an agent's run never starts by any route
  // (another tool setting the assignee, say) until a person approves it.
  if (saved.pendingProposal)
    return {
      mismatch: `Refused: ${saved.pendingProposal} (AI agent) proposed this run and it is waiting for a person's approval. Approve or decline it in Legion's panel on this work item. Nothing ran.`,
    };
  if (saved.classKey !== classKey)
    return {
      mismatch: `The job saved on this work item is for the ${className(saved.classKey)}, not the ${className(classKey)}. Assign it to the ${className(saved.classKey)}, or change the job in the Legion panel.`,
    };
  return { job: saved.job, values: saved.values, unitId: saved.unitId };
}
