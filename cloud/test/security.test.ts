import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { parseBridgeMessage, parseCloudMessage } from "../../protocol/protocol.ts";
import { createLegion } from "../src/legion.ts";

test("every Jira-facing route rejects requests without a valid Forge Invocation Token", async (t) => {
  const legion = createLegion({ appId: "test-app" });
  await new Promise<void>((resolve) => legion.http.listen(0, "127.0.0.1", resolve));
  t.after(() => legion.close());
  const base = `http://127.0.0.1:${(legion.http.address() as AddressInfo).port}`;
  for (const path of ["/a2a/test-rig", "/a2a/simulation-server", "/a2a/computer", "/forge/agent-assignment", "/forge/machines", "/forge/self-check", "/forge/help-done", "/forge/panel", "/forge/job-check", "/forge/admin/pairing-code", "/forge/admin/overview", "/forge/admin/settings"]) {
    const response = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer not-a-real-token" },
      body: "{}",
    });
    assert.equal(response.status, 401, path);
  }
  assert.equal((await fetch(`${base}/healthz`)).status, 204);
});

test("bridge messages are validated before use", () => {
  assert.equal(parseBridgeMessage("not json"), undefined);
  const hello = (units: unknown[], protocol = 2) => JSON.stringify({ type: "hello", protocol, bridgeToken: "t", bridgeVersion: "1", units });
  const unit = (jobs: unknown) => ({ unitId: "u", classKey: "test-rig", label: "U", adapter: "sim", jobs });
  assert.equal(parseBridgeMessage(hello([{ unitId: 1 }])), undefined);
  assert.equal(parseBridgeMessage(hello([unit(undefined)])), undefined, "protocol 2 units must declare their jobs");
  assert.equal(parseBridgeMessage(hello([unit([{ id: "tap", label: "Tap", values: { n: { type: "integer", min: 9, max: 1 } } }])])), undefined);
  assert.equal(parseBridgeMessage(hello([unit([{ id: "tap", label: "Tap", values: { n: { type: "integer", run: "rm -rf /" } } }])]))?.type, "hello");
  assert.deepEqual(
    (parseBridgeMessage(hello([unit([{ id: "tap", label: "Tap", values: {}, extra: "dropped" }])])) as { units: Array<{ jobs: unknown }> }).units[0]?.jobs,
    [{ id: "tap", label: "Tap", values: {} }],
    "only the known fields of a job are kept",
  );
  // An old Bridge's hello is read only so the hub can answer "update"; its machines are never used.
  assert.deepEqual((parseBridgeMessage(hello([{ unitId: 1 }], 1)) as { units: unknown[] }).units, []);
  assert.equal(parseBridgeMessage(JSON.stringify({ type: "job-event", jobId: "j", event: { kind: "explode" } })), undefined);
  assert.equal(parseBridgeMessage(JSON.stringify({ type: "unit-status", unitId: "u", state: "offline" })), undefined);
  assert.deepEqual(parseBridgeMessage(JSON.stringify({ type: "job-event", jobId: "j", event: { kind: "done", summary: "ok" } })), {
    type: "job-event",
    jobId: "j",
    event: { kind: "done", summary: "ok" },
  });
  assert.equal(parseCloudMessage(JSON.stringify({ type: "job-start", jobId: "j", unitId: "u", request: { issueKey: "A-1" } })), undefined);
});
