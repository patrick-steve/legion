// Where this computer's power comes from: "mains", "battery", "none" (it has
// no battery, e.g. a desktop) or "unknown" (it doesn't say). Read fresh each
// time, so the machine can check that a person really plugged or unplugged it.
//
// LEGION_BENCHMARK_POWER_FILE names a file holding one of those words instead.
// Tests use it; so can an owner whose computer reports its power some other way.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const STATES = ["mains", "battery", "none", "unknown"];

const run = (file, args) => {
  try {
    return execFileSync(file, args, { encoding: "utf8", timeout: 15_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "";
  }
};

function windows() {
  const out = run("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "Add-Type -AssemblyName System.Windows.Forms; $s = [System.Windows.Forms.SystemInformation]::PowerStatus; \"$($s.PowerLineStatus) $($s.BatteryChargeStatus)\"",
  ]).trim();
  if (/NoSystemBattery/i.test(out)) return "none";
  if (/^Online/i.test(out)) return "mains";
  if (/^Offline/i.test(out)) return "battery";
  return "unknown";
}

function mac() {
  const out = run("pmset", ["-g", "batt"]);
  if (!out) return "unknown";
  if (!/InternalBattery/i.test(out)) return "none";
  if (/'AC Power'/i.test(out)) return "mains";
  if (/'Battery Power'/i.test(out)) return "battery";
  return "unknown";
}

function linux() {
  const root = "/sys/class/power_supply";
  if (!existsSync(root)) return "unknown";
  const read = (dir, file) => {
    try {
      return readFileSync(join(root, dir, file), "utf8").trim();
    } catch {
      return "";
    }
  };
  const supplies = readdirSync(root).map((dir) => ({ type: read(dir, "type"), online: read(dir, "online"), status: read(dir, "status") }));
  const batteries = supplies.filter((supply) => supply.type === "Battery");
  if (!batteries.length) return "none";
  const mains = supplies.filter((supply) => supply.type === "Mains");
  if (mains.some((supply) => supply.online === "1")) return "mains";
  if (mains.length) return "battery";
  if (batteries.some((battery) => battery.status === "Discharging")) return "battery";
  if (batteries.some((battery) => ["Charging", "Full", "Not charging"].includes(battery.status))) return "mains";
  return "unknown";
}

export function powerSource() {
  const file = process.env.LEGION_BENCHMARK_POWER_FILE;
  if (file) {
    const state = (() => {
      try {
        return readFileSync(file, "utf8").trim().toLowerCase();
      } catch {
        return "unknown";
      }
    })();
    return STATES.includes(state) ? state : "unknown";
  }
  if (process.platform === "win32") return windows();
  if (process.platform === "darwin") return mac();
  if (process.platform === "linux") return linux();
  return "unknown";
}
