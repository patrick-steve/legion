// Legion's tools for any coding agent, served through Atlassian's MCP server
// (rovo:mcp in manifest.yml): list_machines, run_on_machine, get_run_result,
// suggest_answer, get_machine_history.
//
// "Agents propose. People approve." (user decision, 14 Dec 2026): an agent's
// run, and its answer to a machine's question, wait on the work item until a
// person approves them in Legion's panel. Runs outside the owner's limits are
// refused at once and never reach a person.
//
// They reuse the job form's code (panel.js), so an agent gets exactly what a
// person gets in Jira: the same owner's limits, the same refusal sentences, the
// same run on the same work item. Every Jira call runs as the person who
// connected the agent, so the agent can only do what that person can already
// do. Legion Cloud data about a work item is returned only after Jira has shown
// that the person can see it.
//
// Like the other modules, functions take injected clients — `jira(method,
// path, body?)` as the person, `jiraText(path)` for raw file content and
// `cloud(path, body)` — and are tested without Forge (test/mcp.test.js).

import { MACHINE_CLASSES, machineClassFrom } from "./machines.js";
import { SAVED_JOB_PROPERTY, myName, postNote, saveJob } from "./panel.js";

const ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,49}-[1-9][0-9]{0,9}$/;
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,49}$/;
const q = encodeURIComponent;
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const norm = (text) => String(text ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const FINISHED = new Set(["completed", "failed", "rejected", "canceled"]);
const OUTCOME_WORDS = {
  completed: "Done",
  failed: "Failed",
  rejected: "Not run",
  canceled: "Canceled",
  running: "Running",
  "waiting-for-input": "Waiting for an answer",
  "needs-help": "Needs help",
};
const TEXT_FILE = /\.(csv|txt|log|json|md|out|tsv)$/i;
const TEXT_LIMIT = 64 * 1024; // files read back inline
const TEXT_TAIL = 4000; // characters of each kept, from the end (where errors are)

// --- list_machines -------------------------------------------------------------

/** One job as an agent needs it: what each value means and its owner's limits. */
function describeJob(job) {
  return {
    job: job.id,
    name: job.label,
    ...(job.description ? { description: job.description } : {}),
    values: Object.entries(job.values ?? {}).map(([key, spec]) => ({
      key,
      name: spec.label ?? key,
      type: spec.type,
      ...(spec.unit ? { unit: spec.unit } : {}),
      ...(typeof spec.min === "number" ? { min: spec.min } : {}),
      ...(typeof spec.max === "number" ? { max: spec.max } : {}),
      ...(Array.isArray(spec.enum) ? { allowed: spec.enum } : {}),
      ...(spec.default !== undefined ? { default: spec.default } : {}),
      ...(spec.required ? { required: true } : {}),
      ...(spec.help ? { help: spec.help } : {}),
    })),
  };
}

export async function listMachinesTool({ cloud }) {
  const overview = await cloud("/forge/machines", {});
  const machineTypes = overview.classes
    .filter((c) => c.units.length)
    .map((c) => ({
      machineType: c.name,
      free: c.free,
      ...(c.restricted ? { operatorsOnly: true } : {}),
      units: c.units.map((u) => ({ name: u.label, id: u.unitId, state: u.state, ...(u.reason ? { reason: u.reason } : {}) })),
      jobs: (c.jobs ?? []).map(describeJob),
    }));
  if (!machineTypes.length)
    return {
      machineTypes,
      note: "No machines are connected to this site yet. A Jira admin connects one from Apps → Legion machines → Connect a machine, then runs `npx legion-bridge --code <code>` on that computer.",
    };
  return {
    machineTypes,
    note: "Limits are set by each machine's owner and are enforced: a value outside them is refused and nothing runs. Use run_on_machine with machineType, job and values.",
  };
}

// --- run_on_machine ------------------------------------------------------------

/** Values arrive as a JSON object string, or as "key=value, key=value". */
export function parseValues(raw) {
  if (raw === undefined || raw === null || raw === "") return { values: {} };
  if (isObject(raw)) return { values: raw };
  const text = String(raw).trim();
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      if (isObject(parsed)) return { values: parsed };
    } catch {
      // fall through to the error below
    }
    return { error: 'values must be a JSON object such as {"reynolds": 1000, "mesh": 20}.' };
  }
  const values = {};
  for (const part of text.split(/[,;\n]+/)) {
    if (!part.trim()) continue;
    const match = part.match(/^\s*([^=:]+?)\s*[=:]\s*(.+?)\s*$/);
    if (!match) return { error: `Couldn't read "${part.trim().slice(0, 40)}". Give values as {"key": value} or key=value pairs.` };
    values[match[1]] = match[2];
  }
  return { values };
}

/** Maps the agent's names for values (key or label, any case) to the job's keys. */
function valuesForJob(job, given) {
  const values = {};
  const unknown = [];
  for (const [name, value] of Object.entries(given)) {
    const key =
      Object.keys(job.values ?? {}).find((k) => k === name) ??
      Object.entries(job.values ?? {}).find(([k, spec]) => norm(k) === norm(name) || norm(spec.label) === norm(name))?.[0];
    if (!key) unknown.push(name);
    else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") values[key] = String(value);
  }
  return { values, unknown };
}

const pickJob = (jobs, wanted) => {
  if (!wanted) return jobs.length === 1 ? jobs[0] : undefined;
  return jobs.find((j) => j.id === wanted) ?? jobs.find((j) => norm(j.id) === norm(wanted) || norm(j.label) === norm(wanted));
};

const pickUnit = (units, wanted) =>
  units.find((u) => u.unitId === wanted) ?? units.find((u) => norm(u.unitId) === norm(wanted) || norm(u.label) === norm(wanted));

/** A Task (else the project's first standard type), created as the person. */
async function createWorkItem(projectKey, summary, jira) {
  const types = await jira("GET", `/rest/api/3/issue/createmeta/${q(projectKey)}/issuetypes`);
  if (types.status === 404 || types.status === 403) return { error: `You can't create work items in ${projectKey}, or it doesn't exist.` };
  const list = Array.isArray(types.body?.issueTypes) ? types.body.issueTypes : Array.isArray(types.body?.values) ? types.body.values : [];
  const standard = list.filter((t) => !t.subtask);
  const type = standard.find((t) => norm(t.name) === "task") ?? standard[0];
  if (!type) return { error: `${projectKey} has no work item type Legion can create.` };
  const created = await jira("POST", "/rest/api/3/issue", {
    fields: { project: { key: projectKey }, summary, issuetype: { id: type.id } },
  });
  if (created.status >= 300 || !ISSUE_KEY.test(created.body?.key ?? ""))
    return { error: `Jira didn't create the work item (${created.status}). Check you can create work items in ${projectKey}.` };
  return { issueKey: created.body.key };
}

async function siteUrl(jira) {
  try {
    const info = await jira("GET", "/rest/api/3/serverInfo");
    return typeof info.body?.baseUrl === "string" ? info.body.baseUrl.replace(/\/$/, "") : null;
  } catch {
    return null;
  }
}

const agentLabel = (payload) =>
  `${typeof payload?.agentName === "string" && payload.agentName.trim() ? payload.agentName.trim().slice(0, 40) : "An AI agent"} via MCP`;
const reasonOf = (payload) => (typeof payload?.reason === "string" ? payload.reason.trim().slice(0, 1000) : "");
const PANEL = "Legion's panel on this work item (Legion · Run on a machine, on the right)";

export async function runOnMachineTool(payload, { jira, appJira, cloud, accountId }) {
  const fail = (message) => ({ ok: false, ran: false, message });

  const machineClass = machineClassFrom(payload?.machineType);
  if (!machineClass) return fail(`Pick a machineType: ${MACHINE_CLASSES.map((c) => c.name).join(", ")}. list_machines shows which are connected.`);
  const overview = await cloud("/forge/machines", {});
  const info = overview.classes.find((c) => c.key === machineClass.key);
  if (!info?.units.length) return fail(`No ${machineClass.name} is connected to this site.`);

  const jobs = info.jobs ?? [];
  const job = pickJob(jobs, typeof payload?.job === "string" ? payload.job.trim() : "");
  if (!job)
    return fail(
      `${payload?.job ? `The ${machineClass.name} has no job "${String(payload.job).slice(0, 40)}". ` : ""}Pick a job: ${jobs.map((j) => `${j.id} (${j.label})`).join(", ")}.`,
    );

  const parsed = parseValues(payload?.values);
  if (parsed.error) return fail(parsed.error);
  const { values, unknown } = valuesForJob(job, parsed.values);
  if (unknown.length)
    return fail(`${job.label} has no value called ${unknown.map((n) => `"${String(n).slice(0, 30)}"`).join(", ")}. Its values: ${Object.keys(job.values ?? {}).join(", ")}.`);

  let unitId = null;
  if (typeof payload?.unit === "string" && payload.unit.trim()) {
    const unit = pickUnit(info.units, payload.unit.trim());
    if (!unit) return fail(`There is no ${machineClass.name} called "${payload.unit.trim().slice(0, 40)}". Units: ${info.units.map((u) => `${u.label} (${u.unitId})`).join(", ")}.`);
    unitId = unit.unitId;
  }

  // The owner's limits first, so a refused job leaves nothing behind in Jira.
  const check = await cloud("/forge/job-check", { classKey: machineClass.key, job: job.id, values, unitId });
  if (!check?.ok) return fail(check?.message ?? "Legion couldn't check that job.");

  let issueKey = typeof payload?.issueKey === "string" ? payload.issueKey.trim().toUpperCase() : "";
  let created = false;
  if (issueKey) {
    if (!ISSUE_KEY.test(issueKey)) return fail("issueKey must be a work item key such as PLAT-12.");
  } else {
    const projectKey = typeof payload?.projectKey === "string" ? payload.projectKey.trim().toUpperCase() : "";
    const summary = typeof payload?.summary === "string" ? payload.summary.trim().slice(0, 250) : "";
    if (!PROJECT_KEY.test(projectKey) || !summary)
      return fail("Give issueKey (an existing work item), or projectKey and summary to create one. Every run lives on a Jira work item.");
    const made = await createWorkItem(projectKey, summary, jira);
    if (made.error) return fail(made.error);
    issueKey = made.issueKey;
    created = true;
  }

  // Proposed, not run: the job waits on the work item for a person's Approve.
  // The name is the agent's own label; the person it acts for is who connected it.
  const agentName = agentLabel(payload);
  const reason = reasonOf(payload);
  const actingForName = await myName(jira);
  const proposal = { agentName, actingFor: accountId ?? null, actingForName, reason, proposedAt: new Date().toISOString() };
  const saved = await saveJob(issueKey, { classKey: machineClass.key, job: job.id, values, unitId }, { jira, cloud, accountId, proposal });
  if (!saved.ok) return fail(saved.message);

  await postNote(
    issueKey,
    [
      [`🤖 ${agentName} (AI agent), acting for `, ...(accountId ? [{ mention: accountId }] : [actingForName ?? "a person"]), `, proposes a run: ${saved.sentence}`],
      ...(reason ? [[`Reason: ${reason}`]] : []),
      [`Nothing runs until a person approves it in ${PANEL}.`],
    ],
    appJira,
  );
  const base = await siteUrl(jira);
  return {
    ok: true,
    ran: false,
    status: "Waiting for approval",
    issueKey,
    ...(base ? { url: `${base}/browse/${issueKey}` } : {}),
    ...(created ? { createdWorkItem: true } : {}),
    job: saved.sentence,
    message: `Proposed on ${issueKey}. Nothing runs until a person approves it in Jira. Tell the person and give them the link.`,
    next: `Call get_run_result with issueKey ${issueKey} every 30–60 seconds: it says when a person approves or declines, then how the run goes. Don't propose it again meanwhile.`,
  };
}

// --- suggest_answer ------------------------------------------------------------

export async function suggestAnswerTool(payload, { jira, appJira, cloud, accountId }) {
  const fail = (message) => ({ ok: false, message });
  const issueKey = typeof payload?.issueKey === "string" ? payload.issueKey.trim().toUpperCase() : "";
  if (!ISSUE_KEY.test(issueKey)) return fail("issueKey must be a work item key such as PLAT-12.");
  const answer = typeof payload?.answer === "string" ? payload.answer.trim().slice(0, 500) : "";
  if (!answer) return fail("Give the answer you suggest, such as A or a value.");
  const reason = reasonOf(payload);
  if (!reason) return fail("Give your reason, from the run's results: a person reads it before approving.");

  const issue = await jira("GET", `/rest/api/3/issue/${q(issueKey)}?fields=summary`);
  if (issue.status === 404 || issue.status === 403) return fail(`${issueKey} doesn't exist, or you can't see it.`);
  if (issue.status >= 300) return fail(`Jira didn't return ${issueKey} (${issue.status}).`);

  const agentName = agentLabel(payload);
  const actingForName = await myName(jira);
  const result = await cloud("/forge/suggest-answer", {
    issueKey,
    agentName,
    answer,
    reason,
    ...(accountId ? { actingForAccountId: accountId } : {}),
    actingForName,
  });
  if (!result?.ok) return fail(`The machine on ${issueKey} isn't waiting for an answer. Call get_run_result to see where the run is.`);
  await postNote(
    issueKey,
    [
      [`🤖 ${agentName} (AI agent), acting for `, ...(accountId ? [{ mention: accountId }] : [actingForName ?? "a person"]), `, suggests an answer to the machine's question: ${answer}`],
      [`Reason: ${reason}`],
      [`The machine gets it only when a person approves it in ${PANEL}, where they can also give their own answer.`],
    ],
    appJira,
  );
  const base = await siteUrl(jira);
  return {
    ok: true,
    issueKey,
    ...(base ? { url: `${base}/browse/${issueKey}` } : {}),
    status: "Waiting for approval",
    question: result.question,
    message: "Suggested. The machine gets your answer only when a person approves it in Jira. Tell the person and give them the link.",
    next: `Call get_run_result with issueKey ${issueKey} every 30–60 seconds.`,
  };
}

// --- get_run_result ------------------------------------------------------------

export async function getRunResultTool(payload, { jira, jiraText, cloud }) {
  const issueKey = typeof payload?.issueKey === "string" ? payload.issueKey.trim().toUpperCase() : "";
  if (!ISSUE_KEY.test(issueKey)) return { ok: false, message: "issueKey must be a work item key such as PLAT-12." };

  // Jira, as the person, decides whether they may see this work item at all.
  const issue = await jira("GET", `/rest/api/3/issue/${q(issueKey)}?fields=attachment,summary&properties=${SAVED_JOB_PROPERTY}`);
  if (issue.status === 404 || issue.status === 403) return { ok: false, message: `${issueKey} doesn't exist, or you can't see it.` };
  if (issue.status >= 300) return { ok: false, message: `Jira didn't return ${issueKey} (${issue.status}).` };

  const panel = await cloud("/forge/panel", { issueKey, detail: true });
  const latest = panel?.run;
  const base = await siteUrl(jira);
  const link = base ? { url: `${base}/browse/${issueKey}` } : {};

  // A proposal newer than the latest run is what this work item is waiting on.
  const proposal = issue.body?.properties?.[SAVED_JOB_PROPERTY]?.proposal;
  const proposedAt = Date.parse(proposal?.proposedAt ?? "");
  const decidedAt = Date.parse(proposal?.decidedAt ?? "");
  const runAfter = (time) => latest && Date.parse(latest.startedAt) >= time - 5000;
  if (proposal && Number.isFinite(proposedAt) && !runAfter(proposedAt)) {
    if (proposal.status === "pending")
      return {
        ok: true,
        issueKey,
        ...link,
        finished: false,
        status: "Waiting for approval",
        job: proposal.sentence,
        message: "Proposed and waiting for a person to approve it in Jira. Nothing has run.",
        next: "Call get_run_result again in 30–60 seconds. Don't propose it again.",
      };
    if (proposal.status === "declined")
      return { ok: true, issueKey, ...link, finished: true, status: "Declined", job: proposal.sentence, message: "A person declined this run. Nothing ran. Ask them what to change before proposing another." };
    if (proposal.status === "approved" && Number.isFinite(decidedAt) && !runAfter(decidedAt))
      return { ok: true, issueKey, ...link, finished: false, status: "Approved, starting", job: proposal.sentence, next: "Call get_run_result again in 15 seconds." };
  }
  const run = latest;
  if (!run) return { ok: true, issueKey, finished: false, message: `Nothing has run on ${issueKey} yet. Use run_on_machine to propose a run.` };

  // Not finished until the machine's files and record are on the work item.
  const finished = !run.live && !run.saving && FINISHED.has(run.outcome);
  const since = Date.parse(run.startedAt) - 5000;
  const files = (Array.isArray(issue.body?.fields?.attachment) ? issue.body.fields.attachment : []).filter(
    (file) => Date.parse(file.created) >= since,
  );
  const attachments = [];
  for (const file of files) {
    const entry = { name: file.filename, type: file.mimeType, bytes: file.size };
    const isText = TEXT_FILE.test(file.filename ?? "") || /^text\//.test(file.mimeType ?? "") || file.mimeType === "application/json";
    if (isText && file.size <= TEXT_LIMIT && jiraText) {
      try {
        const content = await jiraText(`/rest/api/3/attachment/content/${q(file.id)}?redirect=false`);
        if (typeof content === "string")
          Object.assign(entry, content.length > TEXT_TAIL ? { content: content.slice(-TEXT_TAIL), contentNote: `last ${TEXT_TAIL} characters` } : { content });
      } catch {
        // listed without content
      }
    } else if (/^image\//.test(file.mimeType ?? "")) {
      entry.note = "Image: open the work item to see it.";
    }
    attachments.push(entry);
  }

  const status = run.queued ? "Queued" : (OUTCOME_WORDS[run.outcome] ?? run.outcome);
  return {
    ok: true,
    issueKey,
    ...link,
    finished,
    status,
    machine: run.unit ? `${run.unit.label} (${run.unit.unitId}), a ${run.className}` : run.className,
    ...(run.unit?.state === "out-of-service" ? { machineState: `${run.unit.label} is out of service until its repair is resolved.` } : {}),
    startedAt: run.startedAt,
    ...(run.endedAt ? { endedAt: run.endedAt } : {}),
    ...(run.summary ? { result: run.summary } : {}),
    ...(run.question
      ? {
          question: run.question,
          ...(run.suggestion
            ? {
                suggestion: { answer: run.suggestion.answer, reason: run.suggestion.reason, by: run.suggestion.agentName },
                howToAnswer: "A suggestion is waiting for a person to approve it in Jira. Don't suggest again unless the person asks.",
              }
            : {
                howToAnswer:
                  "A person answers in Jira. If the run's results show which answer is right, call suggest_answer with it and your reason; a person approves it before the machine gets it.",
              }),
        }
      : {}),
    ...(run.help
      ? { help: { ...run.help, note: "This step needs a person's hands. Only a person can do it and mark it Done; tell them." } }
      : {}),
    ...(run.repairIssueKey ? { repairWorkItem: run.repairIssueKey } : {}),
    steps: (run.steps ?? []).map((step) => `${step.at} ${step.text}`),
    attachments,
    ...(finished
      ? {}
      : run.saving && FINISHED.has(run.outcome)
        ? { next: "The machine has finished; its files are still being attached. Call get_run_result again in a few seconds." }
        : { next: "Still going. Call get_run_result again in 15–30 seconds." }),
  };
}

/**
 * A machine's recent runs, newest first: what it ran, for which work item, how
 * it ended, and who or which agent started it. Read it before proposing a run
 * ("did this case already blow up at this time step?") or when a machine
 * fails ("what changed since its last good run?"). Only runs on work items the
 * person can see in Jira are returned.
 */
export async function getMachineHistoryTool(payload, { jira, cloud }) {
  const machine = typeof payload?.machine === "string" ? payload.machine.trim().slice(0, 80) : "";
  if (!machine) return { ok: false, message: "Name the machine, such as cfd-01 or CFD Server 1 (from list_machines)." };
  const limit = Number.isFinite(Number(payload?.limit)) && Number(payload.limit) > 0 ? Math.min(Number(payload.limit), 50) : 20;
  let history;
  try {
    history = await cloud("/forge/machine-history", { machine, limit });
  } catch (error) {
    if (error.status === 404 || error.status === 400) {
      let message = `There is no machine called "${machine}".`;
      try {
        message = JSON.parse(error.body).error ?? message;
      } catch {}
      return { ok: false, message };
    }
    throw error;
  }

  // Jira, as the person, decides which of those work items they may see.
  const keys = [...new Set(history.runs.map((run) => run.issueKey))];
  const visible = new Map();
  if (keys.length) {
    const fetched = await jira("POST", "/rest/api/3/issue/bulkfetch", { issueIdsOrKeys: keys, fields: ["summary"] });
    for (const issue of fetched.status < 300 ? (fetched.body?.issues ?? []) : []) visible.set(issue.key, issue.fields?.summary ?? "");
  }
  const base = await siteUrl(jira);
  const names = new Map();
  for (const id of [...new Set(history.runs.filter((run) => visible.has(run.issueKey)).map((run) => run.by).filter(Boolean))].slice(0, 10)) {
    const user = await jira("GET", `/rest/api/3/user?accountId=${q(id)}`);
    if (user.status < 300 && typeof user.body?.displayName === "string") names.set(id, user.body.displayName);
  }
  const runs = history.runs
    .filter((run) => visible.has(run.issueKey))
    .map((run) => ({
      issueKey: run.issueKey,
      workItem: visible.get(run.issueKey),
      ...(base ? { url: `${base}/browse/${run.issueKey}` } : {}),
      outcome: run.outcome,
      job: run.job,
      result: run.summary,
      ended: run.endedAt,
      startedBy: run.agent
        ? `${run.agent} (AI agent)${run.by ? `, approved by ${names.get(run.by) ?? "a person"}` : ""}`
        : (names.get(run.by) ?? (run.by ? "a person" : "an automation rule or app")),
      ...(run.repairIssueKey ? { repairWorkItem: run.repairIssueKey } : {}),
    }));
  const hidden = history.runs.length - runs.length;
  const { machine: unit } = history;
  return {
    ok: true,
    machine: { id: unit.unitId, name: unit.label, type: unit.type, state: unit.state, ...(unit.reason ? { reason: unit.reason } : {}) },
    runs,
    message: runs.length
      ? `${unit.label}'s last ${runs.length} run${runs.length === 1 ? "" : "s"}, newest first.${hidden ? ` ${hidden} more ${hidden === 1 ? "is" : "are"} on work items you can't see.` : ""}`
      : hidden
        ? `${unit.label}'s recent runs are all on work items you can't see.`
        : `${unit.label} hasn't run anything yet.`,
    search: `In Jira, search for every work item that ran on it with JQL: legionRanOn = "${unit.unitId}"`,
  };
}
