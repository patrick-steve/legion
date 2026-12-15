import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { JobEvent } from "../../protocol/protocol.ts";
import { CanceledError, type JobContext } from "../src/adapter.ts";
import { createShellAdapter, parseLine } from "../src/shell.ts";

const tool = fileURLToPath(new URL("./fixtures/tool.mjs", import.meta.url));
const adapter = createShellAdapter({ command: [process.execPath, tool], selfCheck: [process.execPath, "-e", "console.log('@legion done all good')"] });

function context(answers: string[] = [], abort = new AbortController()) {
  const events: JobEvent[] = [];
  const asked: string[] = [];
  const helped: string[] = [];
  const ctx: JobContext = {
    emit: (event) => events.push(event),
    ask: async (question) => {
      asked.push(question);
      return answers.shift() ?? "";
    },
    needsHelp: async (step) => {
      helped.push(step);
    },
    signal: abort.signal,
  };
  return { ctx, events, asked, helped, abort };
}
const request = (summary: string, values: Record<string, string | number | boolean> = {}) => ({
  issueKey: "SIM-1",
  summary,
  description: "",
  job: "run",
  values,
});

test("parseLine reads @legion lines only", () => {
  assert.deepEqual(parseLine("@legion progress 50%"), { verb: "progress", rest: "50%" });
  assert.equal(parseLine("plain output"), undefined);
});

test("shell adapter: progress, a question answered on stdin, attachments, done", async () => {
  const { ctx, events, asked } = context(["B"]);
  const outcome = await adapter.run(request("happy"), ctx);
  assert.deepEqual(outcome, { kind: "done", summary: "Used B" });
  assert.deepEqual(asked, ["Pick one:\nA or B"]);
  assert.deepEqual(events[0], { kind: "progress", text: "Working on SIM-1" });
  const csv = events.find((event) => event.kind === "artifact" && event.name === "SIM-1-out.csv");
  assert.deepEqual(csv, { kind: "artifact", name: "SIM-1-out.csv", mediaType: "text/csv", text: "answer\nB\n" });
  const png = events.find((event) => event.kind === "artifact" && event.name === "SIM-1-pic.png");
  assert.equal(png?.kind === "artifact" && png.mediaType, "image/png");
  assert.equal(png?.kind === "artifact" && png.base64, Buffer.from([137, 80, 78, 71]).toString("base64"));
});

test("shell adapter: failed keeps its detail; a crash is a fault with the log tail", async () => {
  assert.deepEqual(await adapter.run(request("failed"), context().ctx), {
    kind: "failed",
    reason: "Settings refused",
    detail: "first line",
  });
  const crash = await adapter.run(request("crash"), context().ctx);
  assert.equal(crash.kind, "fault");
  assert.match(crash.kind === "fault" ? crash.reason : "", /exited with code 3/);
  assert.match(crash.kind === "fault" ? (crash.detail ?? "") : "", /Segmentation fault/);
  assert.deepEqual(await adapter.run(request("quiet"), context().ctx), { kind: "done", summary: "Finished." });
});

test("shell adapter: a help request waits for the person, then the tool carries on", async () => {
  const { ctx, helped } = context();
  const outcome = await adapter.run(request("help"), ctx);
  assert.deepEqual(helped, ["Plug the v2.3 lamp into the test slot"]);
  assert.deepEqual(outcome, { kind: "done", summary: 'carried on after "done"' });
});

test("shell adapter: cancel stops the tool", async () => {
  const { ctx, events, abort } = context();
  const running = adapter.run(request("hang"), ctx);
  while (!events.length) await new Promise((resolve) => setTimeout(resolve, 20));
  abort.abort();
  await assert.rejects(running, CanceledError);
});

test("shell adapter: self-check uses the exit code and last line", async () => {
  assert.deepEqual(await adapter.selfCheck(), { passed: true, detail: "all good" });
  const failing = createShellAdapter({ command: ["x"], selfCheck: [process.execPath, "-e", "console.log('disk full'); process.exit(1)"] });
  assert.deepEqual(await failing.selfCheck(), { passed: false, detail: "disk full" });
});

test("shell adapter: the job and its checked values reach the tool as LEGION_JOB, LEGION_VALUE_* and values.json", async () => {
  const outcome = await adapter.run(request("values", { deltaT: 0.005, mesh: 80, fast: true }), context().ctx);
  assert.deepEqual(outcome, { kind: "done", summary: 'job=run deltaT=0.005 file={"deltaT":0.005,"mesh":80,"fast":true}' });
});

test("shell adapter: the job's limits reach the tool as LEGION_LIMITS_FILE, so a mid-run change can stay inside them", async () => {
  const limited = createShellAdapter({
    jobs: {
      cavity: [process.execPath, "-e", "const fs=require('node:fs');console.log('@legion done '+fs.readFileSync(process.env.LEGION_LIMITS_FILE,'utf8').replace(/\\s+/g,''))"],
    },
    limits: { cavity: { deltaT: { type: "number", label: "Time step", min: 0.0005, max: 0.1 }, fast: { type: "boolean", label: "Fast" } } },
  });
  assert.deepEqual(await limited.run({ ...request("x"), job: "cavity" }, context().ctx), {
    kind: "done",
    summary: '{"deltaT":{"min":0.0005,"max":0.1},"fast":{}}',
  });
});

test("shell adapter: each job runs its own command from the connector", async () => {
  const perJob = createShellAdapter({
    jobs: {
      hello: [process.execPath, "-e", "console.log('@legion done said hello')"],
      bye: [process.execPath, "-e", "console.log('@legion done said bye')"],
    },
  });
  assert.deepEqual(await perJob.run({ ...request("x"), job: "bye" }, context().ctx), { kind: "done", summary: "said bye" });
  assert.deepEqual(await perJob.run({ ...request("x"), job: "other" }, context().ctx), {
    kind: "failed",
    reason: 'This machine has no command for the job "other".',
  });
});

test("the Bridge reports the version it was published as", async () => {
  const { readFileSync } = await import("node:fs");
  const { BRIDGE_VERSION } = await import("../src/bridge.ts");
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(BRIDGE_VERSION, pkg.version);
});
