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
  for (const path of ["/a2a/test-rig", "/a2a/simulation-server", "/forge/agent-assignment", "/forge/machines", "/forge/self-check", "/forge/admin/pair-bridge", "/forge/admin/overview", "/forge/admin/settings"]) {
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
  assert.equal(parseBridgeMessage(JSON.stringify({ type: "hello", protocol: 1, bridgeToken: "t", bridgeVersion: "1", units: [{ unitId: 1 }] })), undefined);
  assert.equal(parseBridgeMessage(JSON.stringify({ type: "job-event", jobId: "j", event: { kind: "explode" } })), undefined);
  assert.equal(parseBridgeMessage(JSON.stringify({ type: "unit-status", unitId: "u", state: "offline" })), undefined);
  assert.deepEqual(parseBridgeMessage(JSON.stringify({ type: "job-event", jobId: "j", event: { kind: "done", summary: "ok" } })), {
    type: "job-event",
    jobId: "j",
    event: { kind: "done", summary: "ok" },
  });
  assert.equal(parseCloudMessage(JSON.stringify({ type: "job-start", jobId: "j", unitId: "u", request: { issueKey: "A-1" } })), undefined);
});
