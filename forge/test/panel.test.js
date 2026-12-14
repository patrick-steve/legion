import assert from "node:assert/strict";
import { test } from "node:test";
import { assignMachine, clearJob, loadPanel, saveJob } from "../src/panel.js";

const COMPUTER = { accountId: "agent-computer", accountType: "app", displayName: "Computer", active: true };

/** A fake Jira (as the person) and a fake Legion Cloud that record every call. */
function fakes({ assignee = null, saved, canEdit = true, check } = {}) {
  const calls = [];
  const jira = async (method, path, body) => {
    calls.push({ method, path, body });
    if (method === "GET" && path.startsWith("/rest/api/3/users/search")) return { status: 200, body: [COMPUTER] };
    if (method === "GET" && path.startsWith("/rest/api/3/issue/PLAT-7?"))
      return { status: 200, body: { fields: { assignee }, ...(saved ? { properties: { "legion-job": saved } } : {}) } };
    if (method === "GET") return { status: 404 };
    if (!canEdit) return { status: 403 };
    if (method === "PUT" && path.endsWith("/assignee")) return { status: 204 };
    if (method === "PUT" && path.includes("/properties/legion-job")) return { status: 200 };
    if (method === "DELETE") return { status: 204 };
    return { status: 404 };
  };
  const cloud = async (path, body) => {
    calls.push({ path, body });
    if (path === "/forge/panel") return { classes: [{ key: "computer", name: "Computer", units: [], jobs: [] }], run: null };
    if (path === "/forge/job-check")
      return check ?? { ok: true, values: { seconds: 30 }, missing: [], sentence: "PC 1 will hash data (SHA-256) for 30 s on 4 threads." };
    return {};
  };
  return { jira, cloud, calls };
}

test("the panel reads the machines, the saved job and whether a machine is the assignee", async () => {
  const saved = { classKey: "computer", job: "benchmark", values: { seconds: 30 } };
  const panel = await loadPanel("PLAT-7", fakes({ assignee: COMPUTER, saved }));
  assert.deepEqual(panel.savedJob, saved);
  assert.deepEqual(panel.assignee, { name: "Computer", machineClass: "computer" });
  assert.equal(panel.classes[0].key, "computer");
  const person = await loadPanel("PLAT-7", fakes({ assignee: { accountType: "atlassian", displayName: "Pat" } }));
  assert.deepEqual(person.assignee, { name: "Pat", machineClass: null });
  assert.equal(person.savedJob, null);
  await assert.rejects(loadPanel("not a key", fakes()), /No work item/);
});

test("saving a job checks it with Legion first, then stores it on the work item as the person", async () => {
  const ok = fakes();
  const result = await saveJob("PLAT-7", { classKey: "computer", job: "benchmark", values: { seconds: "30", threads: "" } }, { ...ok, accountId: "pat" });
  assert.equal(result.ok, true);
  assert.equal(result.sentence, "PC 1 will hash data (SHA-256) for 30 s on 4 threads.");
  assert.deepEqual(ok.calls[0], { path: "/forge/job-check", body: { classKey: "computer", job: "benchmark", values: { seconds: "30", threads: "" }, unitId: null } });
  const put = ok.calls.find((call) => call.method === "PUT");
  assert.equal(put.path, "/rest/api/3/issue/PLAT-7/properties/legion-job");
  assert.deepEqual({ ...put.body, savedAt: "x" }, { classKey: "computer", job: "benchmark", values: { seconds: 30 }, unitId: null, savedBy: "pat", savedAt: "x" });

  const refusal = "Refused: Duration 600 s is over pc-01's limit (1–60 s), set by its owner. Nothing ran. Only the owner can raise it.";
  const refused = fakes({ check: { ok: false, message: refusal } });
  assert.deepEqual(await saveJob("PLAT-7", { classKey: "computer", job: "benchmark", values: { seconds: "600" } }, refused), { ok: false, message: refusal });
  assert.equal(refused.calls.some((call) => call.method === "PUT"), false, "a refused job is never saved");

  assert.deepEqual(await saveJob("PLAT-7", { classKey: "computer", job: "benchmark", values: {} }, fakes({ canEdit: false })), {
    ok: false,
    message: "You can't edit PLAT-7, so you can't set its job.",
  });
  assert.deepEqual(await saveJob("PLAT-7", { classKey: "toaster", job: "x" }, fakes()), { ok: false, message: "Pick a machine type." });
  const pinned = fakes();
  await saveJob("PLAT-7", { classKey: "computer", job: "benchmark", values: {}, unitId: "pc-01" }, pinned);
  assert.equal(pinned.calls[0].body.unitId, "pc-01");
});

test("the Assign button sets the machine as assignee, and runs it again when it already is", async () => {
  const first = fakes({ assignee: { accountId: "pat" } });
  assert.deepEqual(await assignMachine("PLAT-7", "computer", first), {
    ok: true,
    message: "Assigned to Computer. Progress shows here and in the work item's agent panel.",
  });
  assert.deepEqual(first.calls.filter((call) => call.method === "PUT").map((call) => call.body), [{ accountId: "agent-computer" }]);

  const again = fakes({ assignee: COMPUTER });
  assert.equal((await assignMachine("PLAT-7", "computer", again)).message, "Running it again on Computer. Progress shows here and in the work item's agent panel.");
  assert.deepEqual(again.calls.filter((call) => call.method === "PUT").map((call) => call.body), [{ accountId: null }, { accountId: "agent-computer" }]);

  assert.deepEqual(await assignMachine("PLAT-7", "computer", fakes({ canEdit: false })), { ok: false, message: "You don't have permission to assign PLAT-7." });
});

test("clearing a job removes it from the work item", async () => {
  const fake = fakes();
  assert.deepEqual(await clearJob("PLAT-7", fake), { ok: true });
  assert.equal(fake.calls[0].method, "DELETE");
});
