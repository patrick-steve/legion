import assert from "node:assert/strict";
import { test } from "node:test";
import { answerQuestion, approveRun, assignMachine, clearJob, declineRun, loadPanel, saveJob } from "../src/panel.js";

const COMPUTER = { accountId: "agent-computer", accountType: "app", displayName: "Computer", active: true };

/** A fake Jira (as the person) and a fake Legion Cloud that record every call. */
function fakes({ assignee = null, saved, canEdit = true, check, answer = "answered" } = {}) {
  const calls = [];
  const appJira = async (method, path, body) => {
    calls.push({ app: true, method, path, body });
    return { status: 201 };
  };
  const jira = async (method, path, body) => {
    calls.push({ method, path, body });
    if (method === "GET" && path === "/rest/api/3/myself") return { status: 200, body: { displayName: "Sam" } };
    if (method === "GET" && path === "/rest/api/3/issue/PLAT-7/properties/legion-job")
      return saved ? { status: 200, body: { key: "legion-job", value: saved } } : { status: 404 };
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
    if (path === "/forge/answer") return { result: answer };
    return {};
  };
  return { jira, appJira, cloud, calls };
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

  const refusal = "Refused: Duration 600 s is over PC 1's limit (1–60 s), set by its owner. Nothing ran. Only the owner can raise it.";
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

const PROPOSED = {
  classKey: "computer",
  job: "benchmark",
  values: { seconds: 30 },
  unitId: "pc-01",
  savedBy: "pat",
  proposal: { agentName: "Claude Code via MCP", actingFor: "pat", actingForName: "Pat", sentence: "PC 1 will run it.", status: "pending", proposedAt: "2026-12-14T09:00:00.000Z" },
};

test("Approve marks the agent's proposal approved, names it to Legion, then assigns as the person who clicked", async () => {
  const fake = fakes({ saved: PROPOSED });
  const result = await approveRun("PLAT-7", { ...fake, accountId: "sam" });
  assert.equal(result.ok, true);
  assert.match(result.message, /^Approved\. Assigned to Computer/);
  assert.deepEqual(fake.calls.find((c) => c.path === "/forge/job-check").body, { classKey: "computer", job: "benchmark", values: { seconds: "30" }, unitId: "pc-01" }, "checked again against today's limits");
  const note = fake.calls.find((c) => c.path === "/forge/agent-assignment");
  assert.deepEqual(note.body, { issueKey: "PLAT-7", agentName: "Claude Code via MCP", approverAccountId: "sam", actingForAccountId: "pat", classKey: "computer", unit: "pc-01" });
  const mark = fake.calls.find((c) => c.method === "PUT" && c.path.includes("/properties/legion-job"));
  assert.equal(mark.body.proposal.status, "approved");
  assert.equal(mark.body.proposal.decidedBy, "sam");
  const assign = fake.calls.find((c) => c.method === "PUT" && c.path.endsWith("/assignee"));
  assert.ok(fake.calls.indexOf(note) < fake.calls.indexOf(mark) && fake.calls.indexOf(mark) < fake.calls.indexOf(assign), "named, marked approved, then assigned");

  const refusal = "Refused: Duration 30 s is over PC 1's limit (1–10 s), set by its owner. Nothing ran. Only the owner can raise it.";
  const tighter = fakes({ saved: PROPOSED, check: { ok: false, message: refusal } });
  assert.deepEqual(await approveRun("PLAT-7", { ...tighter, accountId: "sam" }), { ok: false, message: refusal });
  assert.equal(tighter.calls.some((c) => c.method === "PUT"), false, "a proposal past the owner's limits never runs");

  const none = await approveRun("PLAT-7", { ...fakes({ saved: { ...PROPOSED, proposal: { ...PROPOSED.proposal, status: "declined" } } }), accountId: "sam" });
  assert.deepEqual(none, { ok: false, message: "There's no run waiting for approval on this work item." });
});

test("an Approve that Jira refuses leaves the proposal waiting", async () => {
  const fake = fakes({ saved: PROPOSED });
  const jira = fake.jira;
  fake.jira = async (method, path, body) => (method === "PUT" && path.endsWith("/assignee") ? (fake.calls.push({ method, path, body }), { status: 403 }) : jira(method, path, body));
  const result = await approveRun("PLAT-7", { ...fake, accountId: "sam" });
  assert.equal(result.ok, false);
  const marks = fake.calls.filter((c) => c.method === "PUT" && c.path.includes("/properties/legion-job"));
  assert.deepEqual(marks.map((c) => c.body.proposal.status), ["approved", "pending"]);
});

test("Decline keeps the job, marks the proposal declined and says so on the work item", async () => {
  const fake = fakes({ saved: PROPOSED });
  assert.deepEqual(await declineRun("PLAT-7", { ...fake, accountId: "sam" }), { ok: true, message: "Declined. Nothing ran." });
  const mark = fake.calls.find((c) => c.method === "PUT");
  assert.equal(mark.body.proposal.status, "declined");
  assert.equal(fake.calls.some((c) => c.path?.endsWith("/assignee") && c.method === "PUT"), false);
  const comment = fake.calls.find((c) => c.app);
  assert.equal(comment.body.body.content[0].content[0].text, "Sam declined the run Claude Code via MCP (AI agent) proposed. Nothing ran.");
});

test("a person answers the machine here: their own answer, or the agent's suggestion approved", async () => {
  const own = fakes();
  assert.deepEqual(await answerQuestion("PLAT-7", { text: " B " }, { ...own, accountId: "sam" }), { ok: true, message: "Sent to the machine. It carries on now." });
  assert.deepEqual(own.calls.find((c) => c.path === "/forge/answer").body, { issueKey: "PLAT-7", actorAccountId: "sam", actorName: "Sam", text: "B" });

  const approve = fakes();
  await answerQuestion("PLAT-7", { approveSuggestion: true }, { ...approve, accountId: "sam" });
  assert.deepEqual(approve.calls.find((c) => c.path === "/forge/answer").body, { issueKey: "PLAT-7", actorAccountId: "sam", actorName: "Sam", approveSuggestion: true });

  assert.match((await answerQuestion("PLAT-7", { text: "" }, { ...fakes(), accountId: "sam" })).message, /Type an answer/);
  assert.match((await answerQuestion("PLAT-7", { text: "A" }, { ...fakes({ answer: "not-permitted" }), accountId: "sam" })).message, /listed operators/);
  assert.match((await answerQuestion("PLAT-7", { text: "A" }, { ...fakes({ answer: "not-waiting" }), accountId: "sam" })).message, /isn't waiting/);
});
