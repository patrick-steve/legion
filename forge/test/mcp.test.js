import assert from "node:assert/strict";
import { test } from "node:test";
import { getRunResultTool, listMachinesTool, parseValues, runOnMachineTool } from "../src/mcp.js";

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
function fakes({ visible = true, run = null, attachments = [], files = {}, canCreate = true } = {}) {
  const calls = [];
  const jira = async (method, path, body) => {
    calls.push({ method, path, body });
    if (path === "/rest/api/3/serverInfo") return { status: 200, body: { baseUrl: "https://site.example/" } };
    if (path.startsWith("/rest/api/3/users/search")) return { status: 200, body: [SIM] };
    if (path.startsWith("/rest/api/3/issue/createmeta/PLAT/issuetypes"))
      return canCreate ? { status: 200, body: { issueTypes: [{ id: "1", name: "Sub-task", subtask: true }, { id: "2", name: "Story" }, { id: "3", name: "Task" }] } } : { status: 403 };
    if (method === "POST" && path === "/rest/api/3/issue") return { status: 201, body: { key: "PLAT-99" } };
    if (method === "GET" && path.startsWith("/rest/api/3/issue/PLAT-7?fields=attachment"))
      return visible ? { status: 200, body: { fields: { summary: "x", attachment: attachments } } } : { status: 404 };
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
    return undefined;
  };
  return { jira, jiraText, cloud, calls, accountId: "pat" };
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

test("run_on_machine saves the checked job and assigns the work item, as the person, naming the agent", async () => {
  const f = fakes();
  const result = await runOnMachineTool(
    { machineType: "simulation server", job: "Lid-driven cavity flow", values: '{"Reynolds number": 1000}', issueKey: "plat-7", agentName: "Claude Code" },
    f,
  );
  assert.equal(result.ok, true);
  assert.equal(result.issueKey, "PLAT-7");
  assert.equal(result.url, "https://site.example/browse/PLAT-7");
  assert.match(result.job, /Reynolds number 1,000/);
  assert.match(result.next, /get_run_result/);
  const check = f.calls.find((c) => c.path === "/forge/job-check");
  assert.deepEqual(check.body, { classKey: "simulation-server", job: "cavity", values: { reynolds: "1000" }, unitId: null }, "labels map to value keys");
  const saved = f.calls.find((c) => c.method === "PUT" && c.path.includes("/properties/legion-job"));
  assert.equal(saved.body.savedBy, "pat");
  const note = f.calls.find((c) => c.path === "/forge/agent-assignment");
  assert.deepEqual(note.body, { issueKey: "PLAT-7", agentName: "Claude Code via MCP", approverAccountId: "pat" });
  const assign = f.calls.find((c) => c.method === "PUT" && c.path.endsWith("/assignee"));
  assert.deepEqual(assign.body, { accountId: "agent-sim" });
  assert.ok(f.calls.indexOf(note) < f.calls.indexOf(assign), "the agent is named before the run starts");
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
  assert.equal((await runOnMachineTool({ machineType: "Test Rig" }, f)).message, "No Test Rig is connected to this site.");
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
  assert.match(live.howToAnswer, /commenting on the work item/);
  assert.match(live.next, /again/);

  const saving = await getRunResultTool({ issueKey: "PLAT-7" }, fakes({ run: { ...run, outcome: "completed", saving: true } }));
  assert.equal(saving.finished, false, "not finished while its files are still being attached");
  assert.equal(saving.status, "Done");
  assert.match(saving.next, /files are still being attached/);

  assert.match((await getRunResultTool({ issueKey: "PLAT-7" }, fakes())).message, /Nothing has run on PLAT-7 yet/);
});
