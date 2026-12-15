import assert from "node:assert/strict";
import { test } from "node:test";
import { DISPATCHER_NAME, assignToMachine, describeRun, findAgentAccount, listMachines, machineClassFrom } from "../src/machines.js";

function fakeJira({ users, assignee = null, putStatus = 204 } = {}) {
  const calls = [];
  const jira = async (method, path, body) => {
    calls.push({ method, path, body });
    if (path.startsWith("/rest/api/3/users/search")) return { status: 200, body: users ?? [] };
    if (method === "GET" && path.startsWith("/rest/api/3/issue/"))
      return { status: 200, body: { fields: { assignee, summary: "x" } } };
    if (method === "PUT") return { status: putStatus, body: putStatus === 204 ? undefined : { errorMessages: ["no"] } };
    return { status: 404, body: {} };
  };
  return { jira, calls };
}

/** Legion Cloud with one Test Rig and one Simulation Server connected; other calls are recorded. */
const MACHINES = {
  classes: [
    { key: "test-rig", name: "Test Rig", free: 1, units: [{ unitId: "rig-01", label: "Rig 1", state: "ready" }] },
    { key: "simulation-server", name: "Simulation Server", free: 1, units: [{ unitId: "cfd-01", label: "CFD 1", state: "ready" }] },
    { key: "computer", name: "Computer", free: 0, units: [] },
  ],
};
const fakeCloud = (calls = [], other = async () => {}) => async (path, body) =>
  path === "/forge/machines" ? MACHINES : (calls.push({ path, body }), other(path, body));

const USERS = [
  { accountId: "old-rig", accountType: "app", displayName: "Test Rig", active: false },
  { accountId: "human", accountType: "atlassian", displayName: "Test Rig", active: true },
  { accountId: "rig", accountType: "app", displayName: "Test Rig", active: true },
  { accountId: "sim", accountType: "app", displayName: "Simulation Server", active: true },
];

test("machine class names from the model are matched loosely", () => {
  assert.equal(machineClassFrom("Test Rig")?.key, "test-rig");
  assert.equal(machineClassFrom("test-rig")?.key, "test-rig");
  assert.equal(machineClassFrom("the simulation server")?.key, "simulation-server");
  assert.equal(machineClassFrom("sim server")?.key, "simulation-server");
  assert.equal(machineClassFrom("rig")?.key, "test-rig");
  assert.equal(machineClassFrom("my computer")?.key, "computer");
  assert.equal(machineClassFrom("coffee machine"), undefined);
  assert.equal(machineClassFrom(""), undefined);
});

test("the agent account lookup skips deactivated accounts and people with the same name", async () => {
  const { jira } = fakeJira({ users: USERS });
  assert.deepEqual(await findAgentAccount("Test Rig", jira), { accountId: "rig", displayName: "Test Rig" });
  assert.equal(await findAgentAccount("Nothing", jira), undefined);
});

test("the Dispatcher announces itself to Legion Cloud, then assigns as the user", async () => {
  const { jira, calls } = fakeJira({ users: USERS });
  const cloudCalls = [];
  const cloud = fakeCloud(cloudCalls);
  const result = await assignToMachine({ issueKey: "plat-12", machine: "Test Rig" }, { jira, cloud, accountId: "user-1" });
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(cloudCalls, [
    { path: "/forge/agent-assignment", body: { issueKey: "PLAT-12", agentName: DISPATCHER_NAME, approverAccountId: "user-1" } },
  ]);
  const put = calls.find((call) => call.method === "PUT");
  assert.deepEqual(put, { method: "PUT", path: "/rest/api/3/issue/PLAT-12/assignee", body: { accountId: "rig" } });
});

test("assignment refuses bad input and reports Jira refusals plainly", async () => {
  const { jira } = fakeJira({ users: USERS });
  const cloud = fakeCloud();
  assert.equal((await assignToMachine({ issueKey: "nope", machine: "Test Rig" }, { jira, cloud })).ok, false);
  assert.match((await assignToMachine({ issueKey: "PLAT-1", machine: "toaster" }, { jira, cloud })).message, /Pick one of/);
  const refused = fakeJira({ users: USERS, putStatus: 403 });
  assert.match((await assignToMachine({ issueKey: "PLAT-1", machine: "rig" }, { jira: refused.jira, cloud })).message, /refused/);
  const missing = fakeJira({ users: [] });
  assert.match((await assignToMachine({ issueKey: "PLAT-1", machine: "rig" }, { jira: missing.jira, cloud })).message, /no Test Rig assignee on this site.*PLAT-1 was not assigned/);
});

test("the Dispatcher can ask for a specific unit; an unknown unit stops the assignment", async () => {
  const { jira, calls } = fakeJira({ users: USERS });
  const cloudCalls = [];
  const cloud = fakeCloud(cloudCalls);
  const result = await assignToMachine({ issueKey: "SIM-4", machine: "sim server", unit: " cfd-02 " }, { jira, cloud, accountId: "user-1" });
  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /run on cfd-02/);
  assert.deepEqual(cloudCalls[0].body, {
    issueKey: "SIM-4",
    agentName: DISPATCHER_NAME,
    approverAccountId: "user-1",
    classKey: "simulation-server",
    unit: "cfd-02",
  });
  assert.ok(calls.some((call) => call.method === "PUT"));

  const refused = fakeJira({ users: USERS });
  const unknown = fakeCloud([], async () => {
    const error = new Error("422");
    error.status = 422;
    error.body = JSON.stringify({ error: 'There is no Simulation Server called "cfd-09". Units: CFD 1 (cfd-01).' });
    throw error;
  });
  const no = await assignToMachine({ issueKey: "SIM-4", machine: "Simulation Server", unit: "cfd-09" }, { jira: refused.jira, cloud: unknown, accountId: "user-1" });
  assert.equal(no.ok, false);
  assert.match(no.message, /no Simulation Server called "cfd-09".*Nothing was assigned/);
  assert.equal(refused.calls.some((call) => call.method === "PUT"), false);
});

test("a work item already on the machine runs again, unless a run is going", async () => {
  const running = fakeJira({ users: USERS, assignee: { accountId: "rig" } });
  const busy = await assignToMachine({ issueKey: "PLAT-1", machine: "Test Rig" }, { jira: running.jira, cloud: fakeCloud([], async () => ({ run: { live: true } })) });
  assert.match(busy.message, /^The Test Rig is already running PLAT-1\./);
  assert.equal(running.calls.some((call) => call.method === "PUT"), false);

  const { jira, calls } = fakeJira({ users: USERS, assignee: { accountId: "rig" } });
  const again = await assignToMachine({ issueKey: "PLAT-1", machine: "Test Rig" }, { jira, cloud: fakeCloud([], async () => ({ run: { live: false } })) });
  assert.equal(again.ok, true, again.message);
  assert.match(again.message, /^Running PLAT-1 again on the Test Rig\./);
  assert.deepEqual(calls.filter((call) => call.method === "PUT").map((call) => call.body), [{ accountId: null }, { accountId: "rig" }], "unassigned, then assigned: Jira starts the agent");
});

test("the machine list reads well for Rovo", async () => {
  const text = await listMachines(async () => ({
    classes: [
      { key: "test-rig", name: "Test Rig", restricted: true, free: 0, units: [{ unitId: "rig-01", label: "Rig 1", state: "out-of-service", reason: "Motor stalled" }] },
      { key: "simulation-server", name: "Simulation Server", restricted: false, free: 0, units: [] },
    ],
  }));
  assert.match(text, /Test Rig: 0 free of 1 · operators only — Rig 1 \[rig-01\] \(out-of-service: Motor stalled\)/);
  assert.doesNotMatch(text, /Simulation Server/, "a type with no machine is not listed");
  assert.equal(
    await listMachines(async () => ({ classes: [{ key: "test-rig", name: "Test Rig", free: 0, units: [] }] })),
    "No machines are connected on this site yet. To connect one, a Jira admin opens ⚙ Settings → Marketplace apps → Legion machines and follows Connect a machine. To try Legion first, they can add the practice machine there with one click: a Simulation Server that Legion hosts.",
  );
});

test("assigning to a type with no machine says how to connect one, and assigns nothing", async () => {
  const { jira, calls } = fakeJira({ users: USERS });
  const result = await assignToMachine({ issueKey: "PLAT-5", machine: "Computer" }, { jira, cloud: fakeCloud() });
  assert.equal(result.ok, false);
  assert.match(result.message, /^No Computer is connected on this site yet\. To connect one, a Jira admin opens .* PLAT-5 was not assigned\.$/);
  assert.equal(calls.some((call) => call.method === "PUT"), false);
});

test("the Dispatcher says what the machine will do, in the panel's words, before it asks to assign", async () => {
  const saved = { classKey: "simulation-server", job: "cavity", values: { reynolds: 1000, deltaT: 0.1 }, unitId: null };
  const jira = async (method, path) => ({ status: 200, body: { fields: { summary: "x" }, properties: { "legion-job": saved } } });
  const checks = [];
  const sim = { ...MACHINES, classes: MACHINES.classes.map((c) => (c.key === "simulation-server" ? { ...c, jobs: [{ id: "cavity", label: "Lid-driven cavity flow" }] } : c)) };
  const cloud = async (path, body) => {
    if (path === "/forge/machines") return sim;
    checks.push(body);
    return body.values.mesh === "100"
      ? { ok: false, message: "Refused: 100 cells per side is over Practice Server's limit (5–40), set by its owner. Nothing ran. Only the owner can raise it." }
      : { ok: true, values: {}, missing: [], sentence: "A free Simulation Server will run the lid-driven cavity flow at Reynolds number 1,000 on a 20 × 20 grid to t = 0.5 s, with a 0.1 s time step." };
  };
  const said = await describeRun({ issueKey: "PLAT-7", machine: "Simulation Server" }, { jira, cloud });
  assert.deepEqual(said, { ok: true, message: "A free Simulation Server will run the lid-driven cavity flow at Reynolds number 1,000 on a 20 × 20 grid to t = 0.5 s, with a 0.1 s time step." });
  assert.deepEqual(checks[0], { classKey: "simulation-server", job: "cavity", values: { reynolds: "1000", deltaT: "0.1" } }, "the saved job, checked by the panel's own job check");

  // Past the owner's limits: refused, and assign-to-machine assigns nothing.
  saved.values.mesh = 100;
  const refused = await describeRun({ issueKey: "PLAT-7", machine: "Simulation Server" }, { jira, cloud });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /^Refused: 100 cells per side is over Practice Server's limit/);
  const { jira: assigning, calls } = fakeJira({ users: USERS });
  const withJob = async (method, path, body) => (method === "GET" && path.includes("properties=") ? jira(method, path) : assigning(method, path, body));
  const no = await assignToMachine({ issueKey: "PLAT-7", machine: "Simulation Server" }, { jira: withJob, cloud, accountId: "user-1" });
  assert.equal(no.ok, false);
  assert.match(no.message, /Only the owner can raise it\. PLAT-7 was not assigned\.$/);
  assert.equal(calls.some((call) => call.method === "PUT"), false);

  // A job saved for another machine type isn't used; a type with no machine is refused.
  assert.match((await describeRun({ issueKey: "PLAT-7", machine: "Computer" }, { jira, cloud })).message, /^No Computer is connected on this site yet\./);
});

test("the card a person confirms shows what the machine will do, and it must be what really runs", async () => {
  const saved = { classKey: "simulation-server", job: "cavity", values: {}, unitId: null };
  const sentence = "A free Simulation Server will run the lid-driven cavity flow at Reynolds number 100 on a 20 × 20 grid to t = 0.5 s, with a 0.005 s time step.";
  const sim = { ...MACHINES, classes: MACHINES.classes.map((c) => (c.key === "simulation-server" ? { ...c, jobs: [{ id: "cavity", label: "Lid-driven cavity flow" }] } : c)) };
  const cloud = async (path) => (path === "/forge/machines" ? sim : path === "/forge/job-check" ? { ok: true, missing: [], sentence } : undefined);
  const run = async (plan) => {
    const { jira: base, calls } = fakeJira({ users: USERS });
    const jira = async (method, path, body) =>
      method === "GET" && path.includes("properties=") ? { status: 200, body: { fields: {}, properties: { "legion-job": saved } } } : base(method, path, body);
    return { result: await assignToMachine({ issueKey: "PLAT-8", machine: "Simulation Server", plan }, { jira, cloud, accountId: "user-1" }), calls };
  };
  // Rovo rewords it (live, PLAT-33546); the values must not change.
  const shown = await run("A free Simulation Server will run the lid-driven cavity flow at Reynolds number 100 on a 20 × 20 grid until t = 0.5 s, using a 0.005 s time step.");
  assert.equal(shown.result.ok, true, shown.result.message);
  const other = await run("A free Simulation Server will run the lid-driven cavity flow at Reynolds number 2,000 on a 20 × 20 grid to t = 0.5 s, with a 0.005 s time step.");
  assert.equal(other.result.ok, false);
  assert.match(other.result.message, /^What the machine will do is: A free Simulation Server .* That isn't what you were shown, so PLAT-8 was not assigned\./);
  assert.equal(other.calls.some((call) => call.method === "PUT"), false);
});
