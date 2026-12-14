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
export async function saveJob(issueKey, input, { jira, cloud, accountId, proposal }) {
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
    // An AI agent's proposal waits here for a person's Approve (see approveRun).
    ...(proposal ? { proposal: { ...proposal, sentence: check.sentence, status: "pending" } } : {}),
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

// --- "Agents propose. People approve." (user decision, 14 Dec 2026) ------------
// A coding agent over MCP never assigns a machine itself: its run is saved on the
// work item as a proposal, and a person approves or declines it in this panel.
// Approving assigns the work item as that person, so Jira's own permissions and
// the machine's operator list apply to them, and the run record reads
// "Proposed by <agent> (AI agent), acting for <person> · approved by <person>".

async function readSaved(issueKey, jira) {
  const response = await jira("GET", `/rest/api/3/issue/${q(issueKey)}/properties/${SAVED_JOB_PROPERTY}`);
  if (response.status === 404) return { missing: true };
  if (response.status >= 300) return { error: `You can't see ${issueKey}.` };
  const value = response.body?.value;
  return isObject(value) ? { saved: value } : { missing: true };
}

/** The person's own name, for the run's steps and comments. */
export async function myName(jira) {
  try {
    const me = await jira("GET", "/rest/api/3/myself");
    return typeof me.body?.displayName === "string" ? me.body.displayName : null;
  } catch {
    return null;
  }
}

/** A comment from Legion (as the app), so it never reads as the person's own answer. */
export async function postNote(issueKey, paragraphs, appJira) {
  if (!appJira) return;
  const content = paragraphs.map((parts) => ({
    type: "paragraph",
    content: parts.map((part) => (typeof part === "string" ? { type: "text", text: part } : { type: "mention", attrs: { id: part.mention } })),
  }));
  // Never posted as the person: a person's comment can answer the machine.
  try {
    const response = await appJira("POST", `/rest/api/3/issue/${q(issueKey)}/comment`, { body: { type: "doc", version: 1, content } });
    if (response.status >= 300) console.error(`[legion] note on ${issueKey} refused`, response.status, JSON.stringify(response.body).slice(0, 300));
  } catch (error) {
    // The proposal itself is on the work item; the comment only notifies.
    console.error(`[legion] note on ${issueKey} failed`, String(error));
  }
}

export async function approveRun(issueKey, { jira, cloud, accountId }) {
  if (!ISSUE_KEY.test(issueKey ?? "")) return { ok: false, message: "No work item." };
  const read = await readSaved(issueKey, jira);
  if (read.error) return { ok: false, message: read.error };
  const saved = read.saved;
  const proposal = saved?.proposal;
  if (!proposal || proposal.status !== "pending") return { ok: false, message: "There's no run waiting for approval on this work item." };
  if (!accountId) return { ok: false, message: "Legion couldn't tell who is approving. Reload the page and try again." };

  // The owner's limits may have changed since the agent proposed it.
  const check = await cloud("/forge/job-check", { classKey: saved.classKey, job: saved.job, values: Object.fromEntries(Object.entries(saved.values ?? {}).map(([k, v]) => [k, String(v)])), unitId: saved.unitId ?? null });
  if (!check?.ok) return { ok: false, message: check?.message ?? "Legion couldn't check that job." };

  try {
    await cloud("/forge/agent-assignment", {
      issueKey,
      agentName: proposal.agentName,
      approverAccountId: accountId,
      ...(proposal.actingFor ? { actingForAccountId: proposal.actingFor } : {}),
      ...(saved.unitId ? { classKey: saved.classKey, unit: saved.unitId } : {}),
    });
  } catch {
    return { ok: false, message: "Legion couldn't record who proposed this run, so nothing was assigned. Try again in a minute." };
  }
  // Marked approved first: Legion Cloud refuses to start a run whose proposal is still pending.
  const property = `/rest/api/3/issue/${q(issueKey)}/properties/${SAVED_JOB_PROPERTY}`;
  const approved = { ...saved, proposal: { ...proposal, status: "approved", decidedBy: accountId, decidedAt: new Date().toISOString() } };
  const put = await jira("PUT", property, approved);
  if (put.status === 403 || put.status === 404) return { ok: false, message: `You can't edit ${issueKey}, so you can't approve its run.` };
  if (put.status >= 300) return { ok: false, message: `Jira didn't save the approval (${put.status}). Try again.` };
  const assigned = await assignMachine(issueKey, saved.classKey, { jira });
  if (!assigned.ok) {
    await jira("PUT", property, saved); // still waiting for approval
    return assigned;
  }
  return { ok: true, message: `Approved. ${assigned.message}` };
}

export async function declineRun(issueKey, { jira, accountId, appJira }) {
  if (!ISSUE_KEY.test(issueKey ?? "")) return { ok: false, message: "No work item." };
  const read = await readSaved(issueKey, jira);
  if (read.error) return { ok: false, message: read.error };
  const saved = read.saved;
  const proposal = saved?.proposal;
  if (!proposal || proposal.status !== "pending") return { ok: false, message: "There's no run waiting for approval on this work item." };
  const declined = { ...saved, proposal: { ...proposal, status: "declined", decidedBy: accountId ?? null, decidedAt: new Date().toISOString() } };
  const put = await jira("PUT", `/rest/api/3/issue/${q(issueKey)}/properties/${SAVED_JOB_PROPERTY}`, declined);
  if (put.status === 403 || put.status === 404) return { ok: false, message: `You can't edit ${issueKey}, so you can't decline its run.` };
  if (put.status >= 300) return { ok: false, message: `Jira didn't save that (${put.status}). Try again.` };
  const name = (await myName(jira)) ?? "A person";
  await postNote(issueKey, [[`${name} declined the run ${proposal.agentName} (AI agent) proposed. Nothing ran.`]], appJira);
  return { ok: true, message: "Declined. Nothing ran." };
}

/** A person answers the machine's question here: their own words, or an agent's suggestion approved. */
export async function answerQuestion(issueKey, input, { jira, cloud, accountId }) {
  if (!ISSUE_KEY.test(issueKey ?? "")) return { ok: false, message: "No work item." };
  if (!accountId) return { ok: false, message: "Legion couldn't tell who is answering. Reload the page and try again." };
  const approve = input?.approveSuggestion === true;
  const text = typeof input?.text === "string" ? input.text.trim().slice(0, 4000) : "";
  if (!approve && !text) return { ok: false, message: "Type an answer first." };
  // Only someone who can see the work item answers its machine.
  const visible = await jira("GET", `/rest/api/3/issue/${q(issueKey)}?fields=summary`);
  if (visible.status >= 300) return { ok: false, message: `You can't see ${issueKey}.` };
  const result = await cloud("/forge/answer", {
    issueKey,
    actorAccountId: accountId,
    actorName: await myName(jira),
    ...(approve ? { approveSuggestion: true } : { text }),
  });
  switch (result?.result) {
    case "answered":
      return { ok: true, message: "Sent to the machine. It carries on now." };
    case "not-permitted":
      return { ok: false, message: "Only the machine's listed operators can answer it." };
    case "no-suggestion":
      return { ok: false, message: "That suggestion is gone. Answer it yourself instead." };
    default:
      return { ok: false, message: "The machine isn't waiting for an answer any more." };
  }
}
