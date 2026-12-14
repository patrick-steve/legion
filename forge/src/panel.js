// Logic behind Legion's panel on a work item: the job form now, the run card
// later. Like machines.js, every function takes injected `jira(method, path,
// body?)` (as the person using the panel) and `cloud(path, body)` clients, so
// it is tested without Forge (test/panel.test.js).
//
// The chosen job is saved on the work item as the issue property "legion-job".
// Whoever assigns the work item to that machine type afterwards (a person, an
// automation rule, Rovo), the run uses it. Legion Cloud and the Bridge check
// it against the owner's limits again before anything runs.

import { MACHINE_CLASSES, findAgentAccount } from "./machines.js";

export const SAVED_JOB_PROPERTY = "legion-job";
const ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,49}-[1-9][0-9]{0,9}$/;
const UNIT_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const q = encodeURIComponent;

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** Everything the panel shows for one work item. */
export async function loadPanel(issueKey, { jira, cloud }) {
  if (!ISSUE_KEY.test(issueKey ?? "")) throw new Error("No work item.");
  const [machines, issue] = await Promise.all([
    cloud("/forge/panel", { issueKey }),
    jira("GET", `/rest/api/3/issue/${q(issueKey)}?fields=assignee&properties=${SAVED_JOB_PROPERTY}`),
  ]);
  const fields = isObject(issue.body?.fields) ? issue.body.fields : {};
  const assignee = isObject(fields.assignee) ? fields.assignee : null;
  const machine = assignee?.accountType === "app" ? MACHINE_CLASSES.find((c) => c.name === assignee.displayName) : undefined;
  const saved = issue.body?.properties?.[SAVED_JOB_PROPERTY];
  return {
    issueKey,
    classes: machines.classes,
    run: machines.run,
    savedJob: isObject(saved) && typeof saved.classKey === "string" && typeof saved.job === "string" ? saved : null,
    assignee: assignee ? { name: assignee.displayName ?? "someone", machineClass: machine?.key ?? null } : null,
  };
}

/**
 * Checks the job against the owner's limits (in Legion Cloud), then saves it on
 * the work item as the person, so only people who can edit it can set its job.
 */
export async function saveJob(issueKey, input, { jira, cloud, accountId }) {
  if (!ISSUE_KEY.test(issueKey ?? "")) return { ok: false, message: "No work item." };
  const machineClass = MACHINE_CLASSES.find((c) => c.key === input?.classKey);
  if (!machineClass) return { ok: false, message: "Pick a machine type." };
  if (typeof input?.job !== "string" || !input.job) return { ok: false, message: "Pick a job." };
  const unitId = typeof input.unitId === "string" && UNIT_ID.test(input.unitId) ? input.unitId : null;
  const values = {};
  for (const [key, value] of Object.entries(isObject(input.values) ? input.values : {}))
    if (typeof value === "string" || typeof value === "number") values[key] = String(value).slice(0, 100);

  const check = await cloud("/forge/job-check", { classKey: machineClass.key, job: input.job, values, unitId });
  if (!check?.ok) return { ok: false, message: check?.message ?? "Legion couldn't check that job." };

  const saved = {
    classKey: machineClass.key,
    job: input.job,
    values: check.values,
    unitId,
    savedBy: accountId ?? null,
    savedAt: new Date().toISOString(),
  };
  const put = await jira("PUT", `/rest/api/3/issue/${q(issueKey)}/properties/${SAVED_JOB_PROPERTY}`, saved);
  if (put.status === 403 || put.status === 404) return { ok: false, message: `You can't edit ${issueKey}, so you can't set its job.` };
  if (put.status >= 300) return { ok: false, message: `Jira didn't save the job (${put.status}). Try again.` };
  return { ok: true, savedJob: saved, sentence: check.sentence, missing: check.missing ?? [] };
}

export async function clearJob(issueKey, { jira }) {
  if (!ISSUE_KEY.test(issueKey ?? "")) return { ok: false, message: "No work item." };
  const response = await jira("DELETE", `/rest/api/3/issue/${q(issueKey)}/properties/${SAVED_JOB_PROPERTY}`);
  return response.status < 300 || response.status === 404 ? { ok: true } : { ok: false, message: `You can't edit ${issueKey}.` };
}

/**
 * Assigns the work item to a machine type, as the person. Jira's Assignee
 * picker hides agent accounts, but the field accepts them, and an assignment
 * made by a person starts the machine (checks/agent-assign-probe.md, A2). If it
 * is already assigned to that machine, it is unassigned first, so this also
 * runs it again.
 */
export async function assignMachine(issueKey, classKey, { jira }) {
  if (!ISSUE_KEY.test(issueKey ?? "")) return { ok: false, message: "No work item." };
  const machineClass = MACHINE_CLASSES.find((c) => c.key === classKey);
  if (!machineClass) return { ok: false, message: "Pick a machine type." };
  const agent = await findAgentAccount(machineClass.name, jira);
  if (!agent) return { ok: false, message: `The ${machineClass.name} agent isn't set up on this site yet. Ask a Jira admin to check the Legion app.` };

  const current = await jira("GET", `/rest/api/3/issue/${q(issueKey)}?fields=assignee`);
  if (current.status === 404) return { ok: false, message: `${issueKey} doesn't exist, or you can't see it.` };
  const again = current.body?.fields?.assignee?.accountId === agent.accountId;
  if (again) {
    const clear = await jira("PUT", `/rest/api/3/issue/${q(issueKey)}/assignee`, { accountId: null });
    if (clear.status >= 300) return { ok: false, message: `You don't have permission to assign ${issueKey}.` };
  }
  const put = await jira("PUT", `/rest/api/3/issue/${q(issueKey)}/assignee`, { accountId: agent.accountId });
  if (put.status === 403 || put.status === 400) return { ok: false, message: `You don't have permission to assign ${issueKey}.` };
  if (put.status >= 300) return { ok: false, message: `Jira refused the assignment (${put.status}).` };
  return {
    ok: true,
    message: `${again ? "Running it again on" : "Assigned to"} ${machineClass.name}. Progress shows here and in the work item's agent panel.`,
  };
}
