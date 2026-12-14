// Approval of new machines: the narrowing rules, the wording, and the upgrade of an existing database.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkValues, type JobSpec, narrowJobs, parseJobSpec, refusalText } from "../../protocol/connector.ts";
import { problemKey, Store } from "../src/store.ts";

const CAVITY: JobSpec = {
  id: "cavity",
  label: "Cavity",
  values: {
    mesh: { type: "integer", label: "Mesh", unit: "cells per side", min: 5, max: 200, default: 20 },
    endTime: { type: "number", label: "End time", unit: "s", min: 0.01, max: 10, default: 0.5 },
  },
};
const BENCH: JobSpec = { id: "bench", label: "Benchmark", values: {} };

test("narrowing keeps only approved jobs, takes the narrower limit, and moves a default inside it", () => {
  const [cavity, ...rest] = narrowJobs([CAVITY, BENCH], { jobs: { cavity: { mesh: { min: 30, max: 500 }, endTime: { max: 2 } } } });
  assert.equal(rest.length, 0, "a job the admin didn't allow is gone");
  assert.deepEqual([cavity!.values.mesh!.min, cavity!.values.mesh!.max, cavity!.values.mesh!.default], [30, 200, 30]);
  assert.deepEqual(cavity!.values.mesh!.narrowed, { min: true }, "500 is wider than the owner's 200, so the owner's limit stands");
  assert.deepEqual([cavity!.values.endTime!.max, cavity!.values.endTime!.narrowed], [2, { max: true }]);
  assert.deepEqual(narrowJobs([CAVITY], undefined), [CAVITY], "no scope (approved before approval existed): the owner's limits");
});

test("a refusal names who set each limit it breaks", () => {
  const [cavity] = narrowJobs([CAVITY], { jobs: { cavity: { endTime: { max: 2 } } } });
  const both = checkValues(cavity!, { mesh: 300, endTime: 5 }, "CFD Server 9");
  assert.equal(
    refusalText(both, "CFD Server 9"),
    "Refused: 300 cells per side is over CFD Server 9's limit (5–200), set by its owner; End time 5 s is over CFD Server 9's limit (0.01–2 s), set by your Jira admin. Nothing ran. Only the owner can raise it. A Jira admin can change it on Legion's admin page.",
  );
  const owner = checkValues(CAVITY, { mesh: 300 }, "CFD Server 9");
  assert.equal(refusalText(owner, "CFD Server 9"), "Refused: 300 cells per side is over CFD Server 9's limit (5–200), set by its owner. Nothing ran. Only the owner can raise it.");
});

test("a Bridge can't claim a limit was set by a Jira admin", () => {
  const parsed = parseJobSpec({ ...CAVITY, values: { mesh: { ...CAVITY.values.mesh, narrowed: { max: true } } } });
  assert.equal(parsed?.values.mesh?.narrowed, undefined);
});

test("upgrading a database: machines connected before approval existed stay approved; new ones wait", () => {
  const path = join(mkdtempSync(join(tmpdir(), "legion-db-")), "legion.db");
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE units (tenant_id TEXT NOT NULL, unit_id TEXT NOT NULL, class_key TEXT NOT NULL, label TEXT NOT NULL,
    adapter TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'ready', reason TEXT, connector TEXT, jobs TEXT, PRIMARY KEY (tenant_id, unit_id));
    CREATE TABLE bridges (token TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, label TEXT NOT NULL, created_at TEXT NOT NULL);`);
  old.prepare("INSERT INTO units (tenant_id, unit_id, class_key, label, adapter, jobs) VALUES ('t1', 'cfd-01', 'simulation-server', 'CFD Server 1', 'command', ?)").run(JSON.stringify([CAVITY]));
  old.close();

  const store = new Store(path);
  assert.deepEqual(store.units("t1").map((unit) => [unit.unitId, unit.approved]), [["cfd-01", true]]);
  store.addBridge("lb_vm", "t1", "Legion VM");
  // The computer it already ran on reconnects: it keeps its approval and adopts that computer.
  const vm = store.bridge("lb_vm")!;
  assert.deepEqual(store.registerUnits("t1", [{ unitId: "cfd-01", classKey: "simulation-server", label: "CFD Server 1", adapter: "command", jobs: [CAVITY] }], vm), []);
  assert.equal(store.unitComputer("t1", "cfd-01"), "Legion VM");
  // A machine it hasn't seen before waits.
  assert.deepEqual(store.registerUnits("t1", [{ unitId: "cfd-03", classKey: "simulation-server", label: "CFD Server 3", adapter: "command", jobs: [CAVITY] }], vm), ["cfd-03"]);
  store.close();
  // Opening it again changes nothing.
  const reopened = new Store(path);
  assert.deepEqual(reopened.units("t1").map((unit) => unit.unitId), ["cfd-01"]);
  assert.deepEqual(reopened.pendingUnits("t1").map((unit) => unit.unitId), ["cfd-03"]);
  reopened.close();
});

test("the same problem: words matter, case and numbers don't", () => {
  assert.equal(problemKey("Froze on toggle 12."), problemKey("froze on toggle 7"));
  assert.equal(problemKey("Courant number 6.87 is too high"), problemKey("Courant number 12,5 is too high"));
  assert.notEqual(problemKey("Motor stalled"), problemKey("Motor overheated"));
});

test("when the run data's format changes, every past run is written again", () => {
  const path = join(mkdtempSync(join(tmpdir(), "legion-format-")), "legion.db");
  const first = new Store(path);
  first.createRun({
    id: "r1", tenantId: "t", taskId: "task-1", issueKey: "PLAT-1", classKey: "test-rig", unitId: "rig-01", requestedBy: null, viaAgent: null,
    invocationType: "ISSUE_ASSIGNMENT", startedAt: "2026-12-01T09:00:00.000Z", endedAt: "2026-12-01T09:01:00.000Z", outcome: "completed", summary: null, repairIssueKey: null,
  });
  first.markIndexed("t", "PLAT-1", ["r1"]);
  assert.deepEqual(first.unindexedIssues("t"), []);
  new DatabaseSync(path).exec("UPDATE meta SET value = '1' WHERE key = 'run-data-format'");
  assert.deepEqual(new Store(path).unindexedIssues("t"), ["PLAT-1"], "an older format is written again");
  const again = new Store(path);
  again.markIndexed("t", "PLAT-1", ["r1"]);
  assert.deepEqual(new Store(path).unindexedIssues("t"), [], "only once");
});
