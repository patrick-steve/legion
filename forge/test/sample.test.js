import assert from "node:assert/strict";
import { test } from "node:test";
import { SAMPLE_JOB, SAMPLE_SUMMARY, sampleProjects, trySample } from "../src/sample.js";

const SIM = { accountId: "agent-sim", accountType: "app", displayName: "Simulation Server", active: true };

/** Fake Jira (as the person) and Legion Cloud; the practice machine is ready after `readyAfter` overview reads. */
function fakes({ practiceOn = false, readyAfter = 1, canCreate = true, rovo = true } = {}) {
  const calls = [];
  let reads = 0;
  let on = practiceOn;
  const jira = async (method, path, body) => {
    calls.push({ method, path, body });
    if (method === "GET" && path.startsWith("/rest/api/3/project/search"))
      return {
        status: 200,
        body: {
          values: [
            { key: "DEMO", name: "Demo", projectTypeKey: "software" },
            { key: "bad key", name: "x", projectTypeKey: "software" },
            { key: "IDEA", name: "Ideas", projectTypeKey: "product_discovery" },
            { key: "PLAT", name: "Platform", projectTypeKey: "business" },
          ],
        },
      };
    if (method === "GET" && path.startsWith("/rest/api/3/project/"))
      return { status: 200, body: { key: path.split("/").pop(), projectTypeKey: path.endsWith("/IDEA") ? "product_discovery" : "software" } };
    if (method === "GET" && path.includes("/createmeta/"))
      return canCreate ? { status: 200, body: { issueTypes: [{ id: "1", name: "Sub-task", subtask: true }, { id: "2", name: "Task", subtask: false }] } } : { status: 403 };
    if (method === "POST" && path === "/rest/api/3/issue") return { status: 201, body: { key: "DEMO-1" } };
    if (method === "GET" && path.startsWith("/rest/api/3/users/search")) return { status: 200, body: rovo ? [SIM] : [{ accountId: "legion", accountType: "app", displayName: "Legion", active: true }] };
    if (method === "GET" && path.startsWith("/rest/api/3/issue/DEMO-1?")) return { status: 200, body: { fields: { assignee: null } } };
    if (method === "PUT") return { status: 204 };
    return { status: 404 };
  };
  const cloud = async (path, body) => {
    calls.push({ path, body });
    if (path === "/forge/admin/overview") {
      reads++;
      const state = on && reads > readyAfter ? "ready" : "offline";
      return { practice: { enabled: on }, classes: [{ key: "simulation-server", units: on ? [{ unitId: "practice-01", state }] : [] }] };
    }
    if (path === "/forge/admin/practice") {
      on = body.enabled;
      return { enabled: on };
    }
    if (path === "/forge/job-check")
      return { ok: true, values: Object.fromEntries(Object.entries(body.values).map(([k, v]) => [k, Number(v)])), missing: [], sentence: "Practice Server will run the lid-driven cavity flow at Reynolds number 1,000" };
    return {};
  };
  return { jira, cloud, calls };
}

test("the sample's project list is the projects the person can create work items in, where Legion's panel shows", async () => {
  const f = fakes();
  assert.deepEqual(await sampleProjects(f), [
    { key: "DEMO", name: "Demo" },
    { key: "PLAT", name: "Platform" },
  ]);
  assert.match(f.calls[0].path, /typeKey=software,business/);
});

test("Try a sample refuses a project where the panel doesn't show, before making anything", async () => {
  const f = fakes();
  const result = await trySample("IDEA", { ...f, wait: 1 });
  assert.match(result.message, /Pick a software or business project/);
  assert.ok(!f.calls.some((c) => c.method === "POST" || c.path === "/forge/admin/practice"));
});

test("Try a sample adds the practice machine, waits for it, creates the work item and runs it there, as the person", async () => {
  const f = fakes();
  const result = await trySample("DEMO", { ...f, accountId: "pat", wait: 1 });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.issueKey, "DEMO-1");
  assert.ok(f.calls.some((c) => c.path === "/forge/admin/practice" && c.body.enabled === true), "practice machine added");
  const created = f.calls.find((c) => c.method === "POST" && c.path === "/rest/api/3/issue");
  assert.deepEqual(created.body.fields, { project: { key: "DEMO" }, summary: SAMPLE_SUMMARY, issuetype: { id: "2" } });
  const saved = f.calls.find((c) => c.method === "PUT" && c.path === "/rest/api/3/issue/DEMO-1/properties/legion-job");
  assert.equal(saved.body.unitId, "practice-01", "it runs on the practice machine, not a customer's");
  assert.deepEqual(saved.body.values, SAMPLE_JOB.values);
  const assign = f.calls.find((c) => c.method === "PUT" && c.path === "/rest/api/3/issue/DEMO-1/assignee");
  assert.deepEqual(assign.body, { accountId: "agent-sim" });
});

test("Try a sample on a site that already has the practice machine doesn't add it again", async () => {
  const f = fakes({ practiceOn: true, readyAfter: 0 });
  assert.equal((await trySample("DEMO", { ...f, wait: 1 })).ok, true);
  assert.ok(!f.calls.some((c) => c.path === "/forge/admin/practice"));
});

test("Try a sample says so plainly when it can't go on, and leaves nothing half-made", async () => {
  assert.match((await trySample("", { ...fakes(), wait: 1 })).message, /Pick a project/);
  const slow = fakes({ readyAfter: 99 });
  const late = await trySample("DEMO", { ...slow, wait: 1, tries: 3 });
  assert.match(late.message, /isn't ready yet/);
  assert.ok(!slow.calls.some((c) => c.method === "POST"), "no work item created while the machine isn't ready");
  assert.match((await trySample("DEMO", { ...fakes({ canCreate: false }), wait: 1 })).message, /can't create work items in DEMO/);
});

test("Try a sample on a site without Rovo says why, before making anything", async () => {
  const f = fakes({ rovo: false });
  const result = await trySample("DEMO", { ...f, wait: 1 });
  assert.equal(result.ok, false);
  assert.match(result.message, /no Simulation Server assignee on this site.*needs Rovo.*reinstall Legion/);
  assert.ok(!f.calls.some((c) => c.method === "POST" || c.path === "/forge/admin/practice"), "no work item, no practice machine");
});
