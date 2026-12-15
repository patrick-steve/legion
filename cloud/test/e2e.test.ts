// End to end: fake Jira + real Legion Cloud + real Legion Bridge (sim machines),
// driven by A2A JSON-RPC requests shaped like the ones Jira sends.

import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { JobEvent } from "../../protocol/protocol.ts";
import type { Adapter, RunRequest } from "../../bridge/src/adapter.ts";
import { type AdapterFactory, Bridge } from "../../bridge/src/bridge.ts";
import { pairWithCode } from "../../bridge/src/pair.ts";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JiraClient } from "../src/jira.ts";
import type { JobUpdate } from "../src/jobs.ts";
import { createLegion } from "../src/legion.ts";
import { Store } from "../src/store.ts";

const TENANT = "tenant-1";
const API = "https://api.example.test/ex/jira/tenant-1";

type JiraCall = { method: string; path: string; body?: unknown; token?: string };

function fakeJira() {
  const calls: JiraCall[] = [];
  /** Jobs saved by Legion's panel, by work item (the "legion-job" issue property). */
  const savedJobs: Record<string, unknown> = {};
  // Who each work item is assigned to; `reassigned` is a person taking a task over in Jira.
  const assignees: Record<string, string> = {};
  const reassigned: Record<string, string> = {};
  // Work item statuses as the transitions move them; `lockedWorkflow` refuses every change (403).
  const statuses: Record<string, { name: string; category: string }> = {};
  const lockedWorkflow = new Set<string>();
  const properties: Record<string, unknown> = {};
  let nextIssue = 100;
  const json = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/ex/jira/tenant-1", "") + url.search;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "");
    calls.push({ method, path, body, token });
    // Issue properties Legion writes (the "legion-run" data JQL searches).
    const property = /^\/rest\/api\/3\/issue\/([^/]+)\/properties\/([^/?]+)$/.exec(path);
    if (property) {
      const id = `${decodeURIComponent(property[1]!)}|${decodeURIComponent(property[2]!)}`;
      if (method === "PUT") {
        properties[id] = body;
        return new Response(null, { status: 200 });
      }
      return id in properties ? json({ key: property[2], value: properties[id] }) : json({ errorMessages: ["not found"] }, 404);
    }
    if (method === "GET" && path.endsWith("/transitions"))
      return json({ transitions: [{ id: "11", name: "Start", to: { name: "In Progress", statusCategory: { key: "indeterminate" } } }, { id: "31", name: "Finish", to: { name: "Done", statusCategory: { key: "done" } } }] });
    if (method === "POST" && path.endsWith("/transitions")) {
      const target = decodeURIComponent(path.split("/")[5] ?? "");
      if (lockedWorkflow.has(target)) return json({ errorMessages: ["You don't have permission to transition this issue."] }, 403);
      if (target === "PLAT-9") return json({ errors: { resolution: "Resolution is required." } }, 400);
      const id = (JSON.parse(String(init?.body ?? "{}")) as { transition?: { id?: string } }).transition?.id;
      statuses[target] = id === "31" ? { name: "Done", category: "done" } : { name: "In Progress", category: "indeterminate" };
      return new Response(null, { status: 204 });
    }
    if (method === "GET" && path.startsWith("/rest/api/3/issue/") && !path.includes("createmeta")) {
      const key = decodeURIComponent(path.split("/")[5]?.split("?")[0] ?? "");
      const summaries: Record<string, string> = {
        "PLAT-2": "Calibrate the sensor [ask]",
        "PLAT-62": "Calibrate the sensor [ask]",
        "PLAT-63": "Calibrate the sensor [ask]",
        "PLAT-3": "Stress test [fault]",
        "SIM-3": "Mesh study, run on cfd-02 please",
        "SIM-4": "Second mesh study",
        "SIM-5": "Mesh study on CFD server 2",
        "SIM-6": "Mesh study on Simulation Server 2",
        "SIM-7": "failed",
        "PLAT-30": "help",
        "PLAT-31": "help",
        "PLAT-32": "help",
        "PLAT-34": "help-seen",
        "AUTO-5": "help",
      };
      return json({
        key,
        fields: {
          summary: summaries[key] ?? `Run test for ${key}`,
          description: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Use the standard profile." }] }] },
          project: { key: "PLAT" },
          assignee: { accountId: reassigned[key] ?? assignees[key] ?? "agent-test-rig" },
          status: { name: statuses[key]?.name ?? "To Do", statusCategory: { key: statuses[key]?.category ?? "new" } },
        },
        ...(path.includes("properties=legion-job") && savedJobs[key] ? { properties: { "legion-job": savedJobs[key] } } : {}),
      });
    }
    if (method === "GET" && path.startsWith("/rest/api/3/user?")) {
      const names: Record<string, string> = { "user-1": "Pat", "user-2": "Priya" };
      const id = url.searchParams.get("accountId") ?? "";
      return names[id] ? json({ accountId: id, displayName: names[id] }) : json({ error: "no user" }, 404);
    }
    if (method === "POST" && path.endsWith("/comment")) return json({ id: String(calls.length) }, 201);
    if (method === "PUT" && path.endsWith("/assignee")) {
      const target = /\/issue\/([^/]+)\/assignee$/.exec(path)?.[1];
      const accountId = (JSON.parse(String(init?.body ?? "{}")) as { accountId?: string }).accountId;
      if (target && accountId) assignees[target] = accountId;
      return new Response(null, { status: 204 });
    }
    if (method === "POST" && path.endsWith("/attachments")) return json([{ id: String(calls.length) }]);
    if (method === "GET" && path.includes("/createmeta/"))
      return json({ issueTypes: [{ id: "1", name: "Sub-task", subtask: true }, { id: "2", name: "Task", subtask: false }] });
    if (method === "POST" && path === "/rest/api/3/issue") return json({ key: `PLAT-${nextIssue++}` }, 201);
    if (method === "POST" && path === "/rest/api/3/issueLink") return new Response(null, { status: 201 });
    if (method === "GET" && path.startsWith("/rest/api/3/mypermissions"))
      return json({ permissions: { ADMINISTER: { havePermission: true } } });
    return json({ error: "unexpected" }, 404);
  }) as typeof fetch;
  return { calls, fetchImpl, savedJobs, properties, reassigned, statuses, lockedWorkflow };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

type TestUnit = {
  unitId: string;
  classKey: string;
  label: string;
  adapter?: string;
  options?: Record<string, unknown>;
  connector?: string | Record<string, unknown>;
};

async function setup(
  t: TestContext,
  options: { units?: TestUnit[]; connect?: boolean; adapters?: Record<string, AdapterFactory>; practiceAdapters?: Record<string, AdapterFactory> } = {},
) {
  const jira = fakeJira();
  const legion = createLegion({
    practiceAdapters: options.practiceAdapters,
    appId: "test-app",
    jiraFetch: jira.fetchImpl,
    selfCheckTimeoutMs: 2000,
    watcherGraceMs: 20,
    // Stands in for FIT verification: the test names the user in a header.
    authMiddleware: (request, _response, next) => {
      const user = String(request.headers["x-test-user"] ?? "user-1");
      (request as unknown as { forgeRemoteContext: unknown }).forgeRemoteContext = {
        fit: { sub: user, principal: user, app: { apiBaseUrl: API }, context: { cloudId: `ari:cloud:jira::site/${TENANT}` } },
        forwardedTokens: { system: { token: String(request.headers["x-test-system-token"] ?? "system-token") }, user: { token: "user-token" } },
      };
      next();
    },
  });
  await new Promise<void>((resolve) => legion.http.listen(0, "127.0.0.1", resolve));
  const port = (legion.http.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  legion.practice.start(baseUrl);
  // Machines on this test Bridge count as approved; approval itself has its own tests.
  legion.store.addBridge("lb_test", TENANT, "Test bridge", { preapproved: true });

  const units = (options.units ?? [{ unitId: "rig-01", classKey: "test-rig", label: "Test rig 1" }]).map((unit) => ({
    adapter: "sim",
    options: { stepMs: 5 },
    ...unit,
  }));
  const bridge = new Bridge({ cloudUrl: baseUrl, token: "lb_test", units }, { adapters: options.adapters });
  if (options.connect !== false) {
    const connected = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("bridge did not connect")), 3000);
      (bridge as unknown as { onState: (state: string) => void }).onState = (state) => {
        if (state === "connected") {
          clearTimeout(timer);
          resolve();
        }
      };
    });
    bridge.start();
    await connected;
  }
  t.after(async () => {
    bridge.stop();
    await legion.close();
  });
  return { legion, bridge, jira, baseUrl };
}

type Streamed = { states: string[]; texts: string[]; taskId?: string; contextId?: string; artifacts: string[] };

async function send(
  fixture: Fixture,
  input: { classKey?: string; issueKey?: string; text?: string; taskId?: string; contextId?: string; user?: string },
): Promise<Streamed> {
  const parts: unknown[] = [];
  if (input.text) parts.push({ text: input.text });
  if (input.issueKey)
    parts.push({ data: { issue: { id: "10001", key: input.issueKey, fields: {} }, invocationType: "ISSUE_ASSIGNMENT", userAccountId: input.user ?? "user-1" } });
  const response = await fetch(`${fixture.baseUrl}/a2a/${input.classKey ?? "test-rig"}`, {
    method: "POST",
    headers: { "content-type": "application/json", "a2a-version": "1.0", "x-test-user": input.user ?? "user-1" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: "SendStreamingMessage",
      params: {
        message: {
          messageId: crypto.randomUUID(),
          role: "ROLE_USER",
          parts,
          ...(input.taskId ? { taskId: input.taskId } : {}),
          contextId: input.contextId ?? crypto.randomUUID(),
        },
      },
    }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.text();
  const out: Streamed = { states: [], texts: [], artifacts: [] };
  for (const line of body.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const message = JSON.parse(line.slice(5)) as { result?: Record<string, any>; error?: unknown };
    assert.equal(message.error, undefined, JSON.stringify(message.error));
    const result = message.result ?? {};
    const task = result.task;
    const update = result.statusUpdate;
    if (task) {
      out.taskId = task.id;
      out.contextId = task.contextId;
    }
    const status = task?.status ?? update?.status;
    if (status) {
      out.states.push(String(status.state).replace("TASK_STATE_", ""));
      for (const part of status.message?.parts ?? []) {
        const value = part.text ?? part.content?.value;
        if (typeof value === "string") out.texts.push(value);
      }
    }
    if (result.artifactUpdate) out.artifacts.push(result.artifactUpdate.artifact.name);
  }
  return out;
}

const comments = (fixture: Fixture, issueKey: string) =>
  fixture.jira.calls
    .filter((call) => call.method === "POST" && call.path === `/rest/api/3/issue/${issueKey}/comment`)
    .map((call) => JSON.stringify(call.body));

test("a ticket assigned to a machine class runs on a unit and gets a run record", async (t) => {
  const fixture = await setup(t);
  const result = await send(fixture, { issueKey: "PLAT-1" });
  assert.equal(result.states.at(-1), "COMPLETED", result.texts.join(" | "));
  assert.ok(result.texts.some((text) => text.includes("Test rig 1")));
  assert.deepEqual(result.artifacts, ["PLAT-1-result.csv"]);
  await fixture.legion.jobs.settled();
  const [record] = comments(fixture, "PLAT-1");
  assert.ok(record, "run record comment written");
  assert.match(record, /run record/);
  assert.match(record, /Assigned by/);
  assert.match(record, /"mention","attrs":\{"id":"user-1"\}/);
  assert.match(record, /Test rig 1 \(rig-01\)/);
  assert.match(record, /✅ Done/);
  assert.ok(
    fixture.jira.calls.some((call) => call.method === "POST" && call.path === "/rest/api/3/issue/PLAT-1/attachments"),
    "result file attached to the work item",
  );
  assert.equal(fixture.legion.store.unit(TENANT, "rig-01")?.state, "ready");

  // The same facts as searchable data on the work item (JQL: legionMachine = "rig-01" AND legionOutcome = "Done").
  await waitFor(() => "PLAT-1|legion-run" in fixture.jira.properties);
  const data = fixture.jira.properties["PLAT-1|legion-run"] as Record<string, unknown>;
  assert.equal(data.machine, "rig-01");
  assert.equal(data.machineName, "Test rig 1");
  assert.equal(data.machineType, "Test Rig");
  assert.equal(data.outcome, "Done");
  assert.equal(data.by, "user-1");
  assert.match(String(data.endedAt), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/, "Jira indexes this date format only");
  assert.deepEqual([data.machines, data.runs], [["rig-01"], 1]);

  // A second run on the same work item adds to its history.
  await send(fixture, { issueKey: "PLAT-1" });
  await fixture.legion.jobs.settled();
  await waitFor(() => (fixture.jira.properties["PLAT-1|legion-run"] as { runs: number }).runs === 2);
});

test("the machine asks a question in Jira and resumes with the reply; the agent session stays working until it ends", async (t) => {
  const fixture = await setup(t);
  const session = send(fixture, { issueKey: "PLAT-2" });
  await waitFor(() => fixture.legion.jobs.activeRunForIssue(TENANT, "PLAT-2")?.waiting === true);
  assert.deepEqual(await post(fixture, "/forge/answer", { issueKey: "PLAT-2", actorAccountId: "user-1", actorName: "Pat", text: "B" }), { result: "answered" });
  const first = await session;
  // Jira stops reading a task once it is input-required, so a question keeps it working (live, PLAT-33545).
  assert.ok(!first.states.includes("INPUT_REQUIRED"), first.states.join(" "));
  assert.equal(first.states.at(-1), "COMPLETED", first.texts.join(" | "));
  assert.ok(
    first.texts.some((text) => text.startsWith("Test rig 1 is asking: Which setting") && text.includes("Answer it in the Legion panel, in the right-hand column of this work item.")),
    first.texts.join(" | "),
  );
  assert.ok(first.texts.some((text) => text.includes("setting B")));
  await fixture.legion.jobs.settled();
  const [record] = comments(fixture, "PLAT-2");
  assert.match(record ?? "", /Answer: B/);
});

test("a machine fault raises a repair ticket, blocks the request, and takes the unit out of service until a self-check passes", async (t) => {
  const fixture = await setup(t);
  const result = await send(fixture, { issueKey: "PLAT-3" });
  assert.equal(result.states.at(-1), "FAILED");
  assert.ok(result.texts.some((text) => text.includes("Motor stalled") && text.includes("PLAT-100")), result.texts.join(" | "));
  await fixture.legion.jobs.settled();

  const created = fixture.jira.calls.find((call) => call.method === "POST" && call.path === "/rest/api/3/issue");
  assert.ok(created);
  const fields = (created.body as { fields: Record<string, any> }).fields;
  assert.match(fields.summary, /^Repair: Test rig 1 \(rig-01\) — Motor stalled/);
  assert.deepEqual(fields.issuetype, { id: "2" });
  const link = fixture.jira.calls.find((call) => call.path === "/rest/api/3/issueLink");
  assert.deepEqual(link?.body, { type: { name: "Blocks" }, outwardIssue: { key: "PLAT-3" }, inwardIssue: { key: "PLAT-100" } });
  assert.equal(fixture.legion.store.unit(TENANT, "rig-01")?.state, "out-of-service");
  assert.match(comments(fixture, "PLAT-3")[0] ?? "", /PLAT-100/);

  const blocked = await send(fixture, { issueKey: "PLAT-4" });
  assert.equal(blocked.states.at(-1), "FAILED");
  assert.ok(blocked.texts.some((text) => text.includes("out of service")), blocked.texts.join(" | "));

  const check = await fixture.legion.jobs.requestSelfCheck(TENANT, "rig-01");
  assert.equal(check.passed, true);
  assert.equal(fixture.legion.store.unit(TENANT, "rig-01")?.state, "ready");
  const after = await send(fixture, { issueKey: "PLAT-5" });
  assert.equal(after.states.at(-1), "COMPLETED");
});

test("a job that fails on its own terms leaves the machine in service, with no repair ticket", async (t) => {
  const tool = fileURLToPath(new URL("../../bridge/test/fixtures/tool.mjs", import.meta.url));
  const fixture = await setup(t, {
    units: [{ unitId: "cfd-01", classKey: "simulation-server", label: "CFD server 1", adapter: "shell", options: { command: [process.execPath, tool] } }],
  });
  const result = await send(fixture, { classKey: "simulation-server", issueKey: "SIM-7" });
  assert.equal(result.states.at(-1), "FAILED");
  assert.ok(result.texts.some((text) => text.includes("Settings refused") && text.includes("stays in service")), result.texts.join(" | "));
  await fixture.legion.jobs.settled();
  assert.equal(fixture.jira.calls.find((call) => call.method === "POST" && call.path === "/rest/api/3/issue"), undefined);
  assert.equal(fixture.legion.store.unit(TENANT, "cfd-01")?.state, "ready");
  const record = comments(fixture, "SIM-7")[0] ?? "";
  assert.match(record, /❌ Failed — Settings refused/);
  assert.match(record, /first line/);
  assert.doesNotMatch(record, /Repair ticket/);
});

test("only listed operators can run a machine class", async (t) => {
  const fixture = await setup(t);
  fixture.legion.store.setOperators(TENANT, "test-rig", ["operator-9"]);
  const denied = await send(fixture, { issueKey: "PLAT-6", user: "user-1" });
  assert.equal(denied.states.at(-1), "REJECTED");
  assert.ok(denied.texts.some((text) => text.includes("Only listed operators")));
  await fixture.legion.jobs.settled();
  // The refused work item goes back to the person who assigned it.
  const handBack = fixture.jira.calls.find((call) => call.method === "PUT" && call.path === "/rest/api/3/issue/PLAT-6/assignee");
  assert.deepEqual(handBack?.body, { accountId: "user-1" });
  const allowed = await send(fixture, { issueKey: "PLAT-7", user: "operator-9" });
  assert.equal(allowed.states.at(-1), "COMPLETED");
  await fixture.legion.jobs.settled();
  assert.match(comments(fixture, "PLAT-6")[0] ?? "", /Not run/);
});

test("when an AI agent assigned the machine, the record names the agent and the approving person", async (t) => {
  const fixture = await setup(t);
  const announce = await fetch(`${fixture.baseUrl}/forge/agent-assignment`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-user": "user-1" },
    body: JSON.stringify({ issueKey: "PLAT-8", agentName: "Ops Planner" }),
  });
  assert.equal(announce.status, 204);
  const result = await send(fixture, { issueKey: "PLAT-8", user: "user-1" });
  assert.equal(result.states.at(-1), "COMPLETED");
  await fixture.legion.jobs.settled();
  const [record] = comments(fixture, "PLAT-8");
  assert.match(record ?? "", /Ops Planner \(AI agent\) · approved by /);
  assert.match(record ?? "", /"id":"user-1"/);
  // The note is used once: a later human assignment is not attributed to the agent.
  const again = await send(fixture, { issueKey: "PLAT-8", user: "user-1" });
  assert.equal(again.states.at(-1), "COMPLETED");
  await fixture.legion.jobs.settled();
  assert.doesNotMatch(comments(fixture, "PLAT-8")[1] ?? "", /AI agent/);
});

test("a coding agent over MCP acts for the person: the record never claims a per-run approval", async (t) => {
  const fixture = await setup(t);
  const announce = await fetch(`${fixture.baseUrl}/forge/agent-assignment`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-user": "user-1" },
    body: JSON.stringify({ issueKey: "PLAT-9", agentName: "Claude Code via MCP" }),
  });
  assert.equal(announce.status, 204);
  const result = await send(fixture, { issueKey: "PLAT-9", user: "user-1" });
  assert.equal(result.states.at(-1), "COMPLETED");
  await fixture.legion.jobs.settled();
  const [record] = comments(fixture, "PLAT-9");
  assert.match(record ?? "", /Claude Code via MCP \(AI agent\), acting for /);
  assert.doesNotMatch(record ?? "", /approved by/);
  assert.match(record ?? "", /"id":"user-1"/);
});

const jwt = (expiresInMs: number) =>
  `x.${Buffer.from(JSON.stringify({ exp: Math.floor((Date.now() + expiresInMs) / 1000) })).toString("base64url")}.y`;

test("a long run writes its record with the newest app token, not the one it started with", async (t) => {
  const fixture = await setup(t);
  const soonExpired = jwt(60_000);
  const fresh = jwt(4 * 60 * 60_000);
  // The run starts with a token that is about to expire and waits for an answer...
  const response = await fetch(`${fixture.baseUrl}/a2a/test-rig`, {
    method: "POST",
    headers: { "content-type": "application/json", "a2a-version": "1.0", "x-test-user": "user-1", "x-test-system-token": soonExpired },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "1",
      method: "SendStreamingMessage",
      params: {
        message: {
          messageId: crypto.randomUUID(),
          role: "ROLE_USER",
          parts: [{ data: { issue: { id: "10001", key: "PLAT-2", fields: {} }, invocationType: "ISSUE_ASSIGNMENT", userAccountId: "user-1" } }],
          contextId: crypto.randomUUID(),
        },
      },
    }),
  });
  const stream = response.text(); // stays open while the machine waits: the task is still working
  await waitFor(() => fixture.legion.jobs.activeRunForIssue(TENANT, "PLAT-2")?.waiting === true);
  const active = fixture.legion.jobs.activeRunForIssue(TENANT, "PLAT-2")!;
  // ...hours pass; the hourly trigger brings a fresh token...
  const refresh = await fetch(`${fixture.baseUrl}/forge/refresh`, { method: "POST", headers: { "x-test-system-token": fresh } });
  assert.equal(refresh.status, 200);
  assert.ok((fixture.legion.appTokens.minutesLeft(TENANT) ?? 0) > 200);
  // ...and the run finishes without any further call from Jira.
  assert.ok(fixture.legion.jobs.answer(active.runId, "B"));
  await waitFor(() => comments(fixture, "PLAT-2").some((body) => body.includes("Answer: B")));
  await fixture.legion.jobs.settled();
  const record = fixture.jira.calls.find((call) => call.method === "POST" && call.path === "/rest/api/3/issue/PLAT-2/comment");
  assert.equal(record?.token, fresh);
  const attachment = fixture.jira.calls.find((call) => call.method === "POST" && call.path === "/rest/api/3/issue/PLAT-2/attachments");
  assert.equal(attachment?.token, fresh, "result files are attached with the newest token too");
  assert.match(await stream, /TASK_STATE_COMPLETED/);
});

test("when every unit is busy the request waits in the queue, then runs", async (t) => {
  const fixture = await setup(t);
  const [first, second] = await Promise.all([send(fixture, { issueKey: "PLAT-10" }), send(fixture, { issueKey: "PLAT-11" })]);
  assert.equal(first.states.at(-1), "COMPLETED");
  assert.equal(second.states.at(-1), "COMPLETED");
  const queued = [first, second].find((result) => result.texts.some((text) => text.includes("in the queue")));
  assert.ok(queued, "one request was queued");
});

test("a pool spreads work across units of the same class", async (t) => {
  const fixture = await setup(t, {
    units: [
      { unitId: "cfd-01", classKey: "simulation-server", label: "CFD server 1" },
      { unitId: "cfd-02", classKey: "simulation-server", label: "CFD server 2" },
    ],
  });
  const results = await Promise.all([
    send(fixture, { classKey: "simulation-server", issueKey: "SIM-1" }),
    send(fixture, { classKey: "simulation-server", issueKey: "SIM-2" }),
  ]);
  const used = results.map((result) => result.texts.find((text) => text.startsWith("Running on")) ?? "").sort();
  assert.deepEqual(used, ["Running on CFD server 1 (cfd-01).", "Running on CFD server 2 (cfd-02)."]);
});

const twoServers = {
  units: [
    { unitId: "cfd-01", classKey: "simulation-server", label: "CFD server 1" },
    { unitId: "cfd-02", classKey: "simulation-server", label: "CFD server 2" },
  ],
};

test("a work item that names a unit runs on that unit, and waits for it when it is busy", async (t) => {
  const fixture = await setup(t, twoServers);
  // By id, by label, and by machine type + number: all must use cfd-02, one after another.
  const results = await Promise.all([
    send(fixture, { classKey: "simulation-server", issueKey: "SIM-3" }),
    send(fixture, { classKey: "simulation-server", issueKey: "SIM-5" }),
    send(fixture, { classKey: "simulation-server", issueKey: "SIM-6" }),
  ]);
  for (const result of results) {
    assert.equal(result.states.at(-1), "COMPLETED");
    assert.ok(result.texts.includes("Running on CFD server 2 (cfd-02)."), result.texts.join(" | "));
  }
  assert.ok(results.some((result) => result.texts.some((text) => text.includes("CFD server 2 is busy"))), "one waited for cfd-02");
  await fixture.legion.jobs.settled();
  assert.match(comments(fixture, "SIM-3")[0] ?? "", /Asked for CFD server 2 \(cfd-02\)/);
});

test("a job waiting for one unit does not hold up jobs any unit can take", async (t) => {
  const fixture = await setup(t, twoServers);
  const first = send(fixture, { classKey: "simulation-server", issueKey: "SIM-3" }); // takes cfd-02
  await waitFor(() => fixture.legion.store.units(TENANT, "simulation-server").some((unit) => unit.state === "busy"));
  const [, , pooled] = await Promise.all([
    first,
    send(fixture, { classKey: "simulation-server", issueKey: "SIM-5" }), // waits for cfd-02
    send(fixture, { classKey: "simulation-server", issueKey: "SIM-4" }), // any unit: cfd-01 is free
  ]);
  assert.ok(pooled.texts.includes("Running on CFD server 1 (cfd-01)."), pooled.texts.join(" | "));
  assert.ok(!pooled.texts.some((text) => text.includes("queue")), "the pooled job was not queued");
});

test("asking for a unit that is out of service says so instead of using another", async (t) => {
  const fixture = await setup(t, twoServers);
  fixture.legion.store.setUnitState(TENANT, "cfd-02", "out-of-service", "Disk full");
  const result = await send(fixture, { classKey: "simulation-server", issueKey: "SIM-3" });
  assert.equal(result.states.at(-1), "FAILED");
  assert.ok(result.texts.some((text) => /CFD server 2 was asked for, but it is out of service \(Disk full\)/.test(text)), result.texts.join(" | "));
});

test("the Dispatcher can ask for a specific unit, and an unknown unit is refused before assigning", async (t) => {
  const fixture = await setup(t, twoServers);
  const announce = (unit: string) =>
    fetch(`${fixture.baseUrl}/forge/agent-assignment`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "user-1" },
      body: JSON.stringify({ issueKey: "SIM-4", agentName: "Legion Dispatcher", classKey: "simulation-server", unit }),
    });
  const unknown = await announce("cfd-09");
  assert.equal(unknown.status, 422);
  assert.match(((await unknown.json()) as { error: string }).error, /no Simulation Server called "cfd-09".*CFD server 1 \(cfd-01\)/);
  assert.equal((await announce("simulation server 2")).status, 204);
  const result = await send(fixture, { classKey: "simulation-server", issueKey: "SIM-4", user: "user-1" });
  assert.ok(result.texts.includes("Running on CFD server 2 (cfd-02)."), result.texts.join(" | "));
});

test("with no machine connected the requester is told plainly", async (t) => {
  const fixture = await setup(t, { connect: false });
  const result = await send(fixture, { issueKey: "PLAT-12" });
  assert.equal(result.states.at(-1), "FAILED");
  assert.ok(result.texts.some((text) => text.includes("No Test Rig is connected")), result.texts.join(" | "));
});

test("a bridge with an unknown pairing token is rejected", async (t) => {
  const fixture = await setup(t, { connect: false });
  const rogue = new Bridge({ cloudUrl: fixture.baseUrl, token: "lb_wrong", units: [{ unitId: "x", classKey: "test-rig", label: "X", adapter: "sim" }] });
  const state = await new Promise<string>((resolve) => {
    (rogue as unknown as { onState: (state: string, detail?: string) => void }).onState = (value, detail) => resolve(`${value}:${detail}`);
    rogue.start();
  });
  rogue.stop();
  assert.equal(state, "rejected:unknown pairing token");
  assert.equal(fixture.legion.store.unit(TENANT, "x"), undefined);
});

const pairingCode = async (fixture: Fixture, label = "Lab PC") =>
  (await (
    await fetch(`${fixture.baseUrl}/forge/admin/pairing-code`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label }),
    })
  ).json()) as { code: string; expiresAt: string; minutes: number };

test("a Bridge connects using only a 6-character pairing code from Jira", async (t) => {
  const fixture = await setup(t, { connect: false });
  const { code, minutes } = await pairingCode(fixture);
  assert.match(code, /^[2-9A-HJKMNP-Z]{3}-[2-9A-HJKMNP-Z]{3}$/, "no look-alike characters");
  assert.equal(minutes, 10);

  // People type codes loosely: lower case, no dash.
  const paired = await pairWithCode(fixture.baseUrl, code.toLowerCase().replace("-", ""));
  assert.equal(paired.name, "Lab PC");
  assert.match(paired.credential, /^lb_/);
  assert.equal(fixture.legion.store.bridgeTenant(paired.credential), TENANT);

  const bridge = new Bridge({
    cloudUrl: fixture.baseUrl,
    token: paired.credential,
    units: [{ unitId: "lab-01", classKey: "test-rig", label: "Lab rig", adapter: "sim", options: { stepMs: 5 } }],
  });
  const state = await new Promise<string>((resolve) => {
    (bridge as unknown as { onState: (value: string) => void }).onState = resolve;
    bridge.start();
  });
  t.after(() => bridge.stop());
  assert.equal(state, "connected");
  assert.equal(fixture.legion.store.unit(TENANT, "lab-01")?.label, "Lab rig");
});

test("a pairing code works once, expires after 10 minutes, and guessing is throttled", async (t) => {
  const fixture = await setup(t, { connect: false });
  const { code } = await pairingCode(fixture);
  await pairWithCode(fixture.baseUrl, code, "Bench PC");
  await assert.rejects(pairWithCode(fixture.baseUrl, code), /already used/);

  fixture.legion.store.addPairingCode({ code: "OLD234", tenantId: TENANT, label: "x", createdBy: null, expiresAt: new Date(Date.now() - 1000) });
  await assert.rejects(pairWithCode(fixture.baseUrl, "OLD-234"), /expired \(codes last 10 minutes\)/);
  await assert.rejects(pairWithCode(fixture.baseUrl, "ZZZ-ZZZ"), /isn't a valid pairing code/);

  // 10 wrong tries a minute per caller; then even a right code waits.
  for (let attempt = 0; attempt < 8; attempt++) await assert.rejects(pairWithCode(fixture.baseUrl, "ZZZ-ZZZ"));
  const fresh = await pairingCode(fixture);
  await assert.rejects(pairWithCode(fixture.baseUrl, fresh.code), /Too many attempts/);
});

test("the stored Bridge credential is a hash, never the credential itself", () => {
  const store = new Store();
  store.addBridge("lb_secret", TENANT, "PC");
  const rows = (store as unknown as { db: { prepare(sql: string): { all(): Array<{ token: string }> } } }).db
    .prepare("SELECT token FROM bridges")
    .all();
  assert.equal(rows.length, 1);
  assert.match(rows[0]!.token, /^sha256:[0-9a-f]{64}$/);
  assert.equal(store.bridgeTenant("lb_secret"), TENANT);
  assert.equal(store.bridgeTenant(rows[0]!.token), undefined, "the stored hash is not itself a credential");
  store.close();
});

test("admins see machines from the admin endpoints", async (t) => {
  const fixture = await setup(t);
  const overview = (await (
    await fetch(`${fixture.baseUrl}/forge/admin/overview`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
  ).json()) as { classes: { key: string; units: { unitId: string; state: string }[] }[] };
  const rig = overview.classes.find((entry) => entry.key === "test-rig");
  assert.deepEqual(rig?.units.map((unit) => [unit.unitId, unit.state]), [["rig-01", "ready"]]);
});

// --- "Agents propose. People approve." (user decision, 14 Dec 2026) ---------------

test("an agent's proposed run, approved by a person: the record names who proposed it and who approved it", async (t) => {
  const fixture = await setup(t);
  // Legion's panel announces the proposal as the person clicking Approve (user-2).
  const announce = await fetch(`${fixture.baseUrl}/forge/agent-assignment`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-user": "user-2" },
    body: JSON.stringify({ issueKey: "PLAT-60", agentName: "Claude Code via MCP", actingForAccountId: "user-1" }),
  });
  assert.equal(announce.status, 204);
  const result = await send(fixture, { issueKey: "PLAT-60", user: "user-2" });
  assert.equal(result.states.at(-1), "COMPLETED");
  await fixture.legion.jobs.settled();
  const [record] = comments(fixture, "PLAT-60");
  assert.match(
    record ?? "",
    /"Proposed by: ".*"Claude Code via MCP \(AI agent\), acting for "\},\{"type":"mention","attrs":\{"id":"user-1"\}\},\{"type":"text","text":" · approved by "\},\{"type":"mention","attrs":\{"id":"user-2"\}\}/,
  );
  assert.equal(fixture.legion.store.runsForIssueSince(TENANT, "PLAT-60", "1970")[0]?.actingFor, "user-1");
  // The run card says the same, with both people.
  const panel = await post(fixture, "/forge/panel", { issueKey: "PLAT-60" });
  assert.deepEqual(panel.run.by, { kind: "proposed", accountId: "user-2", actingFor: "user-1", agentName: "Claude Code via MCP", name: null });
});

test("a run an agent proposed never starts until a person approves it, by any route", async (t) => {
  const fixture = await laptop(t);
  fixture.jira.savedJobs["PLAT-61"] = {
    classKey: "computer",
    job: "benchmark",
    values: { seconds: 1, threads: 1 },
    unitId: null,
    proposal: { agentName: "Claude Code via MCP", status: "pending" },
  };
  const early = await send(fixture, { classKey: "computer", issueKey: "PLAT-61" });
  assert.equal(early.states.at(-1), "REJECTED");
  assert.ok(
    early.texts.includes(
      "Refused: Claude Code via MCP (AI agent) proposed this run and it is waiting for a person's approval. Approve or decline it in Legion's panel on this work item. Nothing ran.",
    ),
    early.texts.join(" | "),
  );
  (fixture.jira.savedJobs["PLAT-61"] as any).proposal.status = "approved";
  const approved = await send(fixture, { classKey: "computer", issueKey: "PLAT-61" });
  assert.equal(approved.states.at(-1), "COMPLETED", approved.texts.join(" | "));
});

test("a work item assigned to a machine type with no machine on the site says how to connect one", async (t) => {
  const fixture = await setup(t); // a Test Rig only
  const result = await send(fixture, { classKey: "computer", issueKey: "PLAT-64" });
  assert.equal(result.states.at(-1), "FAILED");
  assert.equal(
    result.texts.at(-1),
    "No Computer is connected on this site yet. To connect one, a Jira admin opens ⚙ Settings → Marketplace apps → Legion machines and follows Connect a machine. To try Legion first, they can add the practice machine there with one click: a Simulation Server that Legion hosts. Nothing ran.",
  );
});

test("an agent suggests an answer to the machine's question; the machine gets it only when a person approves", async (t) => {
  const fixture = await setup(t);
  assert.deepEqual(
    await post(fixture, "/forge/suggest-answer", { issueKey: "PLAT-62", agentName: "Claude Code via MCP", answer: "B" }),
    { ok: false, reason: "not-waiting" },
    "nothing to answer yet",
  );
  const session = send(fixture, { issueKey: "PLAT-62" });
  await waitFor(() => fixture.legion.jobs.activeRunForIssue(TENANT, "PLAT-62")?.waiting === true);

  const suggested = await post(fixture, "/forge/suggest-answer", {
    issueKey: "PLAT-62",
    agentName: "Claude Code via MCP",
    answer: "B",
    reason: "B is the thorough setting, and the last fast run drifted.",
    actingForAccountId: "user-1",
    actingForName: "Pat",
  });
  assert.equal(suggested.ok, true);
  assert.match(suggested.question, /Which setting/);
  const panel = await post(fixture, "/forge/panel", { issueKey: "PLAT-62" });
  assert.equal(panel.run.suggestion.answer, "B");
  assert.equal(panel.run.suggestion.agentName, "Claude Code via MCP");
  assert.equal(fixture.legion.jobs.activeRunForIssue(TENANT, "PLAT-62")?.waiting, true, "a suggestion alone answers nothing");

  assert.deepEqual(await post(fixture, "/forge/answer", { issueKey: "PLAT-62", actorAccountId: "user-2", actorName: "Sam", approveSuggestion: true }), {
    result: "answered",
  });
  await waitFor(() => fixture.legion.store.runsForIssueSince(TENANT, "PLAT-62", "1970")[0]?.outcome === "completed");
  assert.equal((await session).states.at(-1), "COMPLETED", "the agent session ends with the run");
  await fixture.legion.jobs.settled();
  const [record] = comments(fixture, "PLAT-62");
  assert.match(record ?? "", /Suggested by Claude Code via MCP \(AI agent\), acting for Pat: B\. Reason: B is the thorough setting/);
  assert.match(record ?? "", /Answer: B \(suggested by Claude Code via MCP \(AI agent\), approved by Sam\)/);
});

test("a person answers in Legion's panel on any run, in their own words", async (t) => {
  const fixture = await setup(t);
  const session = send(fixture, { issueKey: "PLAT-63" });
  await waitFor(() => fixture.legion.jobs.activeRunForIssue(TENANT, "PLAT-63")?.waiting === true);
  assert.deepEqual(await post(fixture, "/forge/answer", { issueKey: "PLAT-63", actorAccountId: "user-2", approveSuggestion: true }), {
    result: "no-suggestion",
  });
  assert.deepEqual(await post(fixture, "/forge/answer", { issueKey: "PLAT-63", actorAccountId: "user-2", actorName: "Sam", text: "A" }), { result: "answered" });
  await waitFor(() => fixture.legion.store.runsForIssueSince(TENANT, "PLAT-63", "1970")[0]?.outcome === "completed");
  assert.equal((await session).states.at(-1), "COMPLETED", "the agent session ends with the run");
  await fixture.legion.jobs.settled();
  assert.match(comments(fixture, "PLAT-63")[0] ?? "", /Answer: A \(from Sam\)/);
  assert.deepEqual(await post(fixture, "/forge/answer", { issueKey: "PLAT-63", actorAccountId: "user-2", text: "A" }), { result: "not-waiting" });
});

const assigned = (fixture: Fixture, body: Record<string, unknown>) =>
  fetch(`${fixture.baseUrl}/forge/assigned`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ classKey: "test-rig", agentAccountId: "agent-test-rig", ...body }),
  });
const AUTOMATION = { actorAccountId: "automation-bot", actorType: "app", actorName: "Automation for Jira" };

test("an automation rule assigns the machine: Legion starts the run Jira did not start", async (t) => {
  const fixture = await setup(t);
  const response = await assigned(fixture, { issueKey: "AUTO-1", ...AUTOMATION });
  assert.equal(response.status, 202);
  await fixture.legion.watcher.settled();
  await waitFor(() => fixture.legion.store.runsForIssueSince(TENANT, "AUTO-1", "1970")[0]?.outcome === "completed");
  await fixture.legion.jobs.settled();
  const [record] = comments(fixture, "AUTO-1");
  assert.match(record ?? "", /Automation for Jira \(automation rule\)/);
  assert.match(record ?? "", /assignment picked up by Legion/);
  assert.ok(fixture.jira.calls.some((call) => call.method === "POST" && call.path === "/rest/api/3/issue/AUTO-1/attachments"));
});

test("when Jira already started the run, the assignment notice does not start a second one", async (t) => {
  const fixture = await setup(t);
  await assigned(fixture, { issueKey: "PLAT-20", actorAccountId: "user-1", actorType: "atlassian", actorName: "Pat" });
  const result = await send(fixture, { issueKey: "PLAT-20" });
  assert.equal(result.states.at(-1), "COMPLETED");
  await fixture.legion.watcher.settled();
  await fixture.legion.jobs.settled();
  assert.equal(fixture.legion.store.runsForIssueSince(TENANT, "PLAT-20", "1970").length, 1);
});

test("on runs Legion started, the machine asks in a comment and a comment answers it", async (t) => {
  const fixture = await setup(t);
  await assigned(fixture, { issueKey: "PLAT-2", ...AUTOMATION });
  await fixture.legion.watcher.settled();
  await waitFor(() => fixture.legion.jobs.activeRunForIssue(TENANT, "PLAT-2")?.waiting === true);
  await waitFor(() => comments(fixture, "PLAT-2").some((body) => body.includes("needs input")));
  const question = comments(fixture, "PLAT-2").find((body) => body.includes("needs input")) ?? "";
  assert.match(question, /use: A \(fast\) or B \(thorough\)/, "markdown is stripped from comment questions");
  const reply = await fetch(`${fixture.baseUrl}/forge/comment`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ issueKey: "PLAT-2", authorAccountId: "user-1", text: "B" }),
  });
  assert.deepEqual(await reply.json(), { result: "answered" });
  await waitFor(() => fixture.legion.store.runsForIssueSince(TENANT, "PLAT-2", "1970")[0]?.outcome === "completed");
  await fixture.legion.jobs.settled();
  assert.ok(comments(fixture, "PLAT-2").some((body) => body.includes("setting B")));
});

test("a refused automation assignment is unassigned, not left on the machine", async (t) => {
  const fixture = await setup(t);
  fixture.legion.store.setOperators(TENANT, "test-rig", ["operator-9"]);
  await assigned(fixture, { issueKey: "PLAT-21", ...AUTOMATION });
  await fixture.legion.watcher.settled();
  await fixture.legion.jobs.settled();
  const handBack = fixture.jira.calls.find((call) => call.method === "PUT" && call.path === "/rest/api/3/issue/PLAT-21/assignee");
  assert.deepEqual(handBack?.body, { accountId: null });
  assert.match(comments(fixture, "PLAT-21")[0] ?? "", /Not run/);
});

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > until) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// --- Phase 0.1: connectors, and limits the machine enforces itself -------------

/** The OpenFOAM cavity's limits, as its connector declares them. */
const CAVITY_CONNECTOR = {
  id: "openfoam-cavity",
  label: "OpenFOAM lid-driven cavity",
  kind: "recording",
  jobs: [
    {
      id: "cavity",
      label: "Lid-driven cavity simulation",
      values: {
        mesh: { type: "integer", label: "Mesh", unit: "cells per side", min: 5, max: 200, default: 20 },
        deltaT: { type: "number", label: "Time step", unit: "s", min: 1e-5, max: 0.1, default: 0.005 },
        reynolds: { type: "number", label: "Reynolds number", min: 1, max: 2000, required: true },
      },
    },
  ],
};

/** A machine that records every run it is asked to do. */
function recordingMachine() {
  const runs: RunRequest[] = [];
  const factory: AdapterFactory = (): Adapter => ({
    async run(request) {
      runs.push(request);
      return { kind: "done", summary: `ran mesh ${request.values.mesh} at Re ${request.values.reynolds}` };
    },
    async selfCheck() {
      return { passed: true, detail: "ok" };
    },
  });
  return { runs, factory };
}

async function cavitySetup(t: TestContext) {
  const machine = recordingMachine();
  const fixture = await setup(t, {
    units: [{ unitId: "cfd-01", classKey: "simulation-server", label: "CFD server 1", connector: CAVITY_CONNECTOR }],
    adapters: { recording: machine.factory },
  });
  return { ...fixture, machine };
}

test("the Bridge refuses values beyond the machine's own limits even when Legion Cloud sends them", async (t) => {
  const fixture = await cavitySetup(t);
  // The hello carried the limits, so Jira can show (and later narrow) them.
  assert.equal(fixture.legion.store.unit(TENANT, "cfd-01")?.jobs[0]?.values.mesh?.max, 200);

  // A tampered or buggy Cloud: skip the Cloud's own check and send jobs straight to the Bridge.
  const events = new Map<string, JobEvent[]>();
  const original = fixture.legion.jobs.onJobEvent.bind(fixture.legion.jobs);
  fixture.legion.jobs.onJobEvent = (tenantId, jobId, event) => {
    events.set(jobId, [...(events.get(jobId) ?? []), event]);
    original(tenantId, jobId, event);
  };
  const tamper = async (jobId: string, job: string, values: Record<string, string | number | boolean>) => {
    assert.ok(
      fixture.legion.hub.send(TENANT, "cfd-01", {
        type: "job-start",
        jobId,
        unitId: "cfd-01",
        request: { issueKey: "SIM-9", summary: "Mesh study", description: "", job, values },
      }),
    );
    await waitFor(() => !!events.get(jobId)?.length);
    return events.get(jobId)![0]!;
  };

  const tooBig = await tamper("tampered-1", "cavity", { mesh: 1000, reynolds: 100 });
  assert.equal(tooBig.kind, "failed");
  assert.equal(tooBig.kind === "failed" && tooBig.reason, "Refused: 1,000 cells per side is over CFD server 1's limit (5–200), set by its owner. Nothing ran. Only the owner can raise it.");
  assert.match(tooBig.kind === "failed" ? (tooBig.detail ?? "") : "", /connector "openfoam-cavity" on the computer next to CFD server 1.*only narrow them, never raise them/);

  const smuggled = await tamper("tampered-2", "cavity", { reynolds: 100, solver: "rm -rf /" });
  assert.equal(smuggled.kind === "failed" && smuggled.reason, `Refused: CFD server 1 doesn't take a "solver" setting. Nothing ran.`);

  const wrongType = await tamper("tampered-3", "cavity", { mesh: "80; reboot", reynolds: 100 });
  assert.equal(wrongType.kind === "failed" && wrongType.reason, "Refused: Mesh must be a whole number. Nothing ran.");

  const unknownJob = await tamper("tampered-4", "flash-firmware", {});
  assert.match(unknownJob.kind === "failed" ? unknownJob.reason : "", /doesn't offer a job called "flash-firmware"/);

  assert.equal(fixture.machine.runs.length, 0, "nothing reached the machine");
  assert.equal(fixture.legion.store.unit(TENANT, "cfd-01")?.state, "ready");

  // Still ready: values inside the limits run, with the connector's defaults filled in.
  const fine = await tamper("ok-1", "cavity", { mesh: 80, reynolds: 100 });
  assert.deepEqual(fine, { kind: "done", summary: "ran mesh 80 at Re 100" });
  assert.deepEqual(fixture.machine.runs[0]?.values, { mesh: 80, deltaT: 0.005, reynolds: 100 });
  assert.equal(fixture.machine.runs[0]?.job, "cavity");
});

test("Legion Cloud refuses an over-limit request on the ticket before it is ever sent", async (t) => {
  const fixture = await cavitySetup(t);
  const updates: string[] = [];
  const result = await fixture.legion.jobs.start({
    tenantId: TENANT,
    taskId: "task-1",
    classKey: "simulation-server",
    request: { issueKey: "SIM-10", summary: "Mesh study", description: "", job: "cavity", values: { mesh: 1000, reynolds: 100 } },
    requestedBy: "user-1",
    viaAgent: null,
    invocationType: null,
    sink: (update) => updates.push(update.kind),
  });
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, "out-of-scope");
  assert.equal(!result.ok && result.message, "Refused: 1,000 cells per side is over CFD server 1's limit (5–200), set by its owner. Nothing ran. Only the owner can raise it.");
  assert.equal(fixture.machine.runs.length, 0);
  assert.equal(fixture.legion.store.unit(TENANT, "cfd-01")?.state, "ready");
});

test("a missing required value becomes a question in Jira, and the answer is held to the limits", async (t) => {
  const fixture = await cavitySetup(t);
  const session = send(fixture, { classKey: "simulation-server", issueKey: "SIM-11" });
  const question = () => fixture.legion.jobs.activeRunForIssue(TENANT, "SIM-11");
  await waitFor(() => question()?.waiting === true);
  assert.match(question()?.question ?? "", /Reynolds number: what should I use\? \(1–2,000\)/);

  assert.deepEqual(await post(fixture, "/forge/answer", { issueKey: "SIM-11", actorAccountId: "user-1", text: "5000" }), { result: "answered" });
  await waitFor(() => question()?.waiting === true && /over CFD server 1's limit/.test(question()?.question ?? ""));
  assert.match(question()?.question ?? "", /Reynolds number 5,000 is over CFD server 1's limit \(1–2,000\)\./);

  assert.deepEqual(await post(fixture, "/forge/answer", { issueKey: "SIM-11", actorAccountId: "user-1", text: "Re 400" }), { result: "answered" });
  const fine = await session;
  assert.ok(!fine.states.includes("INPUT_REQUIRED"), fine.states.join(" "));
  assert.equal(fine.states.at(-1), "COMPLETED", fine.texts.join(" | "));
  assert.ok(fine.texts.some((text) => text.includes("Reynolds number 5,000 is over CFD server 1's limit (1–2,000).")), fine.texts.join(" | "));
  assert.deepEqual(fixture.machine.runs[0]?.values, { mesh: 20, deltaT: 0.005, reynolds: 400 });
});

test("an out-of-date Bridge is told to update", async (t) => {
  const fixture = await setup(t, { connect: false });
  const socket = new WebSocket(fixture.baseUrl.replace("http", "ws") + "/bridge");
  const reply = await new Promise<string>((resolve, reject) => {
    socket.addEventListener("open", () =>
      socket.send(JSON.stringify({ type: "hello", protocol: 1, bridgeToken: "lb_test", bridgeVersion: "0.1.0", units: [] })),
    );
    socket.addEventListener("message", (event) => resolve(String(event.data)));
    socket.addEventListener("error", () => reject(new Error("socket error")));
  });
  socket.close();
  assert.match(JSON.parse(reply).reason, /out of date \(protocol 1; Legion Cloud needs 2\)/);
});

test("a connector that makes no sense is refused when the Bridge starts, not when a job arrives", () => {
  const bad = (connector: Record<string, unknown>) => () =>
    new Bridge({ cloudUrl: "http://127.0.0.1:1", token: "x", units: [{ unitId: "u1", classKey: "test-rig", label: "U1", connector }] });
  assert.throws(bad({ id: "c", kind: "sim", jobs: [] }), /at least one job/);
  assert.throws(
    bad({ id: "c", kind: "sim", jobs: [{ id: "tap", label: "Tap", values: { presses: { type: "integer", min: 10, max: 1 } } }] }),
    /job 1 is not valid/,
  );
  assert.throws(
    bad({ id: "c", kind: "sim", jobs: [{ id: "tap", label: "Tap", values: { presses: { type: "integer", max: 100, default: 500 } } }] }),
    /job 1 is not valid/,
  );
  assert.throws(bad({ id: "c", kind: "teleport", jobs: [{ id: "tap", label: "Tap", values: {} }] }), /no adapter for connector kind "teleport"/);
});

// --- Help requests: the machine gives a person a task ---------------------------

const TOOL = fileURLToPath(new URL("../../bridge/test/fixtures/tool.mjs", import.meta.url));
const helpUnit = { unitId: "rig-01", classKey: "test-rig", label: "Test rig 1", adapter: "shell", options: { command: [process.execPath, TOOL] } };

const helpDone = async (fixture: Fixture, body: Record<string, unknown>) =>
  (await (
    await fetch(`${fixture.baseUrl}/forge/help-done`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  ).json()) as { result: string };

const created = (fixture: Fixture) =>
  fixture.jira.calls.filter((call) => call.method === "POST" && call.path === "/rest/api/3/issue").map((call) => (call.body as { fields: any }).fields);

test("a machine that needs a person puts a task on their board, waits, and carries on when it is Done", async (t) => {
  const fixture = await setup(t, { units: [helpUnit] });
  const running = send(fixture, { issueKey: "PLAT-30" });
  await waitFor(() => fixture.jira.calls.some((call) => call.path === "/rest/api/3/issueLink"));
  await waitFor(() => fixture.legion.store.runsForIssueSince(TENANT, "PLAT-30", "1970")[0]?.outcome === "needs-help");

  const [task] = created(fixture);
  assert.equal(task.summary, "Test rig 1 needs help: Plug the v2.3 lamp into the test slot");
  assert.deepEqual(task.labels, ["legion-help", "legion-unit-rig-01"]);
  assert.deepEqual(task.issuetype, { id: "2" });
  assert.match(JSON.stringify(task.description), /move this task to Done/);
  const assign = fixture.jira.calls.find((call) => call.method === "PUT" && call.path === "/rest/api/3/issue/PLAT-100/assignee");
  assert.deepEqual(assign?.body, { accountId: "user-1" }, "the person who assigned the job does the step");
  const link = fixture.jira.calls.find((call) => call.path === "/rest/api/3/issueLink");
  assert.deepEqual(link?.body, { type: { name: "Blocks" }, outwardIssue: { key: "PLAT-30" }, inwardIssue: { key: "PLAT-100" } });
  assert.equal(fixture.legion.store.unit(TENANT, "rig-01")?.state, "busy", "the machine stays with its job while it waits");

  assert.deepEqual(await helpDone(fixture, { issueKey: "PLAT-999", actorAccountId: "user-1" }), { result: "not-waiting" });
  assert.deepEqual(await helpDone(fixture, { issueKey: "PLAT-100", actorAccountId: "user-2", resolution: "Done", status: "Done" }), { result: "resumed" });

  const result = await running;
  assert.equal(result.states.at(-1), "COMPLETED", result.texts.join(" | "));
  assert.ok(result.texts.some((text) => text.includes("Needs help: Plug the v2.3 lamp") && text.includes("Asked Pat in PLAT-100")), result.texts.join(" | "));
  assert.ok(result.texts.some((text) => text.includes("PLAT-100 is Done (Priya). Carrying on.")));
  assert.ok(result.texts.some((text) => text.includes('carried on after "done"')), "the tool got its go-ahead on stdin");
  await fixture.legion.jobs.settled();
  const record = comments(fixture, "PLAT-30")[0] ?? "";
  assert.match(record, /Needs help: Plug the v2.3 lamp into the test slot/);
  assert.match(record, /Help request PLAT-100 assigned to Pat/);
  assert.match(record, /PLAT-100 is Done \(Priya\)/);
  assert.equal(comments(fixture, "PLAT-100").length, 0, "a finished help request needs no note");
  assert.deepEqual(await helpDone(fixture, { issueKey: "PLAT-100" }), { result: "not-waiting" }, "closing it twice does nothing");
});

test("a machine that sees its help step done closes the task itself, credits the person, and carries on", async (t) => {
  const fixture = await setup(t, { units: [helpUnit] });
  const running = send(fixture, { issueKey: "PLAT-34" });
  const result = await running;
  assert.equal(result.states.at(-1), "COMPLETED", result.texts.join(" | "));
  const move = fixture.jira.calls.find((call) => call.method === "POST" && call.path === "/rest/api/3/issue/PLAT-100/transitions");
  assert.deepEqual(move?.body, { transition: { id: "31" } }, "moved to Done");
  assert.match(comments(fixture, "PLAT-100")[0] ?? "", /"Test rig 1 saw this done: the lamp reported its button was pressed at \d\d:\d\d:\d\d UTC\. Legion closed this task for Pat\."/);
  assert.ok(result.texts.some((text) => text.includes("PLAT-100 is Done: Test rig 1 saw it done (the lamp reported its button was pressed). Carrying on.")), result.texts.join(" | "));
  assert.ok(result.texts.some((text) => text.includes('carried on after "done"')), "the tool got its go-ahead on stdin, once");
  assert.equal(fixture.legion.store.fixedBefore(TENANT, "rig-01", "test-rig", "help", "Press the lamp's button")?.fixedBy, "user-1", "the person is credited, not the app");
  assert.deepEqual(await helpDone(fixture, { issueKey: "PLAT-100", resolution: "Done", status: "Done" }), { result: "not-waiting" }, "Jira's own report of the close finds nothing waiting");
});

test("a help request closed as Won't Do stops the job cleanly; the machine stays in service", async (t) => {
  const fixture = await setup(t, { units: [helpUnit] });
  const running = send(fixture, { issueKey: "PLAT-31" });
  await waitFor(() => fixture.legion.store.runsForIssueSince(TENANT, "PLAT-31", "1970")[0]?.outcome === "needs-help");
  await waitFor(() => fixture.jira.calls.some((call) => call.path === "/rest/api/3/issueLink"));
  assert.deepEqual(await helpDone(fixture, { issueKey: "PLAT-100", actorAccountId: "user-1", resolution: "Won't Do", status: "Done" }), { result: "stopped" });
  const result = await running;
  assert.equal(result.states.at(-1), "FAILED");
  assert.ok(result.texts.some((text) => text.includes(`was closed as Won't Do, so the job stopped. Nothing more ran.`)), result.texts.join(" | "));
  await fixture.legion.jobs.settled();
  assert.equal(fixture.legion.store.unit(TENANT, "rig-01")?.state, "ready");
  assert.equal(created(fixture).length, 1, "no repair ticket: nothing is wrong with the machine");
});

test("canceling a job that waits on a person tells them the task is no longer needed", async (t) => {
  const fixture = await setup(t, { units: [helpUnit] });
  const running = send(fixture, { issueKey: "PLAT-32" });
  await waitFor(() => fixture.jira.calls.some((call) => call.path === "/rest/api/3/issueLink"));
  const run = fixture.legion.store.runsForIssueSince(TENANT, "PLAT-32", "1970")[0]!;
  fixture.legion.jobs.cancel(run.id);
  const result = await running;
  assert.equal(result.states.at(-1), "CANCELED");
  await fixture.legion.jobs.settled();
  assert.match(comments(fixture, "PLAT-100")[0] ?? "", /No longer needed: PLAT-32 was canceled/);
  assert.equal(fixture.legion.store.unit(TENANT, "rig-01")?.state, "ready");
});

test("on runs an automation rule started, the help request also shows as a comment on the work item", async (t) => {
  const fixture = await setup(t, { units: [helpUnit] });
  await assigned(fixture, { issueKey: "AUTO-5", ...AUTOMATION });
  await fixture.legion.watcher.settled();
  await waitFor(() => comments(fixture, "AUTO-5").some((body) => body.includes("needs help")));
  const note = comments(fixture, "AUTO-5").find((body) => body.includes("needs help")) ?? "";
  assert.match(note, /🙋 Test Rig needs help: Plug the v2.3 lamp into the test slot/);
  assert.match(note, /Asked a person in PLAT-100/, "a rule can't plug anything in, and no operator is listed");
  assert.equal(fixture.jira.calls.some((call) => call.method === "PUT" && call.path === "/rest/api/3/issue/PLAT-100/assignee"), false);
  assert.deepEqual(await helpDone(fixture, { issueKey: "PLAT-100", actorAccountId: "user-1" }), { result: "resumed" });
  await waitFor(() => fixture.legion.store.runsForIssueSince(TENANT, "AUTO-5", "1970")[0]?.outcome === "completed");
});

test("the same fault again goes to whoever fixed it last time, once the machine passed its self-check", async (t) => {
  const fixture = await setup(t);
  await send(fixture, { issueKey: "PLAT-3" }); // Motor stalled → PLAT-100
  await fixture.legion.jobs.settled();
  assert.equal(fixture.jira.calls.some((call) => call.method === "PUT" && call.path === "/rest/api/3/issue/PLAT-100/assignee"), false, "nobody fixed it before");
  // Priya resolves PLAT-100; Forge asks for the self-check, which passes.
  await post(fixture, "/forge/self-check", { unitId: "rig-01", repairIssueKey: "PLAT-100", actorAccountId: "user-2" });
  assert.equal(fixture.legion.store.unit(TENANT, "rig-01")?.state, "ready");

  await send(fixture, { issueKey: "PLAT-3" }); // the same fault → PLAT-101
  await fixture.legion.jobs.settled();
  const assign = fixture.jira.calls.find((call) => call.method === "PUT" && call.path === "/rest/api/3/issue/PLAT-101/assignee");
  assert.deepEqual(assign?.body, { accountId: "user-2" });
  const description = JSON.stringify(created(fixture)[1].description);
  assert.match(description, /"Fixed before: "\}?.*"mention","attrs":\{"id":"user-2"\}.*fixed the same problem on this machine in PLAT-100 \(\d+ \w{3} \d{4}\), so Legion assigned this to them\./);
  const record = comments(fixture, "PLAT-3")[1] ?? "";
  assert.match(record, /"Repair ticket: ".*"PLAT-101 \(machine taken out of service\), assigned to Priya, who fixed the same fault in PLAT-100"/);

  // PLAT-101 is not fixed yet, so PLAT-100 is still the last fix.
  assert.equal(fixture.legion.store.fixedBefore(TENANT, "rig-01", "test-rig", "repair", "Motor stalled")?.issueKey, "PLAT-100");
});

test("a help step goes to whoever did it last time on that machine", async (t) => {
  const fixture = await setup(t, { units: [helpUnit] });
  const first = send(fixture, { issueKey: "PLAT-30" });
  await waitFor(() => fixture.legion.store.runsForIssueSince(TENANT, "PLAT-30", "1970")[0]?.outcome === "needs-help");
  await waitFor(() => fixture.jira.calls.some((call) => call.path === "/rest/api/3/issueLink"));
  await helpDone(fixture, { issueKey: "PLAT-100", actorAccountId: "user-2", resolution: "Done" });
  await first;
  await fixture.legion.jobs.settled();

  const second = send(fixture, { issueKey: "PLAT-31" });
  await waitFor(() => fixture.jira.calls.filter((call) => call.path === "/rest/api/3/issueLink").length === 2);
  const assign = fixture.jira.calls.find((call) => call.method === "PUT" && call.path === "/rest/api/3/issue/PLAT-101/assignee");
  assert.deepEqual(assign?.body, { accountId: "user-2" }, "Priya plugged it in last time, though Pat assigned the job");
  assert.match(JSON.stringify(created(fixture)[1].description), /fixed the same problem on this machine in PLAT-100/);
  await helpDone(fixture, { issueKey: "PLAT-101", actorAccountId: "user-2" });
  await second;
  await fixture.legion.jobs.settled();
  assert.match(comments(fixture, "PLAT-31")[0] ?? "", /Help request PLAT-101 assigned to Priya \(did it before, in PLAT-100\)/);
});

// --- The built-in benchmark connector: any laptop becomes a machine -------------

/** A laptop running the built-in benchmark, with its power source read from a file the test controls. */
async function laptop(t: TestContext) {
  const powerFile = join(mkdtempSync(join(tmpdir(), "legion-power-")), "power.txt");
  writeFileSync(powerFile, "mains");
  const fixture = await setup(t, {
    units: [{ unitId: "pc-01", classKey: "computer", label: "PC 1", connector: "builtin:benchmark", options: { env: { LEGION_BENCHMARK_POWER_FILE: powerFile } } }],
  });
  const run = (issueKey: string, job: string, values: Record<string, number>) => {
    const updates: JobUpdate[] = [];
    const started = fixture.legion.jobs.start({
      tenantId: TENANT,
      taskId: `task-${issueKey}`,
      classKey: "computer",
      request: { issueKey, summary: "Benchmark", description: "", job, values },
      requestedBy: "user-1",
      viaAgent: null,
      invocationType: "ISSUE_ASSIGNMENT",
      jira: new JiraClient(API, "system-token", fixture.jira.fetchImpl),
      sink: (update) => updates.push(update),
    });
    return { started, updates };
  };
  return { ...fixture, powerFile, run };
}

const ended = (updates: JobUpdate[]) => updates.find((update) => ["done", "failed", "fault", "canceled", "unavailable"].includes(update.kind));

test("the built-in benchmark runs on a laptop and attaches its numbers and a chart", async (t) => {
  const fixture = await laptop(t);
  assert.equal(fixture.legion.store.unit(TENANT, "pc-01")?.jobs.map((job) => job.id).join(","), "benchmark,power-compare");
  const { started, updates } = fixture.run("PLAT-40", "benchmark", { seconds: 1, threads: 2 });
  assert.equal((await started).ok, true);
  await waitFor(() => ended(updates) !== undefined, 20_000);
  const end = ended(updates)!;
  assert.equal(end.kind, "done", JSON.stringify(updates));
  assert.match(end.kind === "done" ? end.summary : "", /^[\d,]+ MB\/s on 2 threads over 1 s \(SHA-256, [\d,]+ MB hashed\)/);
  await fixture.legion.jobs.settled();
  const attached = updates.filter((update) => update.kind === "artifact").map((update) => update.kind === "artifact" && update.name);
  assert.deepEqual(attached, ["PLAT-40-results.csv", "PLAT-40-chart.png"]);
  assert.equal(fixture.jira.calls.filter((call) => call.path === "/rest/api/3/issue/PLAT-40/attachments").length, 2);
  assert.equal(fixture.legion.store.unit(TENANT, "pc-01")?.state, "ready");
  const check = await fixture.legion.jobs.requestSelfCheck(TENANT, "pc-01");
  assert.equal(check.passed, true);
  assert.match(check.detail, /^SHA-256 answers correctly; [\d,]+ MB\/s on one thread; \d+ cores$/);
});

test("asking a laptop for more than its owner allows is refused before anything runs", async (t) => {
  const fixture = await laptop(t);
  const { started } = fixture.run("PLAT-41", "benchmark", { seconds: 600, threads: 2 });
  const result = await started;
  assert.equal(!result.ok && result.message, "Refused: Duration 600 s is over PC 1's limit (1–60 s), set by its owner. Nothing ran. Only the owner can raise it.");
});

test("mains vs battery: the laptop asks a person to unplug it, and doesn't take their word for it", async (t) => {
  const fixture = await laptop(t);
  const { started, updates } = fixture.run("PLAT-42", "power-compare", { seconds: 1, threads: 1 });
  assert.equal((await started).ok, true);
  const helpTasks = () => created(fixture).filter((fields) => fields.labels?.includes("legion-help"));
  await waitFor(() => helpTasks().length === 1 && fixture.legion.store.runsForIssueSince(TENANT, "PLAT-42", "1970")[0]?.outcome === "needs-help", 20_000);
  assert.equal(helpTasks()[0].summary, "PC 1 needs help: Unplug its power cable, so the second run is on battery.");
  await waitFor(() => fixture.jira.calls.filter((call) => call.path === "/rest/api/3/issueLink").length === 1);

  // Marked Done, but still plugged in: the laptop checks, and asks again.
  assert.deepEqual(await helpDone(fixture, { issueKey: "PLAT-100", actorAccountId: "user-1" }), { result: "resumed" });
  await waitFor(() => helpTasks().length === 2, 20_000);
  assert.equal(helpTasks()[1].summary, "PC 1 needs help: It still reports mains power. Unplug its power cable, so the second run is on battery.");
  await waitFor(() => fixture.jira.calls.filter((call) => call.path === "/rest/api/3/issueLink").length === 2);

  // Unplugged: the laptop sees it within 2 s and closes the task itself, for the person.
  writeFileSync(fixture.powerFile, "battery");
  await waitFor(() => fixture.jira.calls.some((call) => call.method === "POST" && call.path === "/rest/api/3/issue/PLAT-101/transitions"), 20_000);
  assert.match(comments(fixture, "PLAT-101")[0] ?? "", /"PC 1 saw this done: it switched to battery power at \d\d:\d\d:\d\d UTC\. Legion closed this task for Pat\."/);
  assert.deepEqual(await helpDone(fixture, { issueKey: "PLAT-101", actorAccountId: "user-1" }), { result: "not-waiting" }, "Jira's report of the close finds nothing waiting");
  await waitFor(() => ended(updates) !== undefined, 20_000);
  const end = ended(updates)!;
  assert.equal(end.kind, "done", JSON.stringify(updates));
  assert.match(end.kind === "done" ? end.summary : "", /^On mains: [\d,]+ MB\/s\. On battery: [\d,]+ MB\/s, .+\. Power source checked by the computer before each run\./);
  assert.ok(updates.some((update) => update.kind === "progress" && update.text === "PLAT-101 is Done: PC 1 saw it done (it switched to battery power). Carrying on."));
  assert.ok(updates.some((update) => update.kind === "progress" && update.text === "Checked: PC 1 is on battery now."));
});

// --- The job form: a job saved on the work item is what runs ----------------------

const post = async (fixture: Fixture, path: string, body: unknown) =>
  (await (await fetch(`${fixture.baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as any;

test("the job form checks values against the owner's limits and says what the machine will do", async (t) => {
  const fixture = await laptop(t);
  const check = (values: Record<string, string>, job = "benchmark") => post(fixture, "/forge/job-check", { classKey: "computer", job, values });
  assert.deepEqual(await check({ seconds: "30", threads: "8" }), {
    ok: true,
    values: { seconds: 30, threads: 8 },
    missing: [],
    sentence: "PC 1 will hash data (SHA-256) for 30 s on 8 threads.",
  });
  assert.equal((await check({ seconds: "", threads: "1" })).sentence, "PC 1 will hash data (SHA-256) for 10 s on 1 thread.", "empty takes the default");
  assert.deepEqual(await check({ seconds: "600" }), {
    ok: false,
    message: "Refused: Duration 600 s is over PC 1's limit (1–60 s), set by its owner. Nothing ran. Only the owner can raise it.",
  });
  assert.deepEqual(await check({ seconds: "soon" }), { ok: false, message: '"soon" isn\'t a number of seconds. Duration takes 1–60 s.' });
  assert.deepEqual(await check({ threads: "lots" }), { ok: false, message: '"lots" isn\'t a whole number. Threads takes 1–16.' });
  assert.deepEqual(await check({}, "defrag"), { ok: false, message: 'No Computer offers a job called "defrag".' });
  assert.equal((await post(fixture, "/forge/job-check", { classKey: "computer", job: "benchmark", values: {}, unitId: "pc-09" })).message, 'There is no Computer called "pc-09".');
});

test("the panel lists the machines and jobs this site has, then the work item's run", async (t) => {
  const fixture = await laptop(t);
  const before = await post(fixture, "/forge/panel", { issueKey: "PLAT-50" });
  assert.deepEqual(before.classes.map((entry: any) => entry.key), ["computer"], "only machine types with machines");
  const computer = before.classes[0];
  assert.deepEqual(computer.units, [{ unitId: "pc-01", label: "PC 1", state: "ready", jobs: ["benchmark", "power-compare"] }]);
  assert.equal(computer.jobs[0].values.seconds.max, 60);
  assert.equal(before.run, null);

  fixture.jira.savedJobs["PLAT-50"] = { classKey: "computer", job: "benchmark", values: { seconds: 1, threads: 1 }, unitId: null };
  const result = await send(fixture, { classKey: "computer", issueKey: "PLAT-50" });
  assert.equal(result.states.at(-1), "COMPLETED", result.texts.join(" | "));
  assert.ok(result.texts.some((text) => /MB\/s on 1 thread over 1 s/.test(text)), result.texts.join(" | "));
  await fixture.legion.jobs.settled();
  assert.match(comments(fixture, "PLAT-50")[0] ?? "", /Job: Processor benchmark: hash data \(SHA-256\) for 1 s on 1 thread/);

  const after = await post(fixture, "/forge/panel", { issueKey: "PLAT-50" });
  assert.equal(after.run.outcome, "completed");
  assert.equal(after.run.live, false);
  assert.deepEqual(after.run.unit, { unitId: "pc-01", label: "PC 1", state: "ready" });
  assert.match(after.run.summary, /MB\/s on 1 thread/);
  assert.equal(after.run.steps, undefined, "the panel polls without the step log");
  assert.equal(after.run.saving, false, "the record is written, so nothing is still on its way");
  // The run card: what it was asked to do, who started it, and the files it attached.
  assert.equal(after.run.job, "Processor benchmark: hash data (SHA-256) for 1 s on 1 thread");
  assert.deepEqual(after.run.by, { kind: "person", accountId: "user-1", actingFor: null, agentName: null, name: null });
  assert.deepEqual([...after.run.files].sort(), ["PLAT-50-chart.png", "PLAT-50-results.csv"], "attached together, so in either order");

  // Coding agents (MCP get_run_result) ask for the whole step log to read what happened.
  const detail = await post(fixture, "/forge/panel", { issueKey: "PLAT-50", detail: true });
  assert.ok(detail.run.steps.length >= 2, JSON.stringify(detail.run.steps));
  assert.match(detail.run.steps[0].text, /Job: Processor benchmark/);
  assert.ok(detail.run.steps.every((step: any) => step.at && step.kind && typeof step.text === "string"));
});

test("the machine list gives each type's jobs with the owner's limits (for list_machines)", async (t) => {
  const fixture = await laptop(t);
  const machines = await post(fixture, "/forge/machines", {});
  const computer = machines.classes.find((entry: any) => entry.key === "computer");
  assert.equal(computer.free, 1);
  assert.deepEqual(computer.jobs.map((job: any) => job.id), ["benchmark", "power-compare"]);
  assert.deepEqual([computer.jobs[0].values.seconds.min, computer.jobs[0].values.seconds.max], [1, 60]);
  assert.deepEqual(machines.classes.find((entry: any) => entry.key === "test-rig").jobs, []);
});

test("a saved job for another machine type, or edited past the limits, is refused on the work item", async (t) => {
  const fixture = await laptop(t);
  fixture.jira.savedJobs["PLAT-51"] = { classKey: "simulation-server", job: "cavity", values: {} };
  const wrongType = await send(fixture, { classKey: "computer", issueKey: "PLAT-51" });
  assert.equal(wrongType.states.at(-1), "REJECTED");
  assert.ok(
    wrongType.texts.includes("The job saved on this work item is for the Simulation Server, not the Computer. Assign it to the Simulation Server, or change the job in the Legion panel."),
    wrongType.texts.join(" | "),
  );

  // Someone edits the saved job through Jira's API: Legion still holds it to the owner's limits.
  fixture.jira.savedJobs["PLAT-52"] = { classKey: "computer", job: "benchmark", values: { seconds: 600 } };
  const tooLong = await send(fixture, { classKey: "computer", issueKey: "PLAT-52" });
  assert.equal(tooLong.states.at(-1), "REJECTED");
  assert.ok(tooLong.texts.some((text) => text.startsWith("Refused: Duration 600 s is over PC 1's limit (1–60 s)")), tooLong.texts.join(" | "));
  assert.equal(fixture.legion.store.unit(TENANT, "pc-01")?.state, "ready");
});

test("one name per machine: a refusal names the machine people know, or its type when any free one would do", async (t) => {
  const fixture = await setup(t, {
    units: [
      { unitId: "pc-01", classKey: "computer", label: "PC 1", connector: "builtin:benchmark" },
      { unitId: "pc-02", classKey: "computer", label: "PC 2", connector: "builtin:benchmark" },
    ],
  });
  const check = (values: Record<string, string>, unitId?: string) =>
    post(fixture, "/forge/job-check", { classKey: "computer", job: "benchmark", values, ...(unitId ? { unitId } : {}) });
  assert.equal(
    (await check({ seconds: "600" })).message,
    "Refused: Duration 600 s is over the Computer's limit (1–60 s), set by its owner. Nothing ran. Only the owner can raise it.",
  );
  assert.equal(
    (await check({ seconds: "600" }, "pc-02")).message,
    "Refused: Duration 600 s is over PC 2's limit (1–60 s), set by its owner. Nothing ran. Only the owner can raise it.",
  );
  assert.equal((await check({ seconds: "30", threads: "2" })).sentence, "A free Computer will hash data (SHA-256) for 30 s on 2 threads.");
});

// --- The practice machine: a Simulation Server Legion hosts, for sites with no hardware ---

/** An OpenFOAM stand-in for the practice server: records each run, and can be held open. */
function practiceMachine() {
  const runs: { tenantId?: string; values: RunRequest["values"] }[] = [];
  let running = 0;
  let overlapped = false;
  let hold: Promise<void> = Promise.resolve();
  const factory: AdapterFactory = (): Adapter => ({
    async run(request) {
      running++;
      if (running > 1) overlapped = true;
      runs.push({ values: request.values });
      await hold;
      running--;
      return { kind: "done", summary: `Ran to t = ${request.values.endTime} s` };
    },
    async selfCheck() {
      return { passed: true, detail: "reference case ok" };
    },
  });
  return { runs, factory, overlapped: () => overlapped, holdWith: (promise: Promise<void>) => (hold = promise) };
}

const admin = (fixture: Fixture, path: string, body: unknown = {}) =>
  fetch(`${fixture.baseUrl}/forge/admin/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const runOn = (fixture: Fixture, tenantId: string, issueKey: string, values: Record<string, number>) => {
  const updates: JobUpdate[] = [];
  const started = fixture.legion.jobs.start({
    tenantId,
    taskId: `task-${tenantId}-${issueKey}`,
    classKey: "simulation-server",
    request: { issueKey, summary: "Cavity flow", description: "", job: "cavity", values },
    requestedBy: "user-1",
    viaAgent: null,
    invocationType: "ISSUE_ASSIGNMENT",
    jira: new JiraClient(API, "system-token", fixture.jira.fetchImpl),
    sink: (update) => updates.push(update),
  });
  return { started, updates };
};

test("an admin adds a practice machine with one click: a real Simulation Server, held to Legion's limits", async (t) => {
  const machine = practiceMachine();
  const fixture = await setup(t, { units: [], connect: false, practiceAdapters: { command: machine.factory } });
  type Overview = { practice: { enabled: boolean; label: string }; classes: { key: string; units: { unitId: string; state: string }[] }[] };
  const before = (await (await admin(fixture, "overview")).json()) as Overview;
  assert.equal(before.practice.enabled, false);

  const added = await admin(fixture, "practice", { enabled: true });
  assert.equal(added.status, 200);
  assert.deepEqual(await added.json(), { enabled: true, label: "Practice Server", unitId: "practice-01" });
  await waitFor(() => fixture.legion.hub.isOnline(TENANT, "practice-01"));

  const after = (await (await admin(fixture, "overview")).json()) as Overview;
  assert.equal(after.practice.enabled, true);
  // Health: fine while it is connected; a monitor sees it once it has been gone past a minute's grace.
  assert.equal((await fetch(`${fixture.baseUrl}/healthz`)).status, 204);
  const online = (tenantId: string, unitId: string) => fixture.legion.hub.isOnline(tenantId, unitId);
  assert.equal(fixture.legion.practice.offline(online), 0);
  assert.equal(fixture.legion.practice.offline(() => false), 0, "a fresh practice Bridge gets a minute to connect");
  assert.equal(fixture.legion.practice.offline(() => false, Date.now() + 61_000), 1);
  const servers = after.classes.find((entry) => entry.key === "simulation-server");
  assert.deepEqual(servers?.units.map((unit) => [unit.unitId, unit.state]), [["practice-01", "ready"]]);

  // Legion is this machine's owner, so Legion's limits are the ones the Bridge holds it to.
  const values = fixture.legion.store.unit(TENANT, "practice-01")?.jobs[0]?.values;
  assert.equal(values?.mesh?.max, 40);
  assert.equal(values?.endTime?.max, 2);
  assert.equal(values?.deltaT?.min, 0.0005);
  const tooBig = runOn(fixture, TENANT, "SIM-20", { reynolds: 100, mesh: 200 });
  const refused = await tooBig.started;
  assert.equal(!refused.ok && refused.message, "Refused: 200 cells per side is over Practice Server's limit (5–40), set by its owner. Nothing ran. Only the owner can raise it.");
  assert.equal(machine.runs.length, 0);

  // Inside the limits it runs like any machine, and the work item gets its record.
  const fine = runOn(fixture, TENANT, "SIM-21", { reynolds: 1000, mesh: 20, endTime: 0.5, deltaT: 0.002 });
  assert.equal((await fine.started).ok, true);
  await waitFor(() => ended(fine.updates) !== undefined);
  assert.equal(ended(fine.updates)?.kind, "done");
  await fixture.legion.jobs.settled();
  assert.match(comments(fixture, "SIM-21")[0] ?? "", /Practice Server \(practice-01\)/);

  // The practice machine's credential is Legion's to issue: only its hash is stored, and it belongs to this site only.
  const stored = fixture.legion.store as unknown as { db: { prepare(sql: string): { all(...args: unknown[]): { tenant_id: string; token: string }[] } } };
  const practiceRows = stored.db.prepare("SELECT tenant_id, token FROM bridges WHERE label = ?").all("Legion practice machine");
  assert.deepEqual(practiceRows.map((row) => row.tenant_id), [TENANT]);
  assert.match(practiceRows[0]!.token, /^sha256:/);
  assert.equal(fixture.legion.store.units("tenant-2").length, 0, "another site doesn't get this site's practice machine");

  // Removing it disconnects it and revokes its credential; past runs stay on their work items.
  const removed = await admin(fixture, "practice", { enabled: false });
  assert.deepEqual(await removed.json(), { enabled: false });
  await waitFor(() => !fixture.legion.hub.isOnline(TENANT, "practice-01"));
  assert.equal(fixture.legion.store.unit(TENANT, "practice-01"), undefined);
  assert.equal(stored.db.prepare("SELECT tenant_id, token FROM bridges WHERE label = ?").all("Legion practice machine").length, 0);
  assert.equal(fixture.legion.store.runsForIssueSince(TENANT, "SIM-21", "1970").length, 1);
});

test("practice machines of different sites take turns on Legion's one server, and say so while waiting", async (t) => {
  const machine = practiceMachine();
  const fixture = await setup(t, { units: [], connect: false, practiceAdapters: { command: machine.factory } });
  fixture.legion.store.upsertTenant("tenant-2", { apiBaseUrl: API });
  fixture.legion.practice.enable(TENANT, "user-1");
  fixture.legion.practice.enable("tenant-2", "user-9");
  await waitFor(() => fixture.legion.hub.isOnline(TENANT, "practice-01") && fixture.legion.hub.isOnline("tenant-2", "practice-01"));

  let release!: () => void;
  machine.holdWith(new Promise<void>((resolve) => (release = resolve)));
  const first = runOn(fixture, TENANT, "SIM-30", { reynolds: 100 });
  assert.equal((await first.started).ok, true);
  await waitFor(() => machine.runs.length === 1);
  const second = runOn(fixture, "tenant-2", "SIM-31", { reynolds: 100 });
  assert.equal((await second.started).ok, true);
  await waitFor(() => second.updates.some((update) => update.kind === "progress" && /another site's run/.test(update.text)));
  assert.equal(machine.runs.length, 1, "the second site's run waits for its turn");

  const busy = await admin(fixture, "practice", { enabled: false });
  assert.equal(busy.status, 409);
  assert.match(((await busy.json()) as { error: string }).error, /running a job/);

  release();
  await waitFor(() => ended(first.updates) !== undefined && ended(second.updates) !== undefined);
  assert.equal(ended(second.updates)?.kind, "done");
  assert.equal(machine.overlapped(), false);
});

// --- Approval of new machines (Phase 0.5) ---------------------------------------

/** Pairs a new computer by code and starts its Bridge with one cavity machine; resolves once connected. */
async function newComputer(t: TestContext, fixture: Fixture, machine: ReturnType<typeof recordingMachine>, name: string, label = "CFD box") {
  const { code } = await pairingCode(fixture, name);
  const paired = await pairWithCode(fixture.baseUrl, code);
  const bridge = new Bridge(
    { cloudUrl: fixture.baseUrl, token: paired.credential, units: [{ unitId: "cfd-09", classKey: "simulation-server", label, connector: CAVITY_CONNECTOR }] },
    { adapters: { recording: machine.factory } },
  );
  await new Promise<void>((resolve) => {
    (bridge as unknown as { onState: (state: string) => void }).onState = (state) => state === "connected" && resolve();
    bridge.start();
  });
  t.after(() => bridge.stop());
  return bridge;
}

test("a new machine waits for a Jira admin's approval, then runs only the jobs and limits the admin allowed", async (t) => {
  const fixture = await setup(t, { connect: false });
  const machine = recordingMachine();
  const bridge = await newComputer(t, fixture, machine, "Lab PC");

  // Connected, but it takes no work: the Bridge is told, and so is anyone who assigns it.
  assert.deepEqual(bridge.pending, ["cfd-09"]);
  assert.equal(fixture.legion.store.units(TENANT, "simulation-server").length, 0);
  type Pending = { unitId: string; label: string; classKey: string | null; computer: string | null; online: boolean; jobs: { id: string }[] };
  const overview = (await (await admin(fixture, "overview")).json()) as { pending: Pending[] };
  assert.deepEqual(
    overview.pending.map(({ unitId, label, classKey, computer, online }) => ({ unitId, label, classKey, computer, online })),
    [{ unitId: "cfd-09", label: "CFD box", classKey: "simulation-server", computer: "Lab PC", online: true }],
  );
  assert.deepEqual(overview.pending[0]!.jobs.map((job) => job.id), ["cavity"]);
  const early = runOn(fixture, TENANT, "SIM-40", { reynolds: 100 });
  const refusedEarly = await early.started;
  assert.equal(
    !refusedEarly.ok && refusedEarly.message,
    "No Simulation Server can take work yet: CFD box (cfd-09) is waiting for a Jira admin to approve it on Legion's admin page. Nothing ran.",
  );
  const pinned = await fixture.legion.jobs.start({
    tenantId: TENANT,
    taskId: "task-pinned",
    classKey: "simulation-server",
    unitId: "cfd-09",
    request: { issueKey: "SIM-41", summary: "Cavity", description: "", job: "cavity", values: { reynolds: 100 } },
    requestedBy: "user-1",
    viaAgent: null,
    invocationType: null,
    sink: () => {},
  });
  assert.equal(!pinned.ok && pinned.message, "CFD box (cfd-09) is waiting for a Jira admin to approve it on Legion's admin page. Nothing ran.");
  assert.equal(machine.runs.length, 0);

  // An admin can narrow the owner's limits, never widen them.
  const approve = (body: Record<string, unknown>) => admin(fixture, "approve", { unitId: "cfd-09", classKey: "simulation-server", label: "CFD Server 9", ...body });
  const widened = await approve({ jobs: { cavity: { mesh: { max: 500 } } } });
  assert.equal(widened.status, 400);
  assert.equal(((await widened.json()) as { error: string }).error, "Mesh can only be narrowed: CFD Server 9's owner allows 5–200 cells per side.");
  const none = await approve({ jobs: {} });
  assert.equal(((await none.json()) as { error: string }).error, "Choose at least one job CFD Server 9 may run.");
  const approved = await approve({ jobs: { cavity: { mesh: { max: 50 } } } });
  assert.equal(approved.status, 200, await approved.clone().text());
  assert.deepEqual(fixture.legion.store.pendingUnits(TENANT), []);
  const unit = fixture.legion.store.unit(TENANT, "cfd-09")!;
  assert.equal(unit.label, "CFD Server 9");
  assert.equal(unit.jobs[0]?.values.mesh?.max, 50);
  assert.equal(unit.announcedJobs[0]?.values.mesh?.max, 200, "the owner's own limits are kept as the ceiling");

  // Over the admin's limit: refused in the admin's name. Inside it: runs.
  const over = await runOn(fixture, TENANT, "SIM-42", { reynolds: 100, mesh: 80 }).started;
  assert.equal(
    !over.ok && over.message,
    "Refused: 80 cells per side is over CFD Server 9's limit (5–50), set by your Jira admin. Nothing ran. A Jira admin can change it on Legion's admin page.",
  );
  const fine = runOn(fixture, TENANT, "SIM-43", { reynolds: 100, mesh: 40 });
  assert.equal((await fine.started).ok, true);
  await waitFor(() => ended(fine.updates) !== undefined);
  assert.deepEqual(machine.runs.map((run) => run.values.mesh), [40]);

  // The admin's name and type stand when the Bridge reconnects with its own.
  bridge.stop();
  await waitFor(() => !fixture.legion.hub.isOnline(TENANT, "cfd-09"));
  bridge.start();
  await waitFor(() => fixture.legion.hub.isOnline(TENANT, "cfd-09"));
  assert.equal(fixture.legion.store.unit(TENANT, "cfd-09")?.label, "CFD Server 9");
  assert.deepEqual(bridge.pending, []);
});

test("a machine name claimed from another computer waits for approval again, and an admin can turn it away", async (t) => {
  const fixture = await setup(t, { connect: false });
  const machine = recordingMachine();
  const first = await newComputer(t, fixture, machine, "Lab PC");
  const ok = await admin(fixture, "approve", { unitId: "cfd-09", classKey: "simulation-server", label: "CFD Server 9", jobs: { cavity: {} } });
  assert.equal(ok.status, 200);
  first.stop();
  await waitFor(() => !fixture.legion.hub.isOnline(TENANT, "cfd-09"));

  // Another paired computer announces the same machine id: it doesn't inherit the approval.
  const second = await newComputer(t, fixture, machine, "Someone's laptop", "Totally CFD");
  assert.deepEqual(second.pending, ["cfd-09"]);
  assert.equal(fixture.legion.store.units(TENANT).length, 0);
  assert.equal(fixture.legion.store.unit(TENANT, "cfd-09")?.label, "Totally CFD");

  const declined = await admin(fixture, "decline", { unitId: "cfd-09" });
  assert.deepEqual(await declined.json(), { declined: true, unitId: "cfd-09" });
  assert.equal(fixture.legion.store.unit(TENANT, "cfd-09"), undefined);
  const again = await admin(fixture, "decline", { unitId: "cfd-09" });
  assert.equal(again.status, 404);
});

test("a machine's history: its runs newest first, found by its id or its name", async (t) => {
  const fixture = await setup(t);
  await send(fixture, { issueKey: "PLAT-1" });
  await send(fixture, { issueKey: "PLAT-3" }); // a fault: repair ticket raised
  await fixture.legion.jobs.settled();
  const history = await post(fixture, "/forge/machine-history", { machine: "Test rig 1" });
  assert.deepEqual(history.machine, { unitId: "rig-01", label: "Test rig 1", type: "Test Rig", state: "out-of-service", reason: "Motor stalled" });
  assert.deepEqual(history.runs.map((run: any) => [run.issueKey, run.outcome, run.repairIssueKey]), [
    ["PLAT-3", "Failed", "PLAT-100"],
    ["PLAT-1", "Done", null],
  ]);
  assert.equal(history.runs[1].by, "user-1");
  const byId = await post(fixture, "/forge/machine-history", { machine: "rig-01", limit: 1 });
  assert.equal(byId.runs.length, 1);
  const unknown = await fetch(`${fixture.baseUrl}/forge/machine-history`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ machine: "toaster" }),
  });
  assert.equal(unknown.status, 404);
  assert.match(((await unknown.json()) as { error: string }).error, /There is no machine called "toaster"\. Machines: Test rig 1 \(rig-01\)\./);
});

test("work items whose runs ended before their data could be written get it at the next token refresh", async (t) => {
  const fixture = await setup(t);
  fixture.legion.store.createRun({
    id: "old-run",
    tenantId: TENANT,
    taskId: "task-old",
    issueKey: "OLD-1",
    classKey: "test-rig",
    unitId: "rig-01",
    requestedBy: "user-1",
    viaAgent: null,
    invocationType: "ISSUE_ASSIGNMENT",
    startedAt: "2026-12-01T09:00:00.000Z",
    endedAt: "2026-12-01T09:01:00.000Z",
    outcome: "completed",
    summary: "Passed",
    repairIssueKey: null,
  });
  assert.deepEqual(fixture.legion.store.unindexedIssues(TENANT), ["OLD-1"]);
  await post(fixture, "/forge/refresh", {});
  await waitFor(() => "OLD-1|legion-run" in fixture.jira.properties);
  const data = fixture.jira.properties["OLD-1|legion-run"] as Record<string, unknown>;
  assert.deepEqual([data.machine, data.outcome, data.endedAt, data.runs], ["rig-01", "Done", "2026-12-01T09:01:00Z", 1]);
  await waitFor(() => fixture.legion.store.unindexedIssues(TENANT).length === 0);
});

test("a Jira admin removes a machine: not while it has a job; then no more work for it, and its history stays", async (t) => {
  const fixture = await setup(t, { units: [helpUnit] });
  // Not while it has a job: here, one waiting on a person.
  const running = send(fixture, { issueKey: "PLAT-30" });
  await waitFor(() => fixture.legion.store.runsForIssueSince(TENANT, "PLAT-30", "1970")[0]?.outcome === "needs-help");
  const refused = await admin(fixture, "remove", { unitId: "rig-01" });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: "Test rig 1 has a job running or queued for it. Remove it when that finishes." });
  await waitFor(() => fixture.jira.calls.some((call) => call.path === "/rest/api/3/issueLink"));
  await helpDone(fixture, { issueKey: "PLAT-100", actorAccountId: "user-1" });
  await running;
  await fixture.legion.jobs.settled();

  const removed = (await (await admin(fixture, "remove", { unitId: "rig-01" })).json()) as { message: string };
  assert.equal(
    removed.message,
    "Test rig 1 (rig-01) is removed. Its past runs stay on their work items. Its computer is still connected: take it out of that computer's Bridge settings too, or it comes back here waiting for approval.",
  );
  assert.equal(fixture.legion.store.units(TENANT).length, 0);
  assert.equal(fixture.legion.store.runsForIssueSince(TENANT, "PLAT-30", "1970").length, 1, "its history stays");
  const after = await send(fixture, { issueKey: "PLAT-31" });
  assert.equal(after.states.at(-1), "FAILED");
  assert.equal((await admin(fixture, "remove", { unitId: "rig-01" })).status, 404);
});

// --- Several judges at once (production check) ------------------------------------
// Skipped in normal runs. On the VM: LEGION_LOAD_TEST=1 node --test --test-name-pattern="five sites" cloud/test/e2e.test.ts
// Five sites' practice machines, real OpenFOAM, each asking for the largest run
// Legion's limits allow, all at once. Reports how long each waited and ran, and
// the lowest memory available on the machine while they did.
test("five sites run the largest practice job at once (load check)", { skip: !process.env.LEGION_LOAD_TEST, timeout: 900_000 }, async (t) => {
  const fixture = await setup(t, { units: [], connect: false });
  const sites = [TENANT, "load-2", "load-3", "load-4", "load-5"];
  for (const site of sites.slice(1)) fixture.legion.store.upsertTenant(site, { apiBaseUrl: API });
  for (const site of sites) fixture.legion.practice.enable(site, "user-1");
  await waitFor(() => sites.every((site) => fixture.legion.hub.isOnline(site, "practice-01")), 30_000);

  const available = () => Number(/MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))?.[1] ?? 0) / 1024;
  let lowest = available();
  const sampler = setInterval(() => (lowest = Math.min(lowest, available())), 250);
  const began = Date.now();
  const runs = sites.map((site, index) => ({ site, ...runOn(fixture, site, `LOAD-${index + 1}`, { reynolds: 100, mesh: 40, endTime: 2, deltaT: 0.0005 }) }));
  for (const run of runs) assert.equal((await run.started).ok, true);
  await waitFor(() => runs.every((run) => ended(run.updates) !== undefined), 880_000);
  clearInterval(sampler);
  await fixture.legion.jobs.settled();

  const report = runs.map((run) => ({
    site: run.site,
    outcome: ended(run.updates)?.kind,
    waitedForTurn: run.updates.some((update) => update.kind === "progress" && /another site's run/.test(update.text)),
  }));
  console.log(JSON.stringify({ seconds: Math.round((Date.now() - began) / 1000), lowestAvailableMb: Math.round(lowest), runs: report }));
  for (const run of report) assert.equal(run.outcome, "done", JSON.stringify(run));
  assert.ok(report.filter((run) => run.waitedForTurn).length >= 1, "later sites were told they wait their turn");
});

test("the privacy policy and terms are served as pages, for the install link and the listing", async (t) => {
  const fixture = await setup(t, { connect: false });
  const privacy = await fetch(`${fixture.baseUrl}/privacy`);
  assert.equal(privacy.status, 200);
  assert.match(privacy.headers.get("content-type") ?? "", /text\/html/);
  assert.match(await privacy.text(), /<title>Legion: privacy policy<\/title>[\s\S]*Legion privacy policy/);
  assert.match(await (await fetch(`${fixture.baseUrl}/terms`)).text(), /<title>Legion: terms of use<\/title>/);
});

test("the machines page shows each machine's state, the work it holds, who asked and who approved it", async (t) => {
  const fixture = await setup(t, { units: [helpUnit] });
  const board = async () => (await post(fixture, "/forge/board", {})).machines as any[];
  const idle = (await board()).find((m) => m.unitId === "rig-01");
  assert.equal(idle.state, "free");
  assert.equal(idle.issueKey, null);
  assert.equal(idle.className, "Test Rig");

  const running = send(fixture, { issueKey: "PLAT-31" });
  await waitFor(() => fixture.jira.calls.some((call) => call.path === "/rest/api/3/issueLink"));
  const waiting = (await board()).find((m) => m.unitId === "rig-01");
  assert.equal(waiting.state, "needs-help");
  assert.equal(waiting.issueKey, "PLAT-31");
  assert.equal(waiting.helpIssueKey, "PLAT-100");
  assert.deepEqual(waiting.askedBy, { accountId: "user-1", viaAgent: null });

  await helpDone(fixture, { issueKey: "PLAT-100", actorAccountId: "user-1" });
  await running;
  await fixture.legion.jobs.settled();
  assert.equal((await board()).find((m) => m.unitId === "rig-01").state, "free", "free again once the run ends");
});

test("a task someone took over is credited to them when the machine closes it", async (t) => {
  const fixture = await setup(t, { units: [helpUnit] });
  fixture.jira.reassigned["PLAT-100"] = "user-2"; // Priya took the help request over from Pat
  const result = await send(fixture, { issueKey: "PLAT-34" });
  assert.equal(result.states.at(-1), "COMPLETED", result.texts.join(" | "));
  assert.match(comments(fixture, "PLAT-100")[0] ?? "", /Legion closed this task for Priya\./);
  assert.equal(fixture.legion.store.fixedBefore(TENANT, "rig-01", "test-rig", "help", "Press the lamp's button")?.fixedBy, "user-2");
});

test("a machine moves its own work item: In Progress when its run starts, Done when it passes", async (t) => {
  const fixture = await setup(t);
  const result = await send(fixture, { issueKey: "PLAT-1" });
  assert.equal(result.states.at(-1), "COMPLETED", result.texts.join(" | "));
  await fixture.legion.jobs.settled();
  const moves = fixture.jira.calls.filter((call) => call.method === "POST" && call.path === "/rest/api/3/issue/PLAT-1/transitions").map((call) => (call.body as any).transition.id);
  assert.deepEqual(moves, ["11", "31"], "In Progress, then Done, in that order");
  assert.equal(fixture.jira.statuses["PLAT-1"]?.name, "Done");
  const record = comments(fixture, "PLAT-1").find((body) => body.includes("run record")) ?? "";
  assert.match(record, /Moved PLAT-1 to In Progress/);
  assert.match(record, /Moved PLAT-1 to Done/);
});

test("a failed run leaves its work item In Progress, never Done", async (t) => {
  const tool = fileURLToPath(new URL("../../bridge/test/fixtures/tool.mjs", import.meta.url));
  const fixture = await setup(t, {
    units: [{ unitId: "cfd-01", classKey: "simulation-server", label: "CFD server 1", adapter: "shell", options: { command: [process.execPath, tool] } }],
  });
  assert.equal((await send(fixture, { issueKey: "SIM-7", classKey: "simulation-server" })).states.at(-1), "FAILED");
  await fixture.legion.jobs.settled();
  assert.equal(fixture.jira.statuses["SIM-7"]?.name, "In Progress");
  assert.ok(!fixture.jira.calls.some((call) => call.method === "POST" && call.path === "/rest/api/3/issue/SIM-7/transitions" && (call.body as any).transition.id === "31"));
});

test("a workflow Legion may not change: the run still passes, and its record says why the status stayed", async (t) => {
  const fixture = await setup(t);
  fixture.jira.lockedWorkflow.add("PLAT-1");
  const result = await send(fixture, { issueKey: "PLAT-1" });
  assert.equal(result.states.at(-1), "COMPLETED", result.texts.join(" | "));
  await fixture.legion.jobs.settled();
  const record = comments(fixture, "PLAT-1").find((body) => body.includes("run record")) ?? "";
  assert.match(record, /Left PLAT-1 where it was: Legion isn't allowed to change its status/);
  assert.match(record, /Outcome/);
});

test("a Done transition that needs a resolution doesn't block the run, and the record says a person moves it", async (t) => {
  const fixture = await setup(t);
  const result = await send(fixture, { issueKey: "PLAT-9" });
  assert.equal(result.states.at(-1), "COMPLETED", result.texts.join(" | "));
  await fixture.legion.jobs.settled();
  const record = comments(fixture, "PLAT-9").find((body) => body.includes("run record")) ?? "";
  assert.match(record, /Left PLAT-9 where it was: its workflow asks for something Legion doesn't fill in/);
});
