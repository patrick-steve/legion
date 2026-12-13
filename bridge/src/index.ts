// Legion Bridge entry point.
//   node bridge/src/index.ts [setup.json] [--code K7Q-4MX] [--name "Lab PC"]
//
// setup.json lists the machines on this computer and their connectors:
//   { "units": [ { "unitId": "cfd-01", "classKey": "simulation-server",
//                  "label": "CFD Server 1", "connector": "connectors/openfoam.json" } ] }
// The first start needs a pairing code from Jira (Legion → Connect a machine).
// The Bridge swaps it for its own credential, saved next to the setup file in
// .legion-credential.json, so later starts need nothing.
// Optional: "cloudUrl" in the setup or LEGION_CLOUD_URL (default: Legion Cloud).
// Older setups with a hand-pasted "token" (or LEGION_BRIDGE_TOKEN) still work.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Bridge, type BridgeConfig } from "./bridge.ts";
import { DEFAULT_CLOUD_URL, loadCredential, pairWithCode, saveCredential } from "./pair.ts";

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: { code: { type: "string" }, name: { type: "string" } },
});
const path = positionals[0] ?? "bridge.config.json";
const setup = JSON.parse(readFileSync(path, "utf8")) as Partial<BridgeConfig>;
const baseDir = dirname(resolve(path));
const credentialFile = join(baseDir, ".legion-credential.json");

if (!Array.isArray(setup.units) || !setup.units.length) {
  console.error(`${path} lists no machines. Add at least one unit with its connector.`);
  process.exit(1);
}

const saved = await loadCredential(credentialFile);
const cloudUrl = process.env.LEGION_CLOUD_URL ?? setup.cloudUrl ?? saved?.cloudUrl ?? DEFAULT_CLOUD_URL;
let credential = process.env.LEGION_BRIDGE_TOKEN ?? setup.token ?? saved?.credential;
const code = flags.code ?? process.env.LEGION_PAIRING_CODE;

if (code) {
  try {
    const paired = await pairWithCode(cloudUrl, code, flags.name);
    credential = paired.credential;
    await saveCredential(credentialFile, { cloudUrl, credential, name: paired.name, pairedAt: new Date().toISOString() });
    console.log(`Paired with Legion as "${paired.name}". This computer will reconnect by itself from now on.`);
  } catch (error) {
    console.error(`Pairing failed: ${(error as Error).message}`);
    process.exit(1);
  }
}
if (!credential) {
  console.error(
    "This computer isn't connected to Legion yet.\n" +
      "In Jira, open Legion → Connect a machine to get a code, then start the Bridge with --code <code>.",
  );
  process.exit(1);
}

const config: BridgeConfig = { cloudUrl, token: credential, units: setup.units, baseDir };
const bridge = new Bridge(config, {
  log: { info: (message) => console.log(message), warn: (message) => console.warn(message) },
  onState: (state, detail) => {
    if (state === "rejected") {
      console.error(
        detail === "unknown pairing token"
          ? "Legion doesn't recognise this computer any more. Get a new code in Jira (Legion → Connect a machine) and start the Bridge with --code <code>."
          : `Legion turned this Bridge away: ${detail}`,
      );
      process.exit(2);
    }
  },
});
bridge.start();
process.on("SIGINT", () => {
  bridge.stop();
  process.exit(0);
});
