#!/usr/bin/env node
// legion-bridge: connect the machines on this computer to Legion (Jira).
//
//   npx legion-bridge                 pair (asks for the code from Jira) and bring the machines online
//   npx legion-bridge --code K7Q-4MX  same, with the code given
//   legion-bridge add <connector>     put a machine on this computer (a built-in name or a connector file)
//   legion-bridge list                what this computer is connected to, and its machines
//   legion-bridge remove <name>       take a machine off this computer
//
// Everything is remembered in ~/.legion-bridge (or LEGION_HOME). The owner
// never edits a config file or copies a secret.

import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { describeLimit } from "../../protocol/connector.ts";
import { BRIDGE_VERSION, Bridge } from "./bridge.ts";
import { type Connector, connectorFor, type UnitSetup } from "./connector.ts";
import { DEFAULT_CLOUD_URL, loadCredential, pairWithCode, saveCredential } from "./pair.ts";
import { builtinConnectors, credentialPath, loadMachines, saveMachines, stateDir } from "./state.ts";

/** Machine types in Jira (one assignable agent each). Jira approval takes over choosing these later. */
const MACHINE_TYPES: Record<string, string> = {
  "test-rig": "Test Rig",
  "simulation-server": "Simulation Server",
  computer: "Computer",
};
const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

const HELP = `legion-bridge ${BRIDGE_VERSION}: make the machines on this computer Jira assignees.

  legion-bridge [--code <code>] [--name <computer name>]
      Pair this computer with Legion (the code is in Jira: Legion → Connect a machine),
      then keep its machines online. Later starts need no code.
  legion-bridge add <connector> [--name <machine name>] [--type <machine type>] [--label <name in Jira>]
      Put a machine on this computer. <connector> is a built-in name or a connector file.
  legion-bridge list
      Show what this computer is connected to, its machines and the jobs each offers.
  legion-bridge remove <machine name>

Built-in connectors: ${builtinConnectors().join(", ") || "(none)"}
Machine types: ${Object.keys(MACHINE_TYPES).join(", ")}
Remembered in: ${stateDir()}`;

class Stop extends Error {}
const stop = (message: string): never => {
  throw new Stop(message);
};

const interactive = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);
async function ask(question: string, fallback?: string): Promise<string> {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await prompt.question(fallback ? `${question} [${fallback}] ` : `${question} `)).trim();
    return answer || fallback || "";
  } finally {
    prompt.close();
  }
}

const jobLines = (connector: Connector) =>
  connector.jobs.map((job) => {
    const values = Object.entries(job.values).map(([, spec]) => `${spec.label ?? ""} ${describeLimit(spec)}`.trim());
    return `    - ${job.label}${values.length ? ` (${values.join("; ")})` : ""}`;
  });

function loadConnector(reference: string): Connector {
  try {
    return connectorFor({ unitId: "this machine", classKey: "", label: "", connector: reference });
  } catch (error) {
    return stop((error as Error).message);
  }
}

// --- add -------------------------------------------------------------------
async function add(argument: string | undefined, flags: Record<string, string | undefined>) {
  const builtins = builtinConnectors();
  let choice = argument;
  if (!choice && interactive()) {
    console.log(`Built-in connectors: ${builtins.join(", ") || "(none)"}`);
    choice = await ask("Which connector? (a built-in name or a connector file)", builtins[0]);
  }
  if (!choice) return stop("Say which connector: legion-bridge add <built-in name or connector file>.");
  const reference = builtins.includes(choice) ? `builtin:${choice}` : resolve(choice);
  const connector = loadConnector(reference);

  const machines = await loadMachines();
  let type = flags.type ?? connector.machineType;
  if (!type && interactive()) type = await ask(`Machine type (${Object.keys(MACHINE_TYPES).join(", ")})?`);
  if (!type || !(type in MACHINE_TYPES))
    return stop(`Machine type must be one of: ${Object.keys(MACHINE_TYPES).join(", ")} (--type).`);

  const prefix = connector.unitPrefix ?? (connector.id.split(/[^a-z0-9]/i)[0]!.toLowerCase().slice(0, 24) || "machine");
  let number = 1;
  while (machines.some((machine) => machine.unitId === `${prefix}-${String(number).padStart(2, "0")}`)) number++;
  const suggested = `${prefix}-${String(number).padStart(2, "0")}`;
  let name = flags.name ?? (interactive() ? await ask("Machine name (short, used in Jira)?", suggested) : suggested);
  name = name.toLowerCase();
  if (!NAME.test(name)) return stop(`"${name}" can't be a machine name: use lower-case letters, digits and dashes, like cfd-01.`);
  if (machines.some((machine) => machine.unitId === name)) return stop(`This computer already has a machine called ${name}.`);
  const label = flags.label ?? `${connector.unitLabel ?? connector.label} ${number}`;

  machines.push({ unitId: name, classKey: type, label, connector: reference });
  await saveMachines(machines);
  console.log(`Added ${name} (${MACHINE_TYPES[type]}), shown in Jira as "${label}". Jobs:`);
  for (const line of jobLines(connector)) console.log(line);
  console.log("Start (or restart) legion-bridge to bring it online.");
}

// --- list / remove ---------------------------------------------------------
async function list() {
  const credential = await loadCredential(credentialPath());
  console.log(
    credential
      ? `Connected to Legion as "${credential.name}" (${credential.cloudUrl}), since ${credential.pairedAt.slice(0, 10)}.`
      : "Not connected to Legion yet. Run legion-bridge --code <code from Jira>.",
  );
  const machines = await loadMachines();
  if (!machines.length) {
    console.log("No machines on this computer yet. Add one: legion-bridge add <connector>.");
    return;
  }
  for (const machine of machines) {
    console.log(`\n${machine.unitId}: ${machine.label} (${MACHINE_TYPES[machine.classKey] ?? machine.classKey})`);
    try {
      const connector = connectorFor(machine);
      console.log(`  connector: ${connector.label}`);
      for (const line of jobLines(connector)) console.log(line);
    } catch (error) {
      console.log(`  problem: ${(error as Error).message}`);
    }
  }
}

async function remove(name: string | undefined) {
  if (!name) return stop("Say which machine: legion-bridge remove <machine name>.");
  const machines = await loadMachines();
  if (!machines.some((machine) => machine.unitId === name)) return stop(`This computer has no machine called ${name}.`);
  await saveMachines(machines.filter((machine) => machine.unitId !== name));
  console.log(`Removed ${name} from this computer. Its history stays in Jira.`);
}

/** "Online: press-01, press-02 as Test Rig. Assign Test Rig a work item in Jira." (the assignee's exact name) */
function onlineLine(all: UnitSetup[], pending: string[] = []): string {
  const waiting = all.filter((unit) => pending.includes(unit.unitId));
  const units = all.filter((unit) => !pending.includes(unit.unitId));
  const approval = waiting.length
    ? `${waiting.map((unit) => unit.unitId).join(", ")} ${waiting.length === 1 ? "is" : "are"} connected and waiting for a Jira admin to approve ${waiting.length === 1 ? "it" : "them"} (Jira: ⚙ Settings → Marketplace apps → Legion machines). Until then ${waiting.length === 1 ? "it takes" : "they take"} no work.`
    : "";
  if (!units.length) return approval;
  const byType = new Map<string, string[]>();
  for (const unit of units) {
    const type = MACHINE_TYPES[unit.classKey] ?? unit.classKey;
    byType.set(type, [...(byType.get(type) ?? []), unit.unitId]);
  }
  const groups = [...byType].map(([type, names]) => `${names.join(", ")} as ${type}`).join("; ");
  const types = [...byType.keys()];
  const whom = types.length === 1 ? types[0] : `${types.slice(0, -1).join(", ")} or ${types.at(-1)}`;
  return `Online: ${groups}. Assign ${whom} a work item in Jira.${approval ? ` ${approval}` : ""}`;
}

// --- start (pair if needed, then run) --------------------------------------
async function start(flags: Record<string, string | undefined>) {
  const saved = await loadCredential(credentialPath());
  const cloudUrl = process.env.LEGION_CLOUD_URL ?? saved?.cloudUrl ?? DEFAULT_CLOUD_URL;
  let credential = saved?.credential;
  let code = flags.code ?? process.env.LEGION_PAIRING_CODE;
  if (!code && !credential && interactive())
    code = await ask("Pairing code from Jira (Legion → Connect a machine):");
  if (code) {
    let paired: { credential: string; name: string };
    try {
      paired = await pairWithCode(cloudUrl, code, flags.name);
    } catch (error) {
      return stop(`Pairing failed: ${(error as Error).message}`);
    }
    credential = paired.credential;
    await saveCredential(credentialPath(), { cloudUrl, credential, name: paired.name, pairedAt: new Date().toISOString() });
    console.log(`Paired with Legion as "${paired.name}". This computer reconnects by itself from now on.`);
  }
  if (!credential)
    return stop("This computer isn't connected to Legion yet. In Jira, open Legion → Connect a machine for a code, then run legion-bridge --code <code>.");

  if (!(await loadMachines()).length) {
    if (!interactive()) return stop("No machines on this computer yet. Add one: legion-bridge add <connector>, then start legion-bridge again.");
    console.log("No machines on this computer yet. Let's add one.");
    await add(undefined, {});
  }
  const units: UnitSetup[] = await loadMachines();

  let bridge: Bridge;
  try {
    bridge = new Bridge(
      { cloudUrl, token: credential, units },
      {
        log: { info: (message) => console.log(message), warn: (message) => console.warn(message) },
        onState: (state, detail, pending = []) => {
          if (state === "connected") console.log(`${onlineLine(units, pending)} Ctrl+C stops.`);
          if (state === "rejected") {
            console.error(
              detail === "unknown pairing token"
                ? "Legion doesn't recognise this computer any more. Get a new code in Jira (Legion → Connect a machine) and run legion-bridge --code <code>."
                : `Legion turned this Bridge away: ${detail}`,
            );
            process.exit(2);
          }
        },
      },
    );
  } catch (error) {
    return stop((error as Error).message);
  }
  bridge.start();
  const shutdown = () => {
    bridge.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

// --- main ------------------------------------------------------------------
if (typeof WebSocket === "undefined") {
  console.error(`legion-bridge needs Node.js 22 or later (this is ${process.version}). Get it from nodejs.org, then run the same command again.`);
  process.exit(1);
}
const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    code: { type: "string" },
    name: { type: "string" },
    type: { type: "string" },
    label: { type: "string" },
    help: { type: "boolean", short: "h" },
    version: { type: "boolean", short: "v" },
  },
});
const [command, argument] = positionals;
const stringFlags = flags as Record<string, string | undefined>;
try {
  if (flags.help || command === "help") console.log(HELP);
  else if (flags.version) console.log(BRIDGE_VERSION);
  else if (command === "add") await add(argument, stringFlags);
  else if (command === "list") await list();
  else if (command === "remove") await remove(argument);
  else if (command === undefined || command === "start") await start(stringFlags);
  else stop(`Unknown command "${command}".\n\n${HELP}`);
} catch (error) {
  if (!(error instanceof Stop)) throw error;
  console.error(error.message);
  process.exit(1);
}
