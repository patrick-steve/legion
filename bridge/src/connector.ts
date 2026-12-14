// Loading connectors on the Bridge computer.
//
// A connector file describes one kind of machine through the interface it
// already has (see protocol/connector.ts for the jobs/values/limits part):
//
// {
//   "id": "openfoam-cavity",
//   "label": "OpenFOAM lid-driven cavity",
//   "kind": "command",                       // command | sim (tests) | serial (0.4)
//   "jobs": [
//     { "id": "cavity", "label": "Lid-driven cavity simulation",
//       "values": { "mesh": { "type": "integer", "label": "Mesh cells per side", "min": 5, "max": 200, "default": 20 } },
//       "run": { "command": ["${NODE}", "${CONNECTOR_DIR}/run-case.ts"] } }
//   ],
//   "selfCheck": { "command": ["node", "${CONNECTOR_DIR}/run-case.ts", "--self-check"] }
// }
//
// The limits in this file are the machine's ceiling. They live here, on the
// computer next to the machine, under its owner's control: nothing sent from
// Legion Cloud or Jira can raise them.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { type JobSpec, parseJobSpec } from "../../protocol/connector.ts";
import { builtinConnectorPath } from "./state.ts";

export type ConnectorJob = JobSpec & { run?: { command?: string[] } };

export type Connector = {
  id: string;
  label: string;
  kind: string;
  jobs: ConnectorJob[];
  selfCheck?: { command?: string[] };
  /** The machine type it suggests in Jira, e.g. "simulation-server" (optional). */
  machineType?: string;
  /** How to name a new machine: "pc" gives pc-01, and the label "PC" gives "PC 1" (optional). */
  unitPrefix?: string;
  unitLabel?: string;
  /** Folder the connector file was loaded from (for ${CONNECTOR_DIR}). */
  dir?: string;
};

/** How a unit is described in the Bridge's local setup. */
export type UnitSetup = {
  unitId: string;
  classKey: string;
  label: string;
  /** A connector file path (relative to the setup file), "builtin:<name>", or the connector itself. */
  connector?: string | Record<string, unknown>;
  /** Old style (before connectors): an adapter name plus its options, one job with no values. */
  adapter?: string;
  options?: Record<string, unknown>;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isArgv = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === "string");

/** Validates a connector; throws with a message its owner can act on. */
export function parseConnector(raw: unknown, where = "connector"): Connector {
  const fail = (why: string): never => {
    throw new Error(`${where}: ${why}`);
  };
  if (!isObject(raw)) return fail("must be a JSON object");
  if (typeof raw.id !== "string" || !raw.id) fail('needs an "id"');
  if (typeof raw.kind !== "string" || !raw.kind) fail('needs a "kind" (command, sim, serial)');
  if (!Array.isArray(raw.jobs) || !raw.jobs.length) fail('needs at least one job in "jobs"');
  const jobs: ConnectorJob[] = [];
  for (const [index, job] of (raw.jobs as unknown[]).entries()) {
    const spec = parseJobSpec(job);
    if (!spec) fail(`job ${index + 1} is not valid (it needs an id, a label and "values" with a type for each value; limits must make sense)`);
    if (jobs.some((existing) => existing.id === spec!.id)) fail(`two jobs are called "${spec!.id}"`);
    const run = (job as Record<string, unknown>).run;
    if (run !== undefined && !(isObject(run) && (run.command === undefined || isArgv(run.command))))
      fail(`job "${spec!.id}": "run.command" must be a list of strings`);
    jobs.push({ ...spec!, ...(run ? { run: run as ConnectorJob["run"] } : {}) });
  }
  const selfCheck = raw.selfCheck;
  if (selfCheck !== undefined && !(isObject(selfCheck) && (selfCheck.command === undefined || isArgv(selfCheck.command))))
    fail('"selfCheck.command" must be a list of strings');
  return {
    id: raw.id as string,
    label: typeof raw.label === "string" ? raw.label : (raw.id as string),
    kind: raw.kind as string,
    jobs,
    ...(selfCheck ? { selfCheck: selfCheck as Connector["selfCheck"] } : {}),
    ...(typeof raw.machineType === "string" ? { machineType: raw.machineType } : {}),
    ...(typeof raw.unitPrefix === "string" && /^[a-z][a-z0-9]{0,15}$/.test(raw.unitPrefix) ? { unitPrefix: raw.unitPrefix } : {}),
    ...(typeof raw.unitLabel === "string" && raw.unitLabel.trim() ? { unitLabel: raw.unitLabel.trim().slice(0, 40) } : {}),
  };
}

/** Reads a unit's connector: from a file, inline, or wrapped from the old adapter style. */
export function connectorFor(unit: UnitSetup, baseDir = process.cwd()): Connector {
  if (typeof unit.connector === "string") {
    const path = unit.connector.startsWith("builtin:")
      ? builtinConnectorPath(unit.connector.slice("builtin:".length))
      : resolve(baseDir, unit.connector);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      throw new Error(`${unit.unitId}: could not read connector ${path}: ${(error as Error).message}`);
    }
    return { ...parseConnector(raw, `${unit.unitId}: connector ${path}`), dir: dirname(path) };
  }
  if (unit.connector) return parseConnector(unit.connector, `${unit.unitId}: connector`);
  if (!unit.adapter) throw new Error(`${unit.unitId}: needs a connector`);
  // Old style: no declared values, so nothing can be passed to the machine but the ticket text.
  return { id: unit.adapter, label: unit.adapter, kind: unit.adapter, jobs: [{ id: "run", label: "Run", values: {} }] };
}

/**
 * Fills in a command: ${CONNECTOR_DIR} is the connector's folder, ${NODE} the
 * Node.js running the Bridge (so a script connector works under npx, with no PATH setup).
 */
export const expandCommand = (command: string[], connector: Connector) =>
  command.map((part) => part.replaceAll("${CONNECTOR_DIR}", connector.dir ?? ".").replaceAll("${NODE}", process.execPath));
