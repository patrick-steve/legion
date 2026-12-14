// Logic behind Legion's Jira event triggers. Like machines.js, every function
// takes the event plus injected `jira(method, path, body?)` (as the app) and
// `cloud(path, body)` clients, so it is tested without Forge (test/).
//
// Why these exist: Jira starts a machine agent only when a PERSON assigns the
// work item. Automation rules and other apps can assign it, but no agent
// session starts, so Legion Cloud starts the run itself (see cloud/src/watcher.ts).

import { MACHINE_CLASSES } from "./machines.js";

const q = encodeURIComponent;
const record = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});

async function user(jira, accountId) {
  if (typeof accountId !== "string" || !accountId) return undefined;
  const response = await jira("GET", `/rest/api/3/user?accountId=${q(accountId)}`);
  return response.status === 200 ? response.body : undefined;
}

/** The assignee's account id after this change, from the changelog or the issue. */
export function newAssigneeId(event) {
  const items = record(event?.changelog).items ?? [];
  const change = Array.isArray(items) ? items.find((item) => item?.field === "assignee" || item?.fieldId === "assignee") : undefined;
  return change?.to ?? record(record(record(event?.issue).fields).assignee).accountId;
}

/**
 * avi:jira:assigned:issue. If the new assignee is one of Legion's machine
 * agents, tell Legion Cloud who assigned it. Cloud waits briefly and starts the
 * run only if Jira didn't (it does for people, not for rules or apps).
 */
export async function onAssigned(event, { jira, cloud }) {
  const issueKey = record(event?.issue).key;
  const assigneeId = newAssigneeId(event);
  if (!issueKey || !assigneeId) return { skipped: "no assignee" };
  const assignee = await user(jira, assigneeId);
  if (assignee?.accountType !== "app") return { skipped: "not a machine" };
  const machine = MACHINE_CLASSES.find((c) => c.name === assignee.displayName);
  if (!machine) return { skipped: "not a machine" };

  const actorId = typeof event?.atlassianId === "string" ? event.atlassianId : null;
  const actor = await user(jira, actorId);
  await cloud("/forge/assigned", {
    issueKey,
    classKey: machine.key,
    agentAccountId: assigneeId,
    actorAccountId: actorId,
    actorType: actor?.accountType ?? null,
    actorName: actor?.displayName ?? null,
  });
  return { forwarded: machine.key };
}

/**
 * avi:jira:updated:issue, for Legion's own tickets:
 * - a help request (legion-help) moved to Done: the machine's job carries on
 *   (or stops, if it was closed as Won't Do). Any way of closing counts: board,
 *   workflow button, automation; only the status category matters.
 * - a repair ticket (legion-repair) resolved: run the machine's self-check; it
 *   goes back into the pool only if the check passes.
 */
export async function onUpdated(event, { jira, cloud }) {
  const issueKey = record(event?.issue).key;
  const items = record(event?.changelog).items ?? [];
  const statusChanged = Array.isArray(items) && items.some((item) => ["status", "resolution"].includes(item?.field ?? item?.fieldId));
  if (!issueKey || !statusChanged) return { skipped: "no status change" };
  const response = await jira("GET", `/rest/api/3/issue/${q(issueKey)}?fields=labels,status,resolution`);
  const fields = record(record(response.body).fields);
  const labels = Array.isArray(fields.labels) ? fields.labels : [];
  const isHelp = labels.includes("legion-help");
  if (!isHelp && !labels.includes("legion-repair")) return { skipped: "not a Legion ticket" };
  if (record(record(fields.status).statusCategory).key !== "done") return { skipped: "not resolved" };
  if (isHelp) {
    const actorAccountId = typeof event?.atlassianId === "string" ? event.atlassianId : null;
    const result = await cloud("/forge/help-done", {
      issueKey,
      actorAccountId,
      resolution: record(fields.resolution).name ?? null,
      status: record(fields.status).name ?? null,
    });
    return { helpDone: issueKey, result: result?.result };
  }
  const unitLabel = labels.find((label) => typeof label === "string" && label.startsWith("legion-unit-"));
  if (!unitLabel) return { skipped: "no unit label" };
  const unitId = unitLabel.slice("legion-unit-".length);
  // Who resolved it: if the self-check passes, the next repair for the same fault goes to them.
  const actorAccountId = typeof event?.atlassianId === "string" ? event.atlassianId : null;
  await cloud("/forge/self-check", { unitId, repairIssueKey: issueKey, actorAccountId });
  return { selfCheck: unitId };
}

/** Plain text of an ADF document (comments). */
export function adfText(node) {
  if (!node || typeof node !== "object") return "";
  if (node.type === "text") return String(node.text ?? "");
  const children = Array.isArray(node.content) ? node.content.map(adfText) : [];
  const joined = children.join(node.type === "doc" ? "\n" : "");
  return node.type === "paragraph" ? joined.trim() : joined;
}

/**
 * avi:jira:commented:issue. A person's comment may answer a question from a
 * machine run that Legion started itself (no agent panel for those runs).
 */
export async function onCommented(event, { jira, cloud }) {
  const issueKey = record(event?.issue).key;
  const commentId = record(event?.comment).id;
  if (!issueKey || !commentId) return { skipped: "no comment" };
  const response = await jira("GET", `/rest/api/3/issue/${q(issueKey)}/comment/${q(commentId)}`);
  if (response.status !== 200) return { skipped: "comment not readable" };
  const author = record(record(response.body).author);
  if (author.accountType !== "atlassian" || !author.accountId) return { skipped: "not a person" };
  const text = adfText(record(response.body).body).trim();
  if (!text) return { skipped: "empty" };
  const result = await cloud("/forge/comment", { issueKey, authorAccountId: author.accountId, text });
  return { result: result?.result };
}
