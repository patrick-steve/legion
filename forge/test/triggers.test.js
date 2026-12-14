import assert from "node:assert/strict";
import { test } from "node:test";
import { adfText, newAssigneeId, onAssigned, onCommented, onUpdated } from "../src/triggers.js";

const USERS = {
  "agent-rig": { accountId: "agent-rig", accountType: "app", displayName: "Test Rig" },
  "other-app": { accountId: "other-app", accountType: "app", displayName: "Some Bot" },
  automation: { accountId: "automation", accountType: "app", displayName: "Automation for Jira" },
  pat: { accountId: "pat", accountType: "atlassian", displayName: "Pat" },
};

function fakes(extra = {}) {
  const calls = [];
  const jira = async (method, path) => {
    const user = path.match(/\/user\?accountId=(.+)$/);
    if (user) return USERS[decodeURIComponent(user[1])] ? { status: 200, body: USERS[decodeURIComponent(user[1])] } : { status: 404 };
    if (extra[path]) return extra[path];
    return { status: 404 };
  };
  const cloud = async (path, body) => {
    calls.push({ path, body });
    return { result: "answered" };
  };
  return { jira, cloud, calls };
}

const assignedEvent = (to, actor) => ({
  issue: { key: "PLAT-1", fields: {} },
  atlassianId: actor,
  changelog: { items: [{ field: "assignee", fieldId: "assignee", from: null, to }] },
});

test("an assignment to a machine agent is forwarded with who made it", async () => {
  const { jira, cloud, calls } = fakes();
  const result = await onAssigned(assignedEvent("agent-rig", "automation"), { jira, cloud });
  assert.deepEqual(result, { forwarded: "test-rig" });
  assert.deepEqual(calls, [
    {
      path: "/forge/assigned",
      body: {
        issueKey: "PLAT-1",
        classKey: "test-rig",
        agentAccountId: "agent-rig",
        actorAccountId: "automation",
        actorType: "app",
        actorName: "Automation for Jira",
      },
    },
  ]);
});

test("assignments to people or other apps are ignored", async () => {
  const { jira, cloud, calls } = fakes();
  assert.deepEqual(await onAssigned(assignedEvent("pat", "pat"), { jira, cloud }), { skipped: "not a machine" });
  assert.deepEqual(await onAssigned(assignedEvent("other-app", "pat"), { jira, cloud }), { skipped: "not a machine" });
  assert.deepEqual(await onAssigned(assignedEvent(null, "pat"), { jira, cloud }), { skipped: "no assignee" });
  assert.equal(calls.length, 0);
});

test("the new assignee is read from the changelog, or the issue as a fallback", () => {
  assert.equal(newAssigneeId(assignedEvent("agent-rig")), "agent-rig");
  assert.equal(newAssigneeId({ issue: { fields: { assignee: { accountId: "x" } } } }), "x");
});

test("resolving a repair ticket runs that machine's self-check", async () => {
  const issue = (category, labels = ["legion-repair", "legion-unit-cfd-01"]) => ({
    "/rest/api/3/issue/PLAT-9?fields=labels,status,resolution": { status: 200, body: { fields: { labels, status: { statusCategory: { key: category } } } } },
  });
  const event = { issue: { key: "PLAT-9" }, changelog: { items: [{ field: "status" }] }, atlassianId: "user-2" };
  const done = fakes(issue("done"));
  assert.deepEqual(await onUpdated(event, done), { selfCheck: "cfd-01" });
  // Who resolved it goes along: if the self-check passes, the same fault goes to them next time.
  assert.deepEqual(done.calls, [{ path: "/forge/self-check", body: { unitId: "cfd-01", repairIssueKey: "PLAT-9", actorAccountId: "user-2" } }]);

  const open = fakes(issue("indeterminate"));
  assert.deepEqual(await onUpdated(event, open), { skipped: "not resolved" });
  const plain = fakes(issue("done", ["bug"]));
  assert.deepEqual(await onUpdated(event, plain), { skipped: "not a Legion ticket" });
  assert.deepEqual(await onUpdated({ issue: { key: "PLAT-9" }, changelog: { items: [{ field: "summary" }] } }, done), { skipped: "no status change" });
});

test("closing a help request tells Legion who closed it and how, by any route to Done", async () => {
  const issue = (category, status, resolution) => ({
    "/rest/api/3/issue/PLAT-12?fields=labels,status,resolution": {
      status: 200,
      body: { fields: { labels: ["legion-help", "legion-unit-laptop-01"], status: { name: status, statusCategory: { key: category } }, resolution } },
    },
  });
  const event = { issue: { key: "PLAT-12" }, atlassianId: "pat", changelog: { items: [{ field: "resolution" }] } };
  const done = fakes(issue("done", "Done", { name: "Done" }));
  assert.deepEqual(await onUpdated(event, done), { helpDone: "PLAT-12", result: "answered" });
  assert.deepEqual(done.calls, [
    { path: "/forge/help-done", body: { issueKey: "PLAT-12", actorAccountId: "pat", resolution: "Done", status: "Done" } },
  ]);
  // A team-managed board with no resolution field still counts: the status category decides.
  const noResolution = fakes(issue("done", "Closed", null));
  await onUpdated(event, noResolution);
  assert.equal(noResolution.calls[0]?.body.resolution, null);
  assert.equal(noResolution.calls[0]?.body.status, "Closed");
  const open = fakes(issue("indeterminate", "In Progress", null));
  assert.deepEqual(await onUpdated(event, open), { skipped: "not resolved" });
  assert.equal(open.calls.length, 0);
});

test("a person's comment is passed on as a possible answer; app comments are not", async () => {
  const comment = (author) => ({
    "/rest/api/3/issue/PLAT-2/comment/77": {
      status: 200,
      body: { author, body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: " B " }] }] } },
    },
  });
  const event = { issue: { key: "PLAT-2" }, comment: { id: "77" } };
  const person = fakes(comment(USERS.pat));
  assert.deepEqual(await onCommented(event, person), { result: "answered" });
  assert.deepEqual(person.calls, [{ path: "/forge/comment", body: { issueKey: "PLAT-2", authorAccountId: "pat", text: "B" } }]);
  const bot = fakes(comment(USERS.automation));
  assert.deepEqual(await onCommented(event, bot), { skipped: "not a person" });
  assert.equal(bot.calls.length, 0);
});

test("ADF comments become plain text", () => {
  const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Use " }, { type: "text", text: "B" }] }, { type: "paragraph", content: [{ type: "text", text: "thanks" }] }] };
  assert.equal(adfText(doc), "Use B\nthanks");
});
