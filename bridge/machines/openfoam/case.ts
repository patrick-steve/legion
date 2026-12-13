// The OpenFOAM lid-driven cavity, as the one approved case template for a
// Legion simulation server. Pure logic (no processes), so it can be tested
// without OpenFOAM: read the settings from a work item, edit the case files,
// read the solver log, suggest a safer time step, draw the velocity field.

import { crc32, deflateSync } from "node:zlib";

export const APPROVED_TEMPLATES = ["cavity"] as const;
const CAVITY_SIZE = 0.1; // m, side of the square cavity in the tutorial
const TUTORIAL_NU = 0.01; // m²/s in the tutorial's transportProperties

/** What this server is approved to run (the machine's scope). */
export const LIMITS = {
  mesh: [5, 200],
  deltaT: [1e-5, 0.1],
  endTime: [0.01, 10],
  lidSpeed: [0.01, 10],
  reynolds: [1, 2000], // icoFoam is a laminar solver
} as const;

export type CaseSettings = {
  template: string;
  nx: number;
  ny: number;
  deltaT: number;
  endTime: number;
  lidSpeed: number;
  nu: number;
};

const NUMBER = "([0-9]*\\.?[0-9]+(?:[eE][-+]?[0-9]+)?)";
const find = (text: string, pattern: string, flags = "i"): number | undefined => {
  const match = new RegExp(pattern, flags).exec(text);
  return match ? Number(match[1]) : undefined;
};

export const reynolds = (settings: CaseSettings) => (settings.lidSpeed * CAVITY_SIZE) / settings.nu;
export const courant = (settings: Pick<CaseSettings, "lidSpeed" | "deltaT" | "nx" | "ny">, deltaT = settings.deltaT) =>
  (settings.lidSpeed * deltaT) / (CAVITY_SIZE / Math.max(settings.nx, settings.ny));

/** Reads case settings from work item text, or explains why it can't run here. */
export function parseSettings(text: string): { settings: CaseSettings } | { refusal: string } {
  const named = /\bcase\s*[:=]\s*([A-Za-z][\w-]*)/i.exec(text)?.[1];
  const template = named?.toLowerCase() ?? "cavity";
  if (!(APPROVED_TEMPLATES as readonly string[]).includes(template))
    return {
      refusal: `"${named}" is not an approved case template on this server. Approved: ${APPROVED_TEMPLATES.join(", ")}.`,
    };

  const mesh = new RegExp(`\\bmesh\\s*[:=]?\\s*(\\d+)(?:\\s*[x×]\\s*(\\d+))?`, "i").exec(text);
  const nx = mesh ? Number(mesh[1]) : 20;
  const ny = mesh?.[2] ? Number(mesh[2]) : nx;
  const deltaT = find(text, `\\b(?:time\\s*step|delta\\s*t|dt)\\s*[:=]?\\s*${NUMBER}`) ?? 0.005;
  const endTime = find(text, `\\bend\\s*time\\s*[:=]?\\s*${NUMBER}`) ?? 0.5;
  const lidSpeed = find(text, `\\blid\\s*(?:speed|velocity)\\s*[:=]?\\s*${NUMBER}`) ?? 1;
  const re = find(text, `\\breynolds(?:\\s*number)?\\s*[:=]?\\s*${NUMBER}`) ?? find(text, `\\bRe\\s*[:=]?\\s*${NUMBER}`, "");
  const nu = re ? (lidSpeed * CAVITY_SIZE) / re : TUTORIAL_NU;
  const settings: CaseSettings = { template, nx, ny, deltaT, endTime, lidSpeed, nu };

  const outside: string[] = [];
  const check = (name: string, value: number, [low, high]: readonly [number, number], unit = "") => {
    if (!(value >= low && value <= high)) outside.push(`${name} ${value}${unit} (allowed ${low}–${high}${unit})`);
  };
  check("mesh", nx, LIMITS.mesh);
  check("mesh", ny, LIMITS.mesh);
  check("time step", deltaT, LIMITS.deltaT, " s");
  check("end time", endTime, LIMITS.endTime, " s");
  check("lid speed", lidSpeed, LIMITS.lidSpeed, " m/s");
  check("Reynolds number", Math.round(reynolds(settings)), LIMITS.reynolds);
  if (outside.length) return { refusal: `Outside what this server is approved to run: ${[...new Set(outside)].join("; ")}.` };
  return { settings };
}

export function describe(settings: CaseSettings): string {
  return (
    `${settings.template}, mesh ${settings.nx}×${settings.ny}, time step ${settings.deltaT} s, ` +
    `end time ${settings.endTime} s, lid ${settings.lidSpeed} m/s, Re ${Math.round(reynolds(settings))}`
  );
}

// --- case files ---------------------------------------------------------------

const setEntry = (dict: string, key: string, value: string) =>
  new RegExp(`^${key}\\s+[^;]*;`, "m").test(dict)
    ? dict.replace(new RegExp(`^${key}\\s+[^;]*;`, "m"), `${key.padEnd(15)} ${value};`)
    : dict.replace(/^(\/\/ \*+ \/\/\s*)$/m, `$1\n${key.padEnd(15)} ${value};\n`);

/** Edits the tutorial's dictionaries to the requested settings. */
export function editCase(files: { blockMeshDict: string; controlDict: string; transportProperties: string; U: string }, settings: CaseSettings) {
  const writes = 4;
  return {
    blockMeshDict: files.blockMeshDict.replace(/\(\s*\d+\s+\d+\s+1\s*\)/, `(${settings.nx} ${settings.ny} 1)`),
    controlDict: [
      ["deltaT", String(settings.deltaT)],
      ["endTime", String(settings.endTime)],
      ["writeControl", "adjustableRunTime"],
      ["writeInterval", String(settings.endTime / writes)],
    ].reduce((dict, [key, value]) => setEntry(dict, key as string, value as string), files.controlDict),
    transportProperties: files.transportProperties.replace(/^(nu\s+(?:\[[^\]]*\]\s*)?)[^;\s]+\s*;/m, `$1${settings.nu};`),
    U: files.U.replace(/(movingWall[\s\S]*?value\s+uniform\s*)\([^)]*\)/, `$1(${settings.lidSpeed} 0 0)`),
  };
}

// --- solver log ----------------------------------------------------------------

export type StepRow = { time: number; courantMax: number; ux?: number; uy?: number; p?: number };

/** Follows an icoFoam log line by line. */
export class SolverLog {
  rows: StepRow[] = [];
  courantMax = 0;
  version: string | undefined;
  private current: StepRow | undefined;

  line(line: string): void {
    const time = /^Time = ([0-9.eE+-]+)/.exec(line);
    if (time) {
      this.current = { time: Number(time[1]), courantMax: 0 };
      this.rows.push(this.current);
      return;
    }
    const version = /Version:\s+(v?\d[\w.]*)/.exec(line) ?? /^Build\s*:\s*OPENFOAM=(\d+)/.exec(line);
    if (version && !this.version) this.version = version[1]?.startsWith("v") ? version[1] : `v${version[1]}`;
    if (!this.current) return;
    const co = /^Courant Number mean: \S+ max: (\S+)/.exec(line);
    if (co) {
      this.current.courantMax = Number(co[1]);
      if (this.current.courantMax > this.courantMax || Number.isNaN(this.current.courantMax)) this.courantMax = this.current.courantMax;
      return;
    }
    const residual = /Solving for (Ux|Uy|p), Initial residual = ([^,]+),/.exec(line);
    if (residual) {
      const field = residual[1] === "Ux" ? "ux" : residual[1] === "Uy" ? "uy" : "p";
      if (this.current[field] === undefined) this.current[field] = Number(residual[2]);
    }
  }

  get lastTime(): number {
    return this.rows.at(-1)?.time ?? 0;
  }

  /** A run that crashed with Courant > 1 blew up from too large a time step. */
  get diverged(): boolean {
    return !(this.courantMax <= 1);
  }

  csv(): string {
    const value = (number: number | undefined) => (number === undefined ? "" : String(number));
    return [
      "time_s,courant_max,residual_Ux,residual_Uy,residual_p",
      ...this.rows.map((row) => [row.time, row.courantMax, value(row.ux), value(row.uy), value(row.p)].join(",")),
    ].join("\n");
  }
}

/** Rounds down to 1, 2 or 5 × 10^k, so suggestions are numbers people type. */
export function niceFloor(value: number): number {
  const power = 10 ** Math.floor(Math.log10(value));
  const step = [5, 2, 1].find((candidate) => candidate * power <= value * (1 + 1e-9)) ?? 1;
  return Number((step * power).toPrecision(1));
}

/** Two safer time steps: A keeps Courant near 0.8 (faster), B near 0.4 (safest). */
export function saferTimeSteps(settings: CaseSettings): { a: number; b: number } {
  const forCourant = (target: number) => niceFloor((target * CAVITY_SIZE) / Math.max(settings.nx, settings.ny) / settings.lidSpeed);
  const a = forCourant(0.8);
  let b = forCourant(0.4);
  if (b >= a) b = niceFloor(a * 0.6);
  return { a, b };
}

/** Reads the reply to the retry question: a new time step, or undefined to stop. */
export function readRetryAnswer(answer: string, options: { a: number; b: number }): number | undefined {
  const text = answer.trim().toLowerCase();
  const number = /([0-9]*\.?[0-9]+(?:e-?\d+)?)/.exec(text);
  if (number && Number(number[1]) > 0 && Number(number[1]) < 1) return Number(number[1]);
  if (/^\**\s*a\b/.test(text) || text === "a" || /\boption a\b|\bfaster\b/.test(text)) return options.a;
  if (/^\**\s*b\b/.test(text) || text === "b" || /\boption b\b|\bsafe/.test(text)) return options.b;
  if (/^(y|yes|ok|okay|sure|retry|go)\b/.test(text)) return options.a;
  return undefined;
}

// --- velocity picture ------------------------------------------------------------

/** Reads the cell velocities from an OpenFOAM ascii volVectorField. */
export function readVectors(field: string): Array<[number, number]> {
  const body = /internalField\s+nonuniform\s+List<vector>\s*\d+\s*\(([\s\S]*?)\n\)\s*;/.exec(field)?.[1];
  if (!body) return [];
  return [...body.matchAll(/\(\s*(\S+)\s+(\S+)\s+\S+\s*\)/g)].map((match) => [Number(match[1]), Number(match[2])]);
}

// A viridis-like colour scale.
const STOPS: Array<[number, number, number]> = [
  [68, 1, 84],
  [59, 82, 139],
  [33, 145, 140],
  [94, 201, 98],
  [253, 231, 37],
];
function colour(value: number): [number, number, number] {
  const scaled = Math.min(Math.max(value, 0), 1) * (STOPS.length - 1);
  const index = Math.min(Math.floor(scaled), STOPS.length - 2);
  const t = scaled - index;
  const [from, to] = [STOPS[index] as [number, number, number], STOPS[index + 1] as [number, number, number]];
  return [0, 1, 2].map((channel) => Math.round(from[channel]! + (to[channel]! - from[channel]!) * t)) as [number, number, number];
}

export function encodePng(width: number, height: number, rgb: Uint8Array): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typed));
    return Buffer.concat([length, typed, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let row = 0; row < height; row++) raw.set(rgb.subarray(row * width * 3, (row + 1) * width * 3), row * (width * 3 + 1) + 1);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * Speed (|U| / lid speed) over the cavity, smooth-shaded, with direction
 * arrows on a coarse grid. The dark bar on top is the moving lid.
 */
export function velocityPng(vectors: Array<[number, number]>, nx: number, ny: number, lidSpeed: number, size = 480): Buffer {
  if (vectors.length !== nx * ny) throw new Error(`expected ${nx * ny} cells, got ${vectors.length}`);
  const lid = 6;
  const width = size;
  const height = size + lid;
  const rgb = new Uint8Array(width * height * 3).fill(64); // dark lid bar on top
  const at = (ix: number, iy: number) => vectors[Math.min(Math.max(iy, 0), ny - 1) * nx + Math.min(Math.max(ix, 0), nx - 1)] as [number, number];
  const sample = (x: number, y: number): [number, number] => {
    // x, y in cell units measured from the bottom-left corner
    const fx = x - 0.5;
    const fy = y - 0.5;
    const ix = Math.floor(fx);
    const iy = Math.floor(fy);
    const tx = fx - ix;
    const ty = fy - iy;
    const mix = (k: 0 | 1) =>
      (at(ix, iy)[k] * (1 - tx) + at(ix + 1, iy)[k] * tx) * (1 - ty) + (at(ix, iy + 1)[k] * (1 - tx) + at(ix + 1, iy + 1)[k] * tx) * ty;
    return [mix(0), mix(1)];
  };
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < width; column++) {
      const [u, v] = sample(((column + 0.5) / width) * nx, ((size - row - 0.5) / size) * ny);
      const [r, g, b] = colour(Math.hypot(u, v) / lidSpeed);
      rgb.set([r, g, b], ((row + lid) * width + column) * 3);
    }
  }
  // direction arrows
  const plot = (x: number, y: number) => {
    const column = Math.round(x);
    const row = Math.round(y) + lid;
    if (column >= 0 && column < width && row >= lid && row < height) rgb.set([255, 255, 255], (row * width + column) * 3);
  };
  const grid = 16;
  const cell = size / grid;
  for (let gy = 0; gy < grid; gy++) {
    for (let gx = 0; gx < grid; gx++) {
      const cx = (gx + 0.5) * cell;
      const cy = (gy + 0.5) * cell;
      const [u, v] = sample((cx / width) * nx, ((size - cy) / size) * ny);
      const speed = Math.hypot(u, v);
      if (speed < 1e-6) continue;
      const length = cell * 0.42;
      const dx = (u / speed) * length;
      const dy = (-v / speed) * length; // image rows grow downwards
      for (let s = -1; s <= 1; s += 0.05) plot(cx + dx * s, cy + dy * s);
      for (const turn of [2.6, -2.6]) {
        const hx = Math.cos(turn) * dx - Math.sin(turn) * dy;
        const hy = Math.sin(turn) * dx + Math.cos(turn) * dy;
        for (let s = 0; s <= 0.45; s += 0.05) plot(cx + dx + hx * s, cy + dy + hy * s);
      }
    }
  }
  return encodePng(width, height, rgb);
}
