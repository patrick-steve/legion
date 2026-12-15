import assert from "node:assert/strict";
import { test } from "node:test";
import { inflateSync } from "node:zlib";
import { readFileSync } from "node:fs";
import {
  SolverLog,
  courant,
  editCase,
  niceFloor,
  parseSettings,
  readRetryAnswer,
  readVectors,
  saferTimeSteps,
  settingsFromValues,
  velocityPng,
  withinLimit,
} from "../connectors/openfoam/case.mjs";
import { checkValues, describeJob, parseJobSpec, refusalText } from "../../protocol/connector.ts";
import { connectorFor } from "../src/connector.ts";

const settingsOf = (text: string) => {
  const parsed = parseSettings(text);
  assert.ok("settings" in parsed, "refusal" in parsed ? parsed.refusal : "");
  return parsed.settings;
};

test("settings come from the work item text, with the tutorial's defaults", () => {
  assert.deepEqual(settingsOf("Lid-driven cavity please"), {
    template: "cavity",
    nx: 20,
    ny: 20,
    deltaT: 0.005,
    endTime: 0.5,
    lidSpeed: 1,
    nu: 0.01,
  });
  const fine = settingsOf("Case: cavity\nMesh: 80 x 80\nTime step: 0.005\nEnd time: 1\nLid speed: 2 m/s\nReynolds number: 400");
  assert.equal(fine.nx, 80);
  assert.equal(fine.deltaT, 0.005);
  assert.equal(fine.endTime, 1);
  assert.equal(fine.lidSpeed, 2);
  assert.ok(Math.abs(fine.nu - 0.0005) < 1e-12);
  assert.equal(settingsOf("cavity at Re 100, dt=1e-3").deltaT, 0.001);
});

test("only approved templates and limits run", () => {
  assert.deepEqual(parseSettings("Case: pitzDaily"), {
    refusal: '"pitzDaily" is not an approved case template on this server. Approved: cavity.',
  });
  const big = parseSettings("Mesh: 500\nReynolds: 10000");
  assert.ok("refusal" in big);
  assert.match(big.refusal, /mesh 500 \(allowed 5–200\)/);
  assert.match(big.refusal, /Reynolds number 10000 \(allowed 1–2000\)/);
});

test("the tutorial dictionaries are edited to the settings", () => {
  const settings = settingsOf("Mesh: 80\nTime step: 0.001\nEnd time: 1\nLid speed: 2\nRe: 1000");
  const edited = editCase(
    {
      blockMeshDict: "blocks\n(\n    hex (0 1 2 3 4 5 6 7) (20 20 1) simpleGrading (1 1 1)\n);",
      controlDict: "endTime         0.5;\n\ndeltaT          0.005;\n\nwriteControl    timeStep;\n\nwriteInterval   20;\n",
      transportProperties: "nu              0.01;\n",
      U: "boundaryField\n{\n    movingWall\n    {\n        type            fixedValue;\n        value           uniform (1 0 0);\n    }\n",
    },
    settings,
  );
  assert.match(edited.blockMeshDict, /\(80 80 1\) simpleGrading/);
  assert.match(edited.controlDict, /^deltaT\s+0\.001;$/m);
  assert.match(edited.controlDict, /^endTime\s+1;$/m);
  assert.match(edited.controlDict, /^writeControl\s+adjustableRunTime;$/m);
  assert.match(edited.controlDict, /^writeInterval\s+0\.25;$/m);
  assert.match(edited.transportProperties, /^nu\s+0\.0002;$/m);
  assert.match(edited.U, /uniform \(2 0 0\)/);
});

test("the solver log gives time, Courant and residuals; a crash past Courant 1 is a blow-up", () => {
  const log = new SolverLog();
  for (const line of [
    "|  \\\\    /   O peration     | Version:  v1912",
    "Time = 0.005",
    "Courant Number mean: 0 max: 0",
    "smoothSolver:  Solving for Ux, Initial residual = 1, Final residual = 8e-06, No Iterations 19",
    "smoothSolver:  Solving for Uy, Initial residual = 0, Final residual = 0, No Iterations 0",
    "DICPCG:  Solving for p, Initial residual = 1, Final residual = 0.05, No Iterations 35",
    "DICPCG:  Solving for p, Initial residual = 0.5, Final residual = 1e-07, No Iterations 34",
    "Time = 0.165",
    "Courant Number mean: 69.1879 max: 228.829",
  ])
    log.line(line);
  assert.equal(log.version, "v1912");
  const built = new SolverLog();
  built.line("Build  : OPENFOAM=1912 patch=200626"); // Ubuntu's build leaves the banner version blank
  assert.equal(built.version, "v1912");
  assert.equal(log.lastTime, 0.165);
  assert.equal(log.courantMax, 228.829);
  assert.ok(log.diverged);
  assert.equal(log.csv().split("\n")[1], "0.005,0,1,0,1");
});

test("safer time steps keep Courant below 1, and replies are read", () => {
  const settings = settingsOf("Mesh: 80\nTime step: 0.005\nEnd time: 1");
  assert.equal(courant(settings), 4);
  assert.deepEqual(saferTimeSteps(settings), { a: 0.001, b: 0.0005 });
  // A retry never offers a time step below the owner's lowest one.
  assert.deepEqual(saferTimeSteps(settings, { min: 0.0008, max: 0.1 }), { a: 0.001, b: 0.0008 });
  assert.equal(withinLimit(0.0002, { min: 0.0005, max: 0.1 }), false);
  assert.equal(withinLimit(0.0005, { min: 0.0005, max: 0.1 }), true);
  assert.equal(withinLimit(0.0002), true);
  assert.equal(niceFloor(0.00125), 0.001);
  assert.equal(niceFloor(0.0004), 0.0002);
  const options = { a: 0.001, b: 0.0005 };
  assert.equal(readRetryAnswer("A", options), 0.001);
  assert.equal(readRetryAnswer("b please", options), 0.0005);
  assert.equal(readRetryAnswer("**B**", options), 0.0005);
  assert.equal(readRetryAnswer("try 0.0002", options), 0.0002);
  assert.equal(readRetryAnswer("yes", options), 0.001);
  assert.equal(readRetryAnswer("C", options), undefined);
  assert.equal(readRetryAnswer("stop", options), undefined);
});

test("the velocity field becomes a PNG", () => {
  const field = "internalField   nonuniform List<vector> \n4\n(\n(0 0 0)\n(0.1 0 0)\n(0.5 0.2 0)\n(1 0 0)\n)\n;\n";
  const vectors = readVectors(field);
  assert.deepEqual(vectors, [[0, 0], [0.1, 0], [0.5, 0.2], [1, 0]]);
  const png = velocityPng(vectors, 2, 2, 1, 64);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(png.readUInt32BE(16), 64); // width
  assert.equal(png.readUInt32BE(20), 70); // height incl. the lid bar
  const idat = png.indexOf("IDAT");
  const length = png.readUInt32BE(idat - 4);
  assert.equal(inflateSync(png.subarray(idat + 4, idat + 4 + length)).length, (64 * 3 + 1) * 70);
  assert.throws(() => velocityPng(vectors, 3, 3, 1), /expected 9 cells/);
});


// --- the "openfoam" connector: values instead of ticket text ---------------------

test("the job's values set the case: mesh, Reynolds number, time step, end time", () => {
  const parsed = settingsFromValues({ mesh: 40, reynolds: 1000, deltaT: 0.001, endTime: 1 });
  assert.ok("settings" in parsed);
  assert.deepEqual(parsed.settings, { template: "cavity", nx: 40, ny: 40, deltaT: 0.001, endTime: 1, lidSpeed: 1, nu: 0.0001 });
  assert.equal(courant(parsed.settings), 0.4);
  const defaults = settingsFromValues({});
  assert.ok("settings" in defaults);
  assert.equal(defaults.settings.nx, 20);
  // The Bridge checks the limits first; the tool still refuses if run by hand with bad values.
  assert.deepEqual(settingsFromValues({ mesh: 1000 }), { refusal: "Outside what this server is approved to run: mesh 1000 (allowed 5–200)." });
});

test("the built-in openfoam connector loads, and says in one line what it will run", () => {
  const connector = connectorFor({ unitId: "cfd-01", classKey: "simulation-server", label: "CFD Server 1", connector: "builtin:openfoam" });
  assert.equal(connector.machineType, "simulation-server");
  const job = connector.jobs[0]!;
  assert.equal(job.id, "cavity");
  assert.equal(job.values.reynolds?.max, 2000);
  assert.equal(
    describeJob(job, checkValues(job, { reynolds: 1000 }).values),
    "run the lid-driven cavity flow at Reynolds number 1,000 on a 20 × 20 grid to t = 0.5 s, with a 0.005 s time step",
  );
  // A value the job's sentence leaves out is still named, so a person approving sees every value.
  assert.equal(
    describeJob({ ...job, summary: job.summary!.replace(", with a {deltaT} s time step", "") }, checkValues(job, { reynolds: 1000, deltaT: 0.1 }).values),
    "run the lid-driven cavity flow at Reynolds number 1,000 on a 20 × 20 grid to t = 0.5 s, with time step 0.1 s",
  );
  // The over-limit line a judge sees (the Bridge's own words).
  assert.equal(
    refusalText(checkValues(job, { mesh: 1000 }, "CFD Server 1"), "CFD Server 1"),
    "Refused: 1,000 cells per side is over CFD Server 1's limit (5–200), set by its owner. Nothing ran. Only the owner can raise it.",
  );
});

test("a yes/no value can pick the words of a job's sentence (the Smart Lamp's flash)", () => {
  const lamp = JSON.parse(readFileSync(new URL("../../examples/smart-lamp/rig/connector.json", import.meta.url), "utf8"));
  const job = parseJobSpec(lamp.jobs[0])!;
  assert.ok(job, "the Smart Lamp's job is valid");
  assert.equal(
    describeJob(job, checkValues(job, { toggles: 50, interval: 400, flash: true }).values),
    "flash the Smart Lamp's firmware, ask a person to press its pairing button, then toggle it 50 times, 400 ms apart, checking each with its camera",
  );
  assert.match(describeJob(job, checkValues(job, { flash: false }).values), /^keep the Smart Lamp's firmware, ask a person/);
});
