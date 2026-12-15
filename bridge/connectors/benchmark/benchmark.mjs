// The benchmark connector's tool: turns any computer into a Legion machine.
//
// Jobs (LEGION_JOB):
//   benchmark      SHA-256 hashing on N threads for N seconds; attaches the
//                  numbers (results.csv) and a chart (chart.png).
//   power-compare  the same on mains power, then asks a person to unplug the
//                  computer (a help request on their Jira board), CHECKS that it
//                  really is on battery now, and runs again. Reports the difference.
//   --self-check   hashes a known input and checks the answer and the threads.
//
// It talks to the Bridge with "@legion ..." lines (see bridge/src/shell.ts) and
// reads "done" on stdin when a person marks a help request Done.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { barChart } from "./chart.mjs";
import { powerSource } from "./power.mjs";

const BLOCK = 1024 * 1024; // each hash covers 1 MB
const REFERENCE = { input: "legion", sha256: "1614ceeec50a9336ebf690886caa747d6811c45d37086a3fa7b11c9e83926c6c" };


function say(verb, text = "") {
  console.log(`@legion ${verb} ${String(text).replace(/\n/g, "\\n")}`.trimEnd());
}

const threadsText = (count) => `${count} thread${count === 1 ? "" : "s"}`;
const rate = (value) => Math.round(value).toLocaleString("en-US");

/** Hashes on `threads` workers for `seconds`; returns MB/s for each second and overall. */
function measure(seconds, threads, label) {
  return new Promise((resolve, reject) => {
    const perSecond = new Array(seconds).fill(0);
    /** Whole seconds each worker has reported: only those count towards "so far". */
    const reported = new Array(threads).fill(0);
    let finished = 0;
    const every = Math.max(2, Math.ceil(seconds / 5)) * 1000;
    const timer = setInterval(() => {
      const complete = Math.min(...reported);
      const sofar = perSecond.slice(0, complete).reduce((sum, value) => sum + value, 0);
      if (complete && complete < seconds) say("progress", `${label}: ${complete} of ${seconds} s, ${rate(sofar / complete)} MB/s so far`);
    }, every);
    for (let index = 0; index < threads; index++) {
      const worker = new Worker(new URL(import.meta.url), { workerData: { seconds } });
      worker.on("message", (message) => {
        if (message.done) {
          if (++finished === threads) {
            clearInterval(timer);
            const total = perSecond.reduce((sum, value) => sum + value, 0);
            resolve({ perSecond, total, mbPerSecond: total / seconds });
          }
          return;
        }
        if (message.second < seconds) {
          perSecond[message.second] += message.count;
          reported[index] = message.second + 1;
        }
      });
      worker.on("error", (error) => {
        clearInterval(timer);
        reject(error);
      });
    }
  });
}

async function main() {
  if (process.argv.includes("--self-check")) return selfCheck();

  const unitLabel = process.env.LEGION_UNIT_LABEL ?? process.env.LEGION_UNIT ?? "this computer";
  const values = JSON.parse(readFileSync(process.env.LEGION_VALUES_FILE, "utf8"));
  const seconds = Number(values.seconds);
  const threads = Number(values.threads);
  const workDir = process.env.LEGION_WORK_DIR ?? ".";
  const cores = availableParallelism();
  const coresNote = threads > cores ? ` (it has ${cores} cores, so threads share them)` : "";
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();

  /**
   * Puts one step on a person's board and waits until it is Done. With `watch`
   * (returns what it saw, or null), the computer checks every 2 s meanwhile;
   * when it sees the step done it says so ("helped"), Legion closes the task,
   * and the go-ahead comes on stdin as for a person's Done.
   */
  const needHelp = async (step, watch) => {
    say("help", step);
    const reply = lines.next();
    if (watch) {
      let timer;
      const seen = new Promise((resolve) => {
        const check = () => {
          const text = watch();
          if (text) resolve(text);
          else timer = setTimeout(check, 2000);
        };
        timer = setTimeout(check, 2000);
      });
      const first = await Promise.race([reply.then(() => null), seen]);
      clearTimeout(timer);
      if (first) say("helped", first);
    }
    if ((await reply).done) throw new Error("The Bridge stopped waiting for the help request.");
  };

  try {
    if (process.env.LEGION_JOB === "power-compare") await powerCompare({ unitLabel, seconds, threads, coresNote, workDir, needHelp });
    else await benchmark({ unitLabel, seconds, threads, coresNote, workDir });
  } finally {
    // Stop listening for help replies, or the open pipe keeps the tool alive after it's done.
    process.stdin.destroy();
  }
}

async function benchmark({ unitLabel, seconds, threads, coresNote, workDir }) {
  say("progress", `Starting: SHA-256 hashing on ${threadsText(threads)} for ${seconds} s${coresNote}.`);
  const result = await measure(seconds, threads, "Hashing");
  writeFileSync(
    join(workDir, "results.csv"),
    ["second,mb_per_s", ...result.perSecond.map((value, index) => `${index + 1},${value}`)].join("\n") + "\n",
  );
  writeFileSync(
    join(workDir, "chart.png"),
    barChart({
      title: "SHA-256 speed, MB/s",
      subtitle: `${unitLabel} - ${threadsText(threads)} - ${seconds} s, one bar per second`,
      bars: result.perSecond.map((value, index) => ({ label: String(index + 1), value })),
    }),
  );
  say("attach", "results.csv");
  say("attach", "chart.png");
  say("done", `${rate(result.mbPerSecond)} MB/s on ${threadsText(threads)} over ${seconds} s (SHA-256, ${rate(result.total)} MB hashed)${coresNote}.`);
}

async function powerCompare({ unitLabel, seconds, threads, coresNote, workDir, needHelp }) {
  if (powerSource() === "none") {
    say("failed", `${unitLabel} has no battery, so there's nothing to compare. Run the Processor benchmark job instead.`);
    return;
  }

  /**
   * Gets the computer onto `target` power, asking a person when it isn't, and
   * checking afterwards that it really is. "checked": the computer confirms it.
   * "trusted": it doesn't report its power source, so the person's Done counts.
   */
  const ensure = async (target, instruction) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const state = powerSource();
      if (state === target) {
        if (attempt) say("progress", `Checked: ${unitLabel} is on ${target === "mains" ? "mains power" : "battery"} now.`);
        return "checked";
      }
      if (state === "unknown" && (attempt > 0 || target === "mains")) return "trusted";
      // A computer that reports its power source closes the task itself when it changes.
      const watch = state === "unknown" ? undefined : () => (powerSource() === target ? `it switched to ${target === "mains" ? "mains power" : "battery power"}` : null);
      await needHelp(attempt === 0 ? instruction : `It still reports ${state === "mains" ? "mains power" : "battery power"}. ${instruction}`, watch);
    }
    return "not-done";
  };

  const csv = ["power,second,mb_per_s"];
  if ((await ensure("mains", "Plug it into mains power for the first run.")) === "not-done") {
    say("failed", `${unitLabel} still runs on battery after 3 requests, so there's no mains result to compare against.`);
    return;
  }
  say("progress", `Run 1 of 2, on mains power: SHA-256 on ${threadsText(threads)} for ${seconds} s${coresNote}.`);
  const mains = await measure(seconds, threads, "Mains");
  mains.perSecond.forEach((value, index) => csv.push(`mains,${index + 1},${value}`));

  const unplugged = await ensure("battery", "Unplug its power cable, so the second run is on battery.");
  if (unplugged === "not-done") {
    writeFileSync(join(workDir, "results.csv"), csv.join("\n") + "\n");
    say("attach", "results.csv");
    say("failed", `${unitLabel} still reports mains power after 3 requests, so there's no battery result. The mains result (${rate(mains.mbPerSecond)} MB/s) is attached.`);
    return;
  }
  say("progress", `Run 2 of 2, on battery: SHA-256 on ${threadsText(threads)} for ${seconds} s.`);
  const battery = await measure(seconds, threads, "Battery");
  battery.perSecond.forEach((value, index) => csv.push(`battery,${index + 1},${value}`));

  writeFileSync(join(workDir, "results.csv"), csv.join("\n") + "\n");
  writeFileSync(
    join(workDir, "chart.png"),
    barChart({
      title: "Mains vs battery, MB/s",
      subtitle: `${unitLabel} - SHA-256 - ${threadsText(threads)} - ${seconds} s each`,
      bars: [
        { label: "Mains", value: mains.mbPerSecond, color: "#0c66e4" },
        { label: "Battery", value: battery.mbPerSecond, color: "#e56910" },
      ],
      width: 560,
    }),
  );
  say("attach", "results.csv");
  say("attach", "chart.png");

  const change = ((battery.mbPerSecond - mains.mbPerSecond) / mains.mbPerSecond) * 100;
  const verdict =
    Math.abs(change) < 3 ? "about the same speed" : change < 0 ? `${Math.round(-change)}% slower` : `${Math.round(change)}% faster`;
  const how =
    unplugged === "checked"
      ? "Power source checked by the computer before each run."
      : "This computer doesn't report its power source, so the person's Done was taken as the check.";
  say("done", `On mains: ${rate(mains.mbPerSecond)} MB/s. On battery: ${rate(battery.mbPerSecond)} MB/s, ${verdict}. ${how} It can go back on mains now.`);
}

async function selfCheck() {
  const digest = createHash("sha256").update(REFERENCE.input).digest("hex");
  if (digest !== REFERENCE.sha256) {
    console.log(`@legion failed SHA-256 gave a wrong answer (${digest.slice(0, 12)}…); this computer can't be trusted for benchmarks.`);
    process.exit(1);
  }
  const quick = await measure(1, 1, "Self-check");
  if (!(quick.total > 0)) {
    console.log("@legion failed A worker thread hashed nothing in 1 s.");
    process.exit(1);
  }
  console.log(`@legion done SHA-256 answers correctly; ${rate(quick.mbPerSecond)} MB/s on one thread; ${availableParallelism()} cores`);
}

// Last, so every helper above exists before the first line runs.
if (!isMainThread) {
  // A worker: hash for the given time, reporting how many MB it hashed in each second.
  const data = Buffer.alloc(BLOCK, 7);
  const start = performance.now();
  const end = start + workerData.seconds * 1000;
  let second = 0;
  let count = 0;
  for (let now = start; now < end; now = performance.now()) {
    createHash("sha256").update(data).digest();
    const at = Math.floor((performance.now() - start) / 1000);
    if (at !== second) {
      parentPort.postMessage({ second, count });
      second = at;
      count = 0;
    }
    count++;
  }
  if (second < workerData.seconds) parentPort.postMessage({ second, count });
  parentPort.postMessage({ done: true });
} else {
  await main();
}
