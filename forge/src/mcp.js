// Legion's tools for any coding agent, served through Atlassian's MCP server
// (rovo:mcp in manifest.yml): list_machines, run_on_machine, get_run_result.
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
import { assignMachine, saveJob } from "./panel.js";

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

export async function runOnMachineTool(payload, { jira, cloud, accountId }) {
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

  const saved = await saveJob(issueKey, { classKey: machineClass.key, job: job.id, values, unitId }, { jira, cloud, accountId });
  if (!saved.ok) return fail(saved.message);

  // The run record names the agent: "Claude Code via MCP (AI agent), acting for <person>".
  // The name is the agent's own label; Jira's history shows the person it acts for.
  const agent = typeof payload?.agentName === "string" && payload.agentName.trim() ? payload.agentName.trim().slice(0, 40) : "An AI agent";
  try {
    await cloud("/forge/agent-assignment", { issueKey, agentName: `${agent} via MCP`, approverAccountId: accountId ?? undefined });
  } catch {
    // Attribution is best effort; the run itself still names the person in Jira's history.
  }

  const assigned = await assignMachine(issueKey, machineClass.key, { jira });
  if (!assigned.ok) return fail(assigned.message);
  const base = await siteUrl(jira);
  return {
    ok: true,
    ran: true,
    issueKey,
    ...(base ? { url: `${base}/browse/${issueKey}` } : {}),
    ...(created ? { createdWorkItem: true } : {}),
    job: saved.sentence,
    message: `${assigned.message.split(".")[0]}.`,
    next: `Call get_run_result with issueKey ${issueKey} every 15–30 seconds until finished is true.`,
  };
}

// --- get_run_result ------------------------------------------------------------

export async function getRunResultTool(payload, { jira, jiraText, cloud }) {
  const issueKey = typeof payload?.issueKey === "string" ? payload.issueKey.trim().toUpperCase() : "";
  if (!ISSUE_KEY.test(issueKey)) return { ok: false, message: "issueKey must be a work item key such as PLAT-12." };

  // Jira, as the person, decides whether they may see this work item at all.
  const issue = await jira("GET", `/rest/api/3/issue/${q(issueKey)}?fields=attachment,summary`);
  if (issue.status === 404 || issue.status === 403) return { ok: false, message: `${issueKey} doesn't exist, or you can't see it.` };
  if (issue.status >= 300) return { ok: false, message: `Jira didn't return ${issueKey} (${issue.status}).` };

  const panel = await cloud("/forge/panel", { issueKey, detail: true });
  const run = panel?.run;
  if (!run) return { ok: true, issueKey, finished: false, message: `Nothing has run on ${issueKey} yet. Use run_on_machine to start a run.` };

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
  const base = await siteUrl(jira);
  return {
    ok: true,
    issueKey,
    ...(base ? { url: `${base}/browse/${issueKey}` } : {}),
    finished,
    status,
    machine: run.unit ? `${run.unit.label} (${run.unit.unitId}), a ${run.className}` : run.className,
    ...(run.unit?.state === "out-of-service" ? { machineState: `${run.unit.label} is out of service until its repair is resolved.` } : {}),
    startedAt: run.startedAt,
    ...(run.endedAt ? { endedAt: run.endedAt } : {}),
    ...(run.summary ? { result: run.summary } : {}),
    ...(run.question ? { question: run.question, howToAnswer: "A person answers by commenting on the work item." } : {}),
    ...(run.help ? { help: run.help } : {}),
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
