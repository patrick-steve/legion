// The legion-bridge command, run as a person would run it, against a real Legion Cloud.

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createLegion } from "../src/legion.ts";

const CLI = fileURLToPath(new URL("../../bridge/src/cli.ts", import.meta.url));
const TENANT = "tenant-cli";

type Run = { code: number | null; out: string };
function run(args: string[], env: Record<string, string>): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.on("close", (code) => resolve({ code, out }));
  });
}

/** Starts the Bridge and resolves once it says its machines are online. */
function startUntilOnline(args: string[], env: Record<string, string>): Promise<{ child: ChildProcess; out: () => string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const timer = setTimeout(() => reject(new Error(`not online in time:\n${out}`)), 10_000);
    const onData = (chunk: Buffer) => {
      out += chunk;
      if (out.includes("Online:")) {
        clearTimeout(timer);
        resolve({ child, out: () => out });
      }
    };
    child.stdout!.on("data", onData);
    child.stderr!.on("data", onData);
    child.on("close", (code) => {
      clearTimeout(timer);
      reject(new Error(`exited ${code}:\n${out}`));
    });
  });
}

const stopChild = (child: ChildProcess) =>
  new Promise<void>((resolve) => {
    child.removeAllListeners("close");
    child.on("close", () => resolve());
    child.kill();
  });

test("a fresh computer joins with one command, remembers it, and lists its machines", async (t) => {
  const legion = createLegion({ appId: "test-app" });
  await new Promise<void>((resolve) => legion.http.listen(0, "127.0.0.1", resolve));
  const cloudUrl = `http://127.0.0.1:${(legion.http.address() as AddressInfo).port}`;
  const home = mkdtempSync(join(tmpdir(), "legion-home-"));
  t.after(() => {
    legion.close();
    rmSync(home, { recursive: true, force: true });
  });
  const env = { LEGION_HOME: home, LEGION_CLOUD_URL: cloudUrl };

  // Never paired, nothing added: plain instructions, not a stack trace.
  const fresh = await run([], env);
  assert.equal(fresh.code, 1);
  assert.match(fresh.out, /isn't connected to Legion yet\. In Jira, open Legion → Connect a machine/);

  // Put a machine on this computer from a connector file.
  const connectorFile = join(home, "press.json");
  writeFileSync(
    connectorFile,
    JSON.stringify({
      id: "press-tester",
      label: "Press tester",
      kind: "sim",
      jobs: [{ id: "press", label: "Press test", values: { presses: { type: "integer", unit: "presses", min: 1, max: 200, default: 50 } } }],
    }),
  );
  const added = await run(["add", connectorFile, "--type", "test-rig"], env);
  assert.equal(added.code, 0, added.out);
  assert.match(added.out, /Added press-01 \(Test Rig\), shown in Jira as "Press tester 1"/);
  assert.match(added.out, /Press test \(1–200 presses\)/);

  const duplicate = await run(["add", connectorFile, "--type", "test-rig", "--name", "press-01"], env);
  assert.match(duplicate.out, /already has a machine called press-01/);
  const badName = await run(["add", connectorFile, "--type", "test-rig", "--name", "Press 1!"], env);
  assert.match(badName.out, /can't be a machine name/);
  const badType = await run(["add", connectorFile, "--type", "toaster"], env);
  assert.match(badType.out, /Machine type must be one of: test-rig, simulation-server/);

  // Pair with the code from Jira; the machine comes online under the right site.
  legion.store.addPairingCode({ code: "K7Q4MX", tenantId: TENANT, label: "Lab PC", createdBy: null, expiresAt: new Date(Date.now() + 600_000) });
  const first = await startUntilOnline(["--code", "k7q-4mx"], env);
  assert.match(first.out(), /Paired with Legion as "Lab PC"/);
  assert.match(first.out(), /Online: press-01 as Test Rig\. Assign Test Rig a work item in Jira\./);
  assert.deepEqual(legion.store.unit(TENANT, "press-01")?.jobs.map((job) => job.id), ["press"]);
  await stopChild(first.child);

  // Later starts need no code.
  const again = await startUntilOnline([], env);
  assert.doesNotMatch(again.out(), /Paired/);
  await stopChild(again.child);

  const listed = await run(["list"], env);
  assert.match(listed.out, /Connected to Legion as "Lab PC"/);
  assert.match(listed.out, /press-01: Press tester 1 \(Test Rig\)/);

  const removed = await run(["remove", "press-01"], env);
  assert.match(removed.out, /Removed press-01 from this computer/);
  assert.match((await run(["list"], env)).out, /No machines on this computer yet/);
});
