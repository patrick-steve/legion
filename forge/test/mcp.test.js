import assert from "node:assert/strict";
import { test } from "node:test";
import { getMachineHistoryTool, getRunResultTool, listMachinesTool, parseValues, runOnMachineTool, suggestAnswerTool } from "../src/mcp.js";

const SIM = { accountId: "agent-sim", accountType: "app", displayName: "Simulation Server", active: true };
const CAVITY = {
  id: "cavity",
  label: "Lid-driven cavity flow",
  summary: "run the lid-driven cavity flow at Reynolds number {reynolds} on a {mesh} × {mesh} grid",
  values: {
    reynolds: { type: "number", label: "Reynolds number", min: 1, max: 2000, default: 100 },
    mesh: { type: "integer", label: "Mesh", unit: "cells per side", min: 5, max: 200, default: 20 },
  },
};
const MACHINES = {
  classes: [
    { key: "test-rig", name: "Test Rig", units: [], free: 0, jobs: [] },
    {
      key: "simulation-server",
      name: "Simulation Server",
      restricted: false,
      free: 1,
      units: [
        { unitId: "cfd-01", label: "CFD Server 1", state: "ready" },
        { unitId: "cfd-02", label: "CFD Server 2", state: "busy" },
      ],
      jobs: [CAVITY],
    },
  ],
};
const REFUSAL = "Refused: Reynolds number 5,000 is over the Simulation Server's limit (1–2,000), set by its owner. Nothing ran. Only the owner can raise it.";

/** Fake Jira (as the person) and Legion Cloud, recording every call. */
function fakes({ visible = true, run = null, attachments = [], files = {}, canCreate = true, saved, waiting = true } = {}) {
  const calls = [];
  const appJira = async (method, path, body) => {
    calls.push({ app: true, method, path, body });
    return { status: 201 };
  };
  const jira = async (method, path, body) => {
    calls.push({ method, path, body });
    if (path === "/rest/api/3/myself") return { status: 200, body: { displayName: "Pat" } };
    if (path === "/rest/api/3/serverInfo") return { status: 200, body: { baseUrl: "https://site.example/" } };
    if (path.startsWith("/rest/api/3/users/search")) return { status: 200, body: [SIM] };
    if (path.startsWith("/rest/api/3/issue/createmeta/PLAT/issuetypes"))
      return canCreate ? { status: 200, body: { issueTypes: [{ id: "1", name: "Sub-task", subtask: true }, { id: "2", name: "Story" }, { id: "3", name: "Task" }] } } : { status: 403 };
    if (method === "POST" && path === "/rest/api/3/issue") return { status: 201, body: { key: "PLAT-99" } };
    if (method === "GET" && path.startsWith("/rest/api/3/issue/PLAT-7?fields=attachment"))
      return visible
        ? { status: 200, body: { fields: { summary: "x", attachment: attachments }, properties: saved ? { "legion-job": saved } : {} } }
        : { status: 404 };
    if (method === "GET" && path === "/rest/api/3/issue/PLAT-7?fields=summary") return visible ? { status: 200, body: { fields: { summary: "x" } } } : { status: 404 };
    if (method === "GET" && /\/rest\/api\/3\/issue\/PLAT-(7|99)\?fields=assignee$/.test(path)) return { status: 200, body: { fields: { assignee: null } } };
    if (method === "PUT") return { status: path.endsWith("/assignee") ? 204 : 200 };
    return { status: 404 };
  };
  const jiraText = async (path) => {
    calls.push({ text: path });
    const id = path.match(/content\/([^?]+)/)[1];
    return files[id];
  };
  const cloud = async (path, body) => {
    calls.push({ path, body });
    if (path === "/forge/machines") return MACHINES;
    if (path === "/forge/job-check")
      return Number(body.values.reynolds) > 2000
        ? { ok: false, message: REFUSAL }
        : { ok: true, values: { reynolds: Number(body.values.reynolds ?? 100), mesh: 20 }, missing: [], sentence: "A free Simulation Server will run the lid-driven cavity flow at Reynolds number 1,000 on a 20 × 20 grid." };
    if (path === "/forge/panel") return { classes: [], run };
    if (path === "/forge/suggest-answer") return waiting ? { ok: true, question: "A: 0.002 s, B: 0.001 s or C: stop?" } : { ok: false, reason: "not-waiting" };
    return undefined;
  };
  return { jira, appJira, jiraText, cloud, calls, accountId: "pat" };
}

test("list_machines gives connected types, their units and each job's values with the owner's limits", async () => {
  const result = await listMachinesTool(fakes());
  assert.equal(result.machineTypes.length, 1, "types with no machines connected are left out");
  const sim = result.machineTypes[0];
  assert.equal(sim.machineType, "Simulation Server");
  assert.deepEqual(sim.units[0], { name: "CFD Server 1", id: "cfd-01", state: "ready" });
  assert.deepEqual(sim.jobs[0].values[0], { key: "reynolds", name: "Reynolds number", type: "number", min: 1, max: 2000, default: 100 });
  assert.equal(sim.jobs[0].values[1].unit, "cells per side");
  assert.match(result.note, /refused and nothing runs/);
});

test("values are read from JSON or key=value pairs", () => {
  assert.deepEqual(parseValues('{"reynolds": 1000}'), { values: { reynolds: 1000 } });
  assert.deepEqual(parseValues("reynolds=1000, Mesh: 40"), { values: { reynolds: "1000", Mesh: "40" } });
  assert.deepEqual(parseValues(""), { values: {} });
  assert.match(parseValues("{oops").error, /JSON object/);
});

test("run_on_machine only proposes: the checked job waits on the work item for a person's approval", async () => {
  const f = fakes();
  const result = await runOnMachineTool(
    {
      machineType: "simulation server",
      job: "Lid-driven cavity flow",
      values: '{"Reynolds number": 1000}',
      issueKey: "plat-7",
      agentName: "Claude Code",
      reason: "Re 1000 is the next point of the sweep.",
    },
    f,
  );
  assert.equal(result.ok, true);
  assert.equal(result.ran, false, "nothing runs on an agent's say-so");
  assert.equal(result.status, "Waiting for approval");
  assert.equal(result.issueKey, "PLAT-7");
  assert.equal(result.url, "https://site.example/browse/PLAT-7");
  assert.match(result.job, /Reynolds number 1,000/);
  assert.match(result.message, /Nothing runs until a person approves it/);
  assert.match(result.next, /get_run_result/);
  const check = f.calls.find((c) => c.path === "/forge/job-check");
  assert.deepEqual(check.body, { classKey: "simulation-server", job: "cavity", values: { reynolds: "1000" }, unitId: null }, "labels map to value keys");
  const saved = f.calls.find((c) => c.method === "PUT" && c.path.includes("/properties/legion-job"));
  assert.equal(saved.body.savedBy, "pat");
  const { proposedAt, ...proposal } = saved.body.proposal;
  assert.ok(Date.parse(proposedAt));
  assert.deepEqual(proposal, {
    agentName: "Claude Code via MCP",
    actingFor: "pat",
    actingForName: "Pat",
    reason: "Re 1000 is the next point of the sweep.",
    sentence: "A free Simulation Server will run the lid-driven cavity flow at Reynolds number 1,000 on a 20 × 20 grid.",
    status: "pending",
  });
  assert.equal(f.calls.some((c) => c.path?.endsWith("/assignee") && c.method === "PUT"), false, "never assigned by the agent");
  assert.equal(f.calls.some((c) => c.path === "/forge/agent-assignment"), false);
  const comment = f.calls.find((c) => c.app && c.path === "/rest/api/3/issue/PLAT-7/comment");
  const [first, reason, last] = comment.body.body.content.map((p) => p.content);
  assert.equal(first[0].text, "🤖 Claude Code via MCP (AI agent), acting for ");
  assert.deepEqual(first[1], { type: "mention", attrs: { id: "pat" } }, "the person it acts for is notified");
  assert.match(first[2].text, /proposes a run: A free Simulation Server will run/);
  assert.equal(reason[0].text, "Reason: Re 1000 is the next point of the sweep.");
  assert.match(last[0].text, /^Nothing runs until a person approves it in Legion's panel/);
});

test("run_on_machine refuses values over the owner's limit before touching Jira", async () => {
  const f = fakes();
  const result = await runOnMachineTool({ machineType: "Simulation Server", values: '{"reynolds": 5000}', projectKey: "PLAT", summary: "Too fast" }, f);
  assert.deepEqual(result, { ok: false, ran: false, message: REFUSAL });
  assert.equal(f.calls.some((c) => c.method && c.method !== "GET"), false, "no work item created, nothing saved or assigned");
});

test("run_on_machine creates a Task for the run when given a project and summary", async () => {
  const f = fakes();
  const result = await runOnMachineTool({ machineType: "Simulation Server", job: "cavity", values: "reynolds=1000", projectKey: "plat", summary: "Cavity at Re 1000", unit: "CFD Server 2" }, f);
  assert.equal(result.ok, true);
  assert.equal(result.issueKey, "PLAT-99");
  assert.equal(result.createdWorkItem, true);
  const create = f.calls.find((c) => c.method === "POST");
  assert.deepEqual(create.body.fields, { project: { key: "PLAT" }, summary: "Cavity at Re 1000", issuetype: { id: "3" } });
  assert.equal(f.calls.find((c) => c.path === "/forge/job-check").body.unitId, "cfd-02", "a unit named by label is pinned by id");
});

test("run_on_machine explains what's wrong in plain words", async () => {
  const f = fakes();
  assert.match((await runOnMachineTool({ machineType: "toaster" }, f)).message, /Pick a machineType: Test Rig, Simulation Server, Computer/);
  assert.equal((await runOnMachineTool({ machineType: "Test Rig" }, f)).message,
    "No Test Rig is connected on this site yet. To connect one, a Jira admin opens ⚙ Settings → Marketplace apps → Legion machines and follows Connect a machine. To try Legion first, they can add the practice machine there with one click: a Simulation Server that Legion hosts. Nothing ran.",
  );
  assert.match((await runOnMachineTool({ machineType: "Simulation Server", job: "dam break" }, f)).message, /has no job "dam break"\. Pick a job: cavity \(Lid-driven cavity flow\)/);
  assert.match((await runOnMachineTool({ machineType: "Simulation Server", values: '{"speed": 3}' }, f)).message, /has no value called "speed"\. Its values: reynolds, mesh/);
  assert.match((await runOnMachineTool({ machineType: "Simulation Server", unit: "cfd-09" }, f)).message, /There is no Simulation Server called "cfd-09"\. Units: CFD Server 1 \(cfd-01\)/);
  assert.match((await runOnMachineTool({ machineType: "Simulation Server" }, f)).message, /Give issueKey .*or projectKey and summary/);
  assert.match((await runOnMachineTool({ machineType: "Simulation Server", projectKey: "PLAT", summary: "x" }, fakes({ canCreate: false }))).message, /can't create work items in PLAT/);
});

test("get_run_result shows nothing to someone who can't see the work item", async () => {
  const f = fakes({ visible: false, run: { outcome: "completed" } });
  assert.deepEqual(await getRunResultTool({ issueKey: "PLAT-7" }, f), { ok: false, message: "PLAT-7 doesn't exist, or you can't see it." });
  assert.equal(f.calls.some((c) => c.path === "/forge/panel"), false, "Legion's data is never read for an unseen work item");
});

test("get_run_result returns the outcome, the step log and this run's files, with text files inline", async () => {
  const run = {
    className: "Simulation Server",
    unit: { unitId: "cfd-01", label: "CFD Server 1", state: "ready" },
    outcome: "failed",
    live: false,
    queued: false,
    question: null,
    help: null,
    startedAt: "2026-12-14T08:40:00.000Z",
    endedAt: "2026-12-14T08:40:30.000Z",
    summary: "The solution blew up at t = 0.12 s (Courant 14).",
    repairIssueKey: null,
    steps: [{ at: "2026-12-14T08:40:01.000Z", kind: "progress", text: "Meshing 20 × 20" }],
  };
  const attachments = [
    { id: "10", filename: "PLAT-7-velocity.png", mimeType: "image/png", size: 90000, created: "2026-12-14T08:40:29.000Z" },
    { id: "11", filename: "PLAT-7-residuals.csv", mimeType: "text/csv", size: 120, created: "2026-12-14T08:40:29.000Z" },
    { id: "9", filename: "old-run.csv", mimeType: "text/csv", size: 120, created: "2026-12-14T07:00:00.000Z" },
  ];
  const f = fakes({ run, attachments, files: { 11: "time,Ux\n0.1,1e+30\n" } });
  const result = await getRunResultTool({ issueKey: "PLAT-7" }, f);
  assert.equal(result.finished, true);
  assert.equal(result.status, "Failed");
  assert.equal(result.machine, "CFD Server 1 (cfd-01), a Simulation Server");
  assert.equal(result.result, "The solution blew up at t = 0.12 s (Courant 14).");
  assert.deepEqual(result.steps, ["2026-12-14T08:40:01.000Z Meshing 20 × 20"]);
  assert.deepEqual(
    result.attachments.map((a) => a.name),
    ["PLAT-7-velocity.png", "PLAT-7-residuals.csv"],
    "only this run's files",
  );
  assert.equal(result.attachments[1].content, "time,Ux\n0.1,1e+30\n");
  assert.match(result.attachments[0].note, /Image/);
  assert.deepEqual(f.calls.find((c) => c.path === "/forge/panel").body, { issueKey: "PLAT-7", detail: true });

  const live = await getRunResultTool({ issueKey: "PLAT-7" }, fakes({ run: { ...run, outcome: "waiting-for-input", live: true, question: "Time step too large. Retry at 0.001 s?", endedAt: null } }));
  assert.equal(live.finished, false);
  assert.equal(live.status, "Waiting for an answer");
  assert.match(live.howToAnswer, /suggest_answer/);
  const suggested = await getRunResultTool(
    { issueKey: "PLAT-7" },
    fakes({ run: { ...run, outcome: "waiting-for-input", live: true, question: "A, B or C?", endedAt: null, suggestion: { agentName: "Claude Code via MCP", answer: "A", reason: "Courant 6.87", at: "x" } } }),
  );
  assert.deepEqual(suggested.suggestion, { answer: "A", reason: "Courant 6.87", by: "Claude Code via MCP" });
  assert.match(suggested.howToAnswer, /waiting for a person to approve/);
  assert.match(live.next, /again/);

  const saving = await getRunResultTool({ issueKey: "PLAT-7" }, fakes({ run: { ...run, outcome: "completed", saving: true } }));
  assert.equal(saving.finished, false, "not finished while its files are still being attached");
  assert.equal(saving.status, "Done");
  assert.match(saving.next, /files are still being attached/);

  assert.match((await getRunResultTool({ issueKey: "PLAT-7" }, fakes())).message, /Nothing has run on PLAT-7 yet/);
});

test("get_run_result says when a proposed run waits for approval, was declined, or is starting", async () => {
  const proposal = { agentName: "Claude Code via MCP", sentence: "CFD Server 1 will run it.", proposedAt: "2026-12-14T09:00:00.000Z" };
  const old = { className: "Simulation Server", unit: null, outcome: "completed", live: false, startedAt: "2026-12-14T08:00:00.000Z", endedAt: "2026-12-14T08:01:00.000Z", steps: [] };

  const pending = await getRunResultTool({ issueKey: "PLAT-7" }, fakes({ run: old, saved: { classKey: "simulation-server", job: "cavity", proposal: { ...proposal, status: "pending" } } }));
  assert.equal(pending.finished, false);
  assert.equal(pending.status, "Waiting for approval");
  assert.equal(pending.job, "CFD Server 1 will run it.");
  assert.match(pending.next, /Don't propose it again/);

  const declined = await getRunResultTool({ issueKey: "PLAT-7" }, fakes({ saved: { proposal: { ...proposal, status: "declined", decidedAt: "2026-12-14T09:05:00.000Z" } } }));
  assert.equal(declined.finished, true);
  assert.equal(declined.status, "Declined");
  assert.match(declined.message, /Nothing ran/);

  const approved = { ...proposal, status: "approved", decidedAt: "2026-12-14T09:05:00.000Z" };
  const starting = await getRunResultTool({ issueKey: "PLAT-7" }, fakes({ run: old, saved: { proposal: approved } }));
  assert.equal(starting.status, "Approved, starting");
  assert.equal(starting.finished, false);

  const running = { ...old, outcome: "running", live: true, startedAt: "2026-12-14T09:05:03.000Z", endedAt: null };
  assert.equal((await getRunResultTool({ issueKey: "PLAT-7" }, fakes({ run: running, saved: { proposal: approved } }))).status, "Running", "the approved run itself");
});

test("suggest_answer needs a reason, and only suggests: a person approves before the machine gets it", async () => {
  const f = fakes();
  assert.match((await suggestAnswerTool({ issueKey: "PLAT-7", answer: "A" }, f)).message, /Give your reason/);
  assert.match((await suggestAnswerTool({ issueKey: "PLAT-7", reason: "x" }, f)).message, /Give the answer/);
  assert.match((await suggestAnswerTool({ issueKey: "PLAT-7", answer: "A", reason: "x" }, fakes({ visible: false }))).message, /can't see it/);
  assert.match((await suggestAnswerTool({ issueKey: "PLAT-7", answer: "A", reason: "x" }, fakes({ waiting: false }))).message, /isn't waiting for an answer/);

  const result = await suggestAnswerTool(
    { issueKey: "plat-7", answer: "A", reason: "Courant number reached 6.87; it must stay below 1.", agentName: "Claude Code" },
    f,
  );
  assert.equal(result.ok, true);
  assert.equal(result.status, "Waiting for approval");
  assert.match(result.message, /only when a person approves it/);
  assert.deepEqual(f.calls.find((c) => c.path === "/forge/suggest-answer").body, {
    issueKey: "PLAT-7",
    agentName: "Claude Code via MCP",
    answer: "A",
    reason: "Courant number reached 6.87; it must stay below 1.",
    actingForAccountId: "pat",
    actingForName: "Pat",
  });
  const comment = f.calls.find((c) => c.app && c.path === "/rest/api/3/issue/PLAT-7/comment");
  assert.ok(comment, "posted as Legion, so it is never read as the person's own answer");
  assert.match(comment.body.body.content[0].content[2].text, /suggests an answer to the machine's question: A/);
});

test("get_machine_history: a machine's runs on work items the person can see, newest first, with who started them", async () => {
  const calls = [];
  const jira = async (method, path, body) => {
    calls.push({ method, path, body });
    if (path === "/rest/api/3/serverInfo") return { status: 200, body: { baseUrl: "https://site.example" } };
    // Jira returns only the work items this person may see.
    if (path === "/rest/api/3/issue/bulkfetch")
      return { status: 200, body: { issues: [{ key: "PLAT-7", fields: { summary: "Cavity at Re 1000" } }, { key: "PLAT-8", fields: { summary: "Mesh study" } }] } };
    if (path === "/rest/api/3/user?accountId=user-1") return { status: 200, body: { displayName: "Pat" } };
    return { status: 404 };
  };
  const cloud = async (path, body) => {
    calls.push({ cloud: path, body });
    return {
      machine: { unitId: "cfd-01", label: "CFD Server 1", type: "Simulation Server", state: "ready", reason: null },
      runs: [
        { issueKey: "PLAT-7", outcome: "Done", job: "Lid-driven cavity flow (run …)", summary: "Ran to t = 0.5 s", endedAt: "2026-12-14T09:00:00.000Z", by: "user-1", agent: "Coding agent via MCP", repairIssueKey: null },
        { issueKey: "SECRET-1", outcome: "Failed", job: "x", summary: "secret", endedAt: "2026-12-13T09:00:00.000Z", by: "user-9", agent: null, repairIssueKey: null },
        { issueKey: "PLAT-8", outcome: "Failed", job: "y", summary: "blew up", endedAt: "2026-12-12T09:00:00.000Z", by: "user-1", agent: null, repairIssueKey: "PLAT-90" },
      ],
    };
  };
  const result = await getMachineHistoryTool({ machine: "CFD Server 1", limit: 5 }, { jira, cloud });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.find((call) => call.cloud)?.body, { machine: "CFD Server 1", limit: 5 });
  assert.deepEqual(result.runs.map((run) => run.issueKey), ["PLAT-7", "PLAT-8"]);
  assert.equal(result.runs[0].startedBy, "Coding agent via MCP (AI agent), approved by Pat");
  assert.equal(result.runs[1].startedBy, "Pat");
  assert.equal(result.runs[1].repairWorkItem, "PLAT-90");
  assert.equal(result.runs[0].url, "https://site.example/browse/PLAT-7");
  assert.equal(result.message, "CFD Server 1's last 2 runs, newest first. 1 more is on work items you can't see.");
  assert.ok(!JSON.stringify(result).includes("secret"), "nothing from a work item the person can't see");
  assert.match(result.search, /legionRanOn = "cfd-01"/);

  const unknown = await getMachineHistoryTool({ machine: "toaster" }, {
    jira,
    cloud: async () => {
      throw Object.assign(new Error("404"), { status: 404, body: JSON.stringify({ error: 'There is no machine called "toaster".' }) });
    },
  });
  assert.deepEqual(unknown, { ok: false, message: 'There is no machine called "toaster".' });
});
