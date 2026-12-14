import assert from "node:assert/strict";
import { test } from "node:test";
import { DISPATCHER_NAME, assignToMachine, findAgentAccount, listMachines, machineClassFrom } from "../src/machines.js";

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
  const cloud = async (path, body) => cloudCalls.push({ path, body });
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
  const cloud = async () => {};
  assert.equal((await assignToMachine({ issueKey: "nope", machine: "Test Rig" }, { jira, cloud })).ok, false);
  assert.match((await assignToMachine({ issueKey: "PLAT-1", machine: "toaster" }, { jira, cloud })).message, /Pick one of/);
  const refused = fakeJira({ users: USERS, putStatus: 403 });
  assert.match((await assignToMachine({ issueKey: "PLAT-1", machine: "rig" }, { jira: refused.jira, cloud })).message, /refused/);
  const missing = fakeJira({ users: [] });
  assert.match((await assignToMachine({ issueKey: "PLAT-1", machine: "rig" }, { jira: missing.jira, cloud })).message, /not set up/);
});

test("the Dispatcher can ask for a specific unit; an unknown unit stops the assignment", async () => {
  const { jira, calls } = fakeJira({ users: USERS });
  const cloudCalls = [];
  const cloud = async (path, body) => cloudCalls.push({ path, body });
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
  const unknown = async () => {
    const error = new Error("422");
    error.status = 422;
    error.body = JSON.stringify({ error: 'There is no Simulation Server called "cfd-09". Units: CFD 1 (cfd-01).' });
    throw error;
  };
  const no = await assignToMachine({ issueKey: "SIM-4", machine: "Simulation Server", unit: "cfd-09" }, { jira: refused.jira, cloud: unknown, accountId: "user-1" });
  assert.equal(no.ok, false);
  assert.match(no.message, /no Simulation Server called "cfd-09".*Nothing was assigned/);
  assert.equal(refused.calls.some((call) => call.method === "PUT"), false);
});

test("an issue already on the machine is not reassigned", async () => {
  const { jira, calls } = fakeJira({ users: USERS, assignee: { accountId: "rig" } });
  const result = await assignToMachine({ issueKey: "PLAT-1", machine: "Test Rig" }, { jira, cloud: async () => {} });
  assert.match(result.message, /already assigned/);
  assert.equal(calls.some((call) => call.method === "PUT"), false);
});

test("the machine list reads well for Rovo", async () => {
  const text = await listMachines(async () => ({
    classes: [
      { key: "test-rig", name: "Test Rig", restricted: true, free: 0, units: [{ unitId: "rig-01", label: "Rig 1", state: "out-of-service", reason: "Motor stalled" }] },
      { key: "simulation-server", name: "Simulation Server", restricted: false, free: 0, units: [] },
    ],
  }));
  assert.match(text, /Test Rig: 0 free of 1 · operators only — Rig 1 \[rig-01\] \(out-of-service: Motor stalled\)/);
  assert.match(text, /Simulation Server: 0 free of 0 — none connected/);
});
