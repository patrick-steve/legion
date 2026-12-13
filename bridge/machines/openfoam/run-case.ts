// Runs one OpenFOAM lid-driven cavity job for Legion (through the shell adapter).
//   node bridge/machines/openfoam/run-case.ts               run the work item's case
//   node bridge/machines/openfoam/run-case.ts --self-check  run the reference case
// Environment: LEGION_* from the shell adapter; optional LEGION_FOAM_BASHRC and
// LEGION_FOAM_TEMPLATE to point at a different OpenFOAM install.
//
// If the solver blows up because the time step is too large, it asks the
// requester whether to retry with a safer one, and reruns. A refused case or a
// declined retry ends as "failed" (the server is fine); a crash that isn't the
// case's fault ends as "fault" (out of service + repair ticket).

import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  type CaseSettings,
  SolverLog,
  courant,
  describe,
  editCase,
  parseSettings,
  readRetryAnswer,
  readVectors,
  saferTimeSteps,
  velocityPng,
} from "./case.ts";

const BASHRC = process.env.LEGION_FOAM_BASHRC ?? "/usr/share/openfoam/etc/bashrc";
const TEMPLATE = process.env.LEGION_FOAM_TEMPLATE ?? "/usr/share/doc/openfoam-examples/examples/incompressible/icoFoam/cavity/cavity";
const MAX_ATTEMPTS = 3;

const say = (verb: string, text = "") => console.log(`@legion ${verb} ${text.replace(/\r?\n/g, "\\n")}`.trimEnd());
const round = (value: number) => Number(value.toPrecision(3));

const stdinLines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
async function ask(question: string): Promise<string> {
  say("ask", question);
  const next = await stdinLines.next();
  return next.done ? "" : next.value;
}

/** Runs an OpenFOAM command in the case folder; every output line goes to onLine and the log file. */
function foam(command: string, caseDir: string, onLine: (line: string) => void = () => {}): Promise<{ code: number; log: string[] }> {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", `source "${BASHRC}" >/dev/null 2>&1; exec ${command}`], { cwd: caseDir });
    const log: string[] = [];
    const take = (line: string) => {
      log.push(line);
      onLine(line);
    };
    createInterface({ input: child.stdout }).on("line", take);
    createInterface({ input: child.stderr }).on("line", take);
    child.once("error", (error) => {
      log.push(String(error));
      resolve({ code: -1, log });
    });
    child.once("close", (code) => resolve({ code: code ?? -1, log }));
  });
}

async function prepare(caseDir: string, settings: CaseSettings): Promise<void> {
  await rm(caseDir, { recursive: true, force: true });
  await cp(TEMPLATE, caseDir, { recursive: true });
  const paths = {
    blockMeshDict: join(caseDir, "system", "blockMeshDict"),
    controlDict: join(caseDir, "system", "controlDict"),
    transportProperties: join(caseDir, "constant", "transportProperties"),
    U: join(caseDir, "0", "U"),
  };
  const files = Object.fromEntries(
    await Promise.all(Object.entries(paths).map(async ([key, path]) => [key, await readFile(path, "utf8")])),
  ) as Record<keyof typeof paths, string>;
  const edited = editCase(files, settings);
  await Promise.all(Object.entries(paths).map(([key, path]) => writeFile(path, edited[key as keyof typeof paths])));
}

async function latestTimeDir(caseDir: string): Promise<string | undefined> {
  const times = (await readdir(caseDir)).filter((name) => /^[0-9.eE+-]+$/.test(name) && Number(name) > 0);
  return times.sort((a, b) => Number(a) - Number(b)).at(-1);
}

type Attempt = { kind: "ok"; log: SolverLog; seconds: number } | { kind: "diverged" | "crashed"; log: SolverLog; tail: string[] };

async function solve(caseDir: string, settings: CaseSettings, report: boolean): Promise<Attempt> {
  await prepare(caseDir, settings);
  const mesh = await foam("blockMesh", caseDir);
  if (mesh.code !== 0) return { kind: "crashed", log: new SolverLog(), tail: ["blockMesh failed:", ...mesh.log.slice(-15)] };

  const log = new SolverLog();
  let nextReport = 0.1;
  const started = Date.now();
  const run = await foam("icoFoam", caseDir, (line) => {
    log.line(line);
    const fraction = log.lastTime / settings.endTime;
    if (report && fraction >= nextReport && fraction < 1) {
      say("progress", `Solving: t = ${round(log.lastTime)} s of ${settings.endTime} s (${Math.round(fraction * 100)}%), Courant max ${round(log.courantMax)}`);
      while (nextReport <= fraction) nextReport += 0.1;
    }
  });
  if (run.code === 0) return { kind: "ok", log, seconds: (Date.now() - started) / 1000 };
  return { kind: log.diverged ? "diverged" : "crashed", log, tail: run.log.slice(-40) };
}

async function selfCheck(): Promise<void> {
  const work = await mkdtemp(join(tmpdir(), "legion-foam-check-"));
  try {
    const settings = parseSettings("") as { settings: CaseSettings };
    const result = await solve(join(work, "cavity"), settings.settings, false);
    if (result.kind !== "ok") {
      say("fault", `Reference case did not run: ${result.tail.filter(Boolean).slice(-3).join(" / ")}`);
      process.exitCode = 1;
      return;
    }
    say("done", `OpenFOAM ${result.log.version ?? ""} ran the reference cavity case in ${round(result.seconds)} s`.replace(/\s+/g, " "));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const issue = process.env.LEGION_ISSUE_KEY ?? "case";
  const work = process.env.LEGION_WORK_DIR ?? (await mkdtemp(join(tmpdir(), "legion-foam-")));
  const parsed = parseSettings(`${process.env.LEGION_SUMMARY ?? ""}\n${process.env.LEGION_DESCRIPTION ?? ""}`);
  if ("refusal" in parsed) {
    say("failed", parsed.refusal);
    return;
  }
  let settings = parsed.settings;
  const caseDir = join(work, "cavity");

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    say("progress", `${attempt === 1 ? "Case" : `Attempt ${attempt}`}: ${describe(settings)}.`);
    const result = await solve(caseDir, settings, true);

    if (result.kind === "ok") {
      const { log } = result;
      await writeFile(join(work, "residuals.csv"), log.csv());
      say("attach", "residuals.csv");
      const latest = await latestTimeDir(caseDir);
      if (latest) {
        const vectors = readVectors(await readFile(join(caseDir, latest, "U"), "utf8"));
        if (vectors.length === settings.nx * settings.ny) {
          await writeFile(join(work, "velocity.png"), velocityPng(vectors, settings.nx, settings.ny, settings.lidSpeed));
          say("attach", "velocity.png");
        }
      }
      const last = log.rows.at(-1);
      const residuals = last ? `final residuals Ux ${round(last.ux ?? 0)}, Uy ${round(last.uy ?? 0)}, p ${round(last.p ?? 0)}` : "";
      say(
        "done",
        `Ran to t = ${round(log.lastTime)} s in ${log.rows.length} time steps (${round(result.seconds)} s). ` +
          `Max Courant ${round(log.courantMax)}${residuals ? `, ${residuals}` : ""}. Velocity plot and residuals attached.`,
      );
      return;
    }

    await writeFile(join(work, `solver-log-attempt-${attempt}.txt`), result.tail.join("\n"));
    say("attach", `solver-log-attempt-${attempt}.txt`);

    if (result.kind === "crashed") {
      for (const line of result.tail.filter((line) => line.trim()).slice(-8)) say("detail", line.trim());
      say("fault", `The solver crashed without the case blowing up (Courant max ${round(result.log.courantMax)})`);
      return;
    }

    const blewUpAt = round(result.log.lastTime);
    const peak = Number.isFinite(result.log.courantMax) ? `${Math.round(result.log.courantMax)}` : "infinite";
    if (attempt === MAX_ATTEMPTS) {
      say("failed", `The solver blew up again at t = ${blewUpAt} s (Courant ${peak}) after ${MAX_ATTEMPTS} attempts.`);
      return;
    }
    const options = saferTimeSteps(settings);
    const answer = await ask(
      `The solver blew up at t = ${blewUpAt} s: the Courant number reached ${peak} (it must stay below 1). ` +
        `The time step of ${settings.deltaT} s is too large for the ${settings.nx}×${settings.ny} mesh. Retry with a smaller time step?\n` +
        `A: ${options.a} s (Courant ≈ ${round(courant(settings, options.a))}, faster)\n` +
        `B: ${options.b} s (Courant ≈ ${round(courant(settings, options.b))}, safest)\n` +
        `C: stop here`,
    );
    const deltaT = readRetryAnswer(answer, options);
    if (deltaT === undefined) {
      say("failed", `The solver blew up at t = ${blewUpAt} s (Courant ${peak}); not retried.`);
      return;
    }
    say("progress", `Retrying with a time step of ${deltaT} s.`);
    settings = { ...settings, deltaT };
  }
}

const run = process.argv.includes("--self-check") ? selfCheck() : main();
run
  .catch((error) => {
    say("fault", `Case runner error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  })
  .finally(() => process.stdin.destroy());
