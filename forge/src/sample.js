// "Try a sample" on Legion's admin page: one click puts the practice machine on
// the site, creates a work item in a project the person picks, saves a small
// cavity-flow job on it and assigns it to Simulation Server, all as the person.
// A judge sees a real run without connecting anything.

import { MACHINE_CLASSES, findAgentAccount, noAgent } from "./machines.js";
import { createWorkItem } from "./mcp.js";
import { assignMachine, saveJob } from "./panel.js";

export const SAMPLE_SUMMARY = "Sample: lid-driven cavity flow at Reynolds number 1,000";
export const SAMPLE_JOB = {
  classKey: "simulation-server",
  job: "cavity",
  unitId: "practice-01",
  values: { reynolds: 1000, mesh: 20, endTime: 0.5, deltaT: 0.005 },
};
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,49}$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Legion's panel shows on work items in software and business projects. Live
// finding (15 Dec 2026): a Product Discovery idea has no panel, so the sample
// would be a dead end there; service projects are left out too.
const PANEL_PROJECT_TYPES = ["software", "business"];

/** Projects the person can create work items in and where Legion's panel shows, by name (the first is the default). */
export async function sampleProjects({ jira }) {
  const response = await jira("GET", `/rest/api/3/project/search?action=create&typeKey=${PANEL_PROJECT_TYPES.join(",")}&maxResults=50&orderBy=name`);
  const values = Array.isArray(response.body?.values) ? response.body.values : [];
  return values
    .filter((p) => PROJECT_KEY.test(p?.key ?? "") && PANEL_PROJECT_TYPES.includes(p?.projectTypeKey))
    // Software projects first: that's where machines usually take work, so the default is one.
    .sort((x, y) => PANEL_PROJECT_TYPES.indexOf(x.projectTypeKey) - PANEL_PROJECT_TYPES.indexOf(y.projectTypeKey))
    .map((p) => ({ key: p.key, name: String(p.name ?? p.key) }));
}

export async function trySample(projectKey, { jira, cloud, accountId, wait = 1000, tries = 15 }) {
  if (!PROJECT_KEY.test(projectKey ?? "")) return { ok: false, message: "Pick a project for the sample work item." };
  const project = await jira("GET", `/rest/api/3/project/${encodeURIComponent(projectKey)}`);
  if (project.status >= 400) return { ok: false, message: `${projectKey} doesn't exist or you can't see it.` };
  if (!PANEL_PROJECT_TYPES.includes(project.body?.projectTypeKey))
    return { ok: false, message: `Pick a software or business project: Legion's panel doesn't show on ${projectKey}'s work items.` };
  // 0. Jira must have the machine as an assignee (Rovo), or nothing can run: check before making anything.
  const className = MACHINE_CLASSES.find((c) => c.key === SAMPLE_JOB.classKey)?.name ?? "Simulation Server";
  if (!(await findAgentAccount(className, jira))) return { ok: false, message: noAgent(className) };
  // 1. The practice machine, if it isn't on the site yet; it connects within seconds.
  let overview = await cloud("/forge/admin/overview", {});
  if (!overview?.practice?.enabled) await cloud("/forge/admin/practice", { enabled: true });
  const ready = (o) =>
    (o?.classes ?? []).some((c) => (c.units ?? []).some((u) => u.unitId === SAMPLE_JOB.unitId && u.state === "ready"));
  for (let i = 0; i < tries && !ready(overview); i++) {
    await sleep(wait);
    overview = await cloud("/forge/admin/overview", {});
  }
  if (!ready(overview))
    return { ok: false, message: "The practice machine is on this site but isn't ready yet. Try again in a minute." };
  // 2. The work item, as the person.
  const made = await createWorkItem(projectKey, SAMPLE_SUMMARY, jira);
  if (made.error) return { ok: false, message: made.error };
  // 3. Its job, checked against the practice server's limits, then the assignment that starts it.
  const saved = await saveJob(made.issueKey, SAMPLE_JOB, { jira, cloud, accountId });
  if (!saved.ok) return { ok: false, issueKey: made.issueKey, message: saved.message };
  const assigned = await assignMachine(made.issueKey, SAMPLE_JOB.classKey, { jira });
  if (!assigned.ok) return { ok: false, issueKey: made.issueKey, message: assigned.message };
  return { ok: true, issueKey: made.issueKey, sentence: saved.sentence };
}
