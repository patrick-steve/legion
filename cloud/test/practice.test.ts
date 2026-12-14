// The practice machine's connector: the built-in OpenFOAM connector, narrowed to Legion's limits.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { connectorFor } from "../../bridge/src/connector.ts";
import { PRACTICE_UNIT, practiceConnector } from "../src/practice.ts";

test("the practice server is the built-in OpenFOAM connector, narrowed and never widened", () => {
  const builtin = connectorFor({ unitId: "cfd-01", classKey: "simulation-server", label: "CFD", connector: "builtin:openfoam" });
  const practice = connectorFor({ ...PRACTICE_UNIT, connector: practiceConnector() });
  assert.deepEqual(practice.jobs.map((job) => job.id), builtin.jobs.map((job) => job.id));
  for (const [index, job] of practice.jobs.entries()) {
    for (const [key, spec] of Object.entries(job.values)) {
      const original = builtin.jobs[index]!.values[key]!;
      if (typeof original.max === "number") assert.ok((spec.max as number) <= original.max, `${key} max`);
      if (typeof original.min === "number") assert.ok((spec.min as number) >= original.min, `${key} min`);
    }
  }
  const values = practice.jobs[0]!.values;
  assert.deepEqual([values.mesh?.max, values.endTime?.max, values.deltaT?.min], [40, 2, 0.0005]);
  // The defaults still fit inside the narrower limits.
  for (const spec of Object.values(values)) {
    if (typeof spec.default !== "number") continue;
    assert.ok(spec.default >= (spec.min as number) && spec.default <= (spec.max as number));
  }
  // The commands point at the connector's real files, wherever Legion is installed.
  const script = practice.jobs[0]!.run!.command!.at(-1)!;
  assert.ok(existsSync(script), script);
  assert.ok(existsSync(practice.selfCheck!.command![1]!));
});
