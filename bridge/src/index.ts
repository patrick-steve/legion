// Legion Bridge entry point.
//   node bridge/src/index.ts [path/to/bridge.config.json]
// Config: { "cloudUrl": "https://...", "token": "lb_...", "units": [
//   { "unitId": "rig-01", "classKey": "test-rig", "label": "Test rig 1", "adapter": "sim" } ] }
// LEGION_BRIDGE_TOKEN overrides the token in the file.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Bridge, type BridgeConfig } from "./bridge.ts";

const path = process.argv[2] ?? "bridge.config.json";
const config = JSON.parse(readFileSync(path, "utf8")) as BridgeConfig;
// Connector files named in the setup are read relative to the setup file.
config.baseDir ??= dirname(resolve(path));
if (process.env.LEGION_BRIDGE_TOKEN) config.token = process.env.LEGION_BRIDGE_TOKEN;
if (!config.cloudUrl || !config.token || !Array.isArray(config.units) || !config.units.length) {
  console.error(`${path} needs cloudUrl, token and at least one unit`);
  process.exit(1);
}
const bridge = new Bridge(config, {
  log: { info: (message) => console.log(message), warn: (message) => console.warn(message) },
  onState: (state, detail) => {
    if (state === "rejected") {
      console.error(`Legion Cloud rejected this bridge: ${detail}`);
      process.exit(2);
    }
  },
});
bridge.start();
process.on("SIGINT", () => {
  bridge.stop();
  process.exit(0);
});
