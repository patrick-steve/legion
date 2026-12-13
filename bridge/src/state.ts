// What the Bridge remembers on this computer, in one folder:
//   ~/.legion-bridge/credential.json   who this computer is to Legion (0600)
//   ~/.legion-bridge/machines.json     the machines on this computer and their connectors
// LEGION_HOME points somewhere else (tests, several Bridges on one computer).
// Nothing here is ever sent to Legion except the machines' names, types and jobs.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { UnitSetup } from "./connector.ts";

export const stateDir = () => process.env.LEGION_HOME ?? join(homedir(), ".legion-bridge");
export const credentialPath = () => join(stateDir(), "credential.json");
const machinesPath = () => join(stateDir(), "machines.json");

export async function loadMachines(): Promise<UnitSetup[]> {
  try {
    const value = JSON.parse(await readFile(machinesPath(), "utf8")) as { machines?: UnitSetup[] };
    return Array.isArray(value.machines) ? value.machines : [];
  } catch {
    return [];
  }
}

export async function saveMachines(machines: UnitSetup[]): Promise<void> {
  await mkdir(stateDir(), { recursive: true });
  await writeFile(machinesPath(), JSON.stringify({ machines }, null, 2) + "\n");
}

/** The legion-bridge package folder (works from src/ in development and dist/ when installed). */
function packageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest) && /"name":\s*"legion-bridge"/.test(readFileSync(manifest, "utf8"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error("legion-bridge: can't find its own package folder");
    dir = parent;
  }
}

/** Connectors that ship with the Bridge: connectors/<name>/connector.json. */
export const builtinDir = () => join(packageRoot(), "connectors");

export function builtinConnectors(): string[] {
  try {
    return readdirSync(builtinDir()).filter((name) => existsSync(join(builtinDir(), name, "connector.json")));
  } catch {
    return [];
  }
}

export const builtinConnectorPath = (name: string) => join(builtinDir(), name, "connector.json");
