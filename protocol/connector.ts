// Connectors: what a machine can do, described next to the machine.
//
// A connector lists the jobs one kind of machine can run, the values each job
// takes, and the HARD LIMITS on those values. It lives on the Bridge computer,
// under the machine owner's control. Legion Cloud sends a job name plus values,
// never commands; the Bridge checks every value against the connector before
// anything reaches the machine. Jira can narrow these limits, never widen them.
//
// This file is shared: the Bridge enforces the limits (the real guard), and the
// Cloud checks the same limits early so a request is refused on the ticket
// before it is ever sent.

export type ValueType = "integer" | "number" | "string" | "boolean";
export type JobValue = string | number | boolean;
export type JobValues = Record<string, JobValue>;

export type ValueSpec = {
  type: ValueType;
  /** What people call it, e.g. "Mesh cells per side". Defaults to the key. */
  label?: string;
  /** Shown after numbers, e.g. "s", "m/s", "ms". */
  unit?: string;
  min?: number;
  max?: number;
  /** The only allowed values (strings or numbers). */
  enum?: Array<string | number>;
  default?: JobValue;
  /** A value with no default that must be given (or is asked for). */
  required?: boolean;
  help?: string;
  /**
   * Set by Legion Cloud (never trusted from a Bridge): which bounds a Jira admin
   * narrowed when they approved the machine, so a refusal names who set it.
   */
  narrowed?: { min?: boolean; max?: boolean };
};

export type JobSpec = {
  id: string;
  label: string;
  description?: string;
  /**
   * What the machine physically does, with {value} placeholders, starting with
   * a verb: "hash data for {seconds} s on {threads} {threads:thread|threads}"
   * ({key:one|many} picks a word by whether the value is 1, or yes for a
   * yes/no value: "{flash:flash new firmware|keep the current firmware}"). Read
   * back before anything runs: "PC 1 will hash data (SHA-256) for 30 s on 8 threads."
   */
  summary?: string;
  values: Record<string, ValueSpec>;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const KEY = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const TYPES: readonly ValueType[] = ["integer", "number", "string", "boolean"];

/** Validates an untrusted value description. */
export function parseValueSpec(value: unknown): ValueSpec | undefined {
  if (!isObject(value) || !TYPES.includes(value.type as ValueType)) return undefined;
  const optionalString = (field: unknown) => field === undefined || typeof field === "string";
  const optionalNumber = (field: unknown) => field === undefined || (typeof field === "number" && Number.isFinite(field));
  if (!optionalString(value.label) || !optionalString(value.unit) || !optionalString(value.help)) return undefined;
  if (!optionalNumber(value.min) || !optionalNumber(value.max)) return undefined;
  if (value.required !== undefined && typeof value.required !== "boolean") return undefined;
  if (
    value.enum !== undefined &&
    (!Array.isArray(value.enum) || !value.enum.length || !value.enum.every((item) => typeof item === "string" || typeof item === "number"))
  )
    return undefined;
  const spec = value as ValueSpec;
  if (spec.min !== undefined && spec.max !== undefined && spec.min > spec.max) return undefined;
  if (spec.default !== undefined && problemFor("default", spec, spec.default, "the machine") !== undefined) return undefined;
  // Only Legion Cloud marks limits as an admin's; a Bridge can't claim it.
  const { narrowed: _ignored, ...own } = spec;
  return own;
}

/** Validates an untrusted job description (from a connector file or a Bridge's hello). */
export function parseJobSpec(value: unknown): JobSpec | undefined {
  if (!isObject(value) || typeof value.id !== "string" || !KEY.test(value.id) || typeof value.label !== "string") return undefined;
  if (value.description !== undefined && typeof value.description !== "string") return undefined;
  if (value.summary !== undefined && (typeof value.summary !== "string" || value.summary.length > 200)) return undefined;
  if (!isObject(value.values)) return undefined;
  const values: Record<string, ValueSpec> = {};
  for (const [key, raw] of Object.entries(value.values)) {
    const spec = parseValueSpec(raw);
    if (!KEY.test(key) || !spec) return undefined;
    values[key] = spec;
  }
  return {
    id: value.id,
    label: value.label,
    ...(value.description ? { description: value.description } : {}),
    ...(value.summary ? { summary: value.summary } : {}),
    values,
  };
}

/** A value as people write it: 1000 -> "1,000", true -> "yes". */
export const showValue = (value: JobValue) =>
  typeof value === "number" ? formatNumber(value) : typeof value === "boolean" ? (value ? "yes" : "no") : value;

/**
 * What the machine will do, from the job's summary and the values it will run
 * with: "hash data (SHA-256) for 30 s on 8 threads". Without a summary:
 * "run Press test (Presses 50)". Starts with a verb, so it follows "<machine> will ".
 */
export function describeJob(spec: JobSpec, values: JobValues): string {
  if (spec.summary) {
    const used = new Set<string>();
    const text = spec.summary.replace(/\{([A-Za-z][A-Za-z0-9_-]*)(?::([^|{}]*)\|([^|{}]*))?\}/g, (whole, key: string, one?: string, many?: string) => {
      if (!(key in values)) return whole;
      used.add(key);
      if (one !== undefined) return values[key] === 1 || values[key] === true ? one : (many ?? "");
      return showValue(values[key]!);
    });
    // Every value someone approves must be in the sentence, even one the summary leaves out.
    const rest = Object.entries(spec.values)
      .filter(([key]) => key in values && !used.has(key))
      .map(([key, valueSpec]) => `${lowerFirst(nameOf(key, valueSpec))} ${showValue(values[key]!)}${valueSpec.unit ? ` ${valueSpec.unit}` : ""}`);
    return rest.length ? `${text}, with ${rest.join(" and ")}` : text;
  }
  const parts = Object.entries(spec.values)
    .filter(([key]) => key in values)
    .map(([key, valueSpec]) => `${nameOf(key, valueSpec)} ${showValue(values[key]!)}${valueSpec.unit ? ` ${valueSpec.unit}` : ""}`);
  if (!parts.length && spec.id === "run") return "run this work item";
  return `run ${spec.label}${parts.length ? ` (${parts.join(", ")})` : ""}`;
}

const nameOf = (key: string, spec: ValueSpec) => spec.label ?? key;
/** "Time step" -> "time step", but "CPU threads" stays. */
const lowerFirst = (text: string) => (/^[A-Z][a-z]/.test(text) ? text[0]!.toLowerCase() + text.slice(1) : text);

/** "5–200", "at least 1 s", "one of: fast, thorough"; empty when anything goes. */
export function describeLimit(spec: ValueSpec): string {
  if (spec.enum) return `one of: ${spec.enum.join(", ")}`;
  const unit = spec.unit ? ` ${spec.unit}` : "";
  if (spec.min !== undefined && spec.max !== undefined) return `${formatNumber(spec.min)}–${formatNumber(spec.max)}${unit}`;
  if (spec.min !== undefined) return `at least ${formatNumber(spec.min)}${unit}`;
  if (spec.max !== undefined) return `at most ${formatNumber(spec.max)}${unit}`;
  if (spec.type === "integer") return "a whole number";
  if (spec.type === "boolean") return "yes or no";
  return "";
}

/** 1000 -> "1,000"; 0.00001 stays "0.00001". */
const formatNumber = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 20 });

/** A unit that is a symbol ("s", "m/s", "°C"), not a word that names the thing ("presses"). */
const isSymbol = (unit: string) => /^[^\s]{1,4}$/.test(unit) && !/^[a-z]{4}$/.test(unit);

/**
 * How a value is named in a refusal. A word unit names the thing, so the
 * value leads: "1,000 presses". Otherwise the label leads: "Reynolds number
 * 5,000", "Time step 0.5 s".
 */
const valuePhrase = (key: string, spec: ValueSpec, value: number) =>
  spec.unit && !isSymbol(spec.unit)
    ? `${formatNumber(value)} ${spec.unit}`
    : `${nameOf(key, spec)} ${formatNumber(value)}${spec.unit ? ` ${spec.unit}` : ""}`;

/** The range in a refusal: "(1–200)", with a symbol unit "(0.00001–0.1 s)". */
const rangeOf = (spec: ValueSpec) => {
  const unit = spec.unit && isSymbol(spec.unit) ? ` ${spec.unit}` : "";
  if (spec.min !== undefined && spec.max !== undefined) return `${formatNumber(spec.min)}–${formatNumber(spec.max)}${unit}`;
  return spec.min !== undefined ? `at least ${formatNumber(spec.min)}${unit}` : `at most ${formatNumber(spec.max!)}${unit}`;
};

type Problem = {
  text: string;
  /** true when the value breaks a limit (not just a typo). */
  limit: boolean;
  /** Who set that limit: the machine's owner (its connector) or a Jira admin (when they approved it). */
  by?: "owner" | "admin";
};

/**
 * Why one value breaks its spec, in words a judge reads in two seconds, or
 * undefined if it's fine. `who` names the machine ("rig-01"), so a refusal
 * reads as a teammate saying no, not as an error.
 */
function problemFor(key: string, spec: ValueSpec, value: unknown, who: string): Problem | undefined {
  // Labels keep the connector's own capitals ("Reynolds number").
  const name = nameOf(key, spec);
  switch (spec.type) {
    case "boolean":
      return typeof value === "boolean" ? undefined : { text: `${name} must be yes or no`, limit: false };
    case "string":
      if (typeof value !== "string") return { text: `${name} must be text`, limit: false };
      break;
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value)) return { text: `${name} must be a whole number`, limit: false };
      break;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return { text: `${name} must be a number`, limit: false };
      break;
  }
  if (spec.enum && !spec.enum.includes(value as string | number))
    return { text: `${String(value)} isn't an allowed ${name} (${spec.enum.join(", ")})`, limit: true };
  if (typeof value === "number") {
    const side = spec.max !== undefined && value > spec.max ? "over" : spec.min !== undefined && value < spec.min ? "under" : undefined;
    if (side)
      return {
        text: `${valuePhrase(key, spec, value)} is ${side} ${who}'s limit (${rangeOf(spec)})`,
        limit: true,
        by: spec.narrowed?.[side === "over" ? "max" : "min"] ? "admin" : "owner",
      };
  }
  return undefined;
}

export type ValueCheck = {
  ok: boolean;
  /** The values to run with: the ones given, plus defaults. Only complete when ok. */
  values: JobValues;
  /** Values that break the spec: never run. */
  outside: Problem[];
  /** Values the job doesn't take: never run (no smuggled settings). */
  unknown: string[];
  /** Required values nobody gave: ask for them. */
  missing: string[];
};

/** Checks values against a job's spec, filling in defaults. `who` names the machine in messages. */
export function checkValues(job: JobSpec, given: Record<string, unknown>, who = "this machine"): ValueCheck {
  const result: ValueCheck = { ok: false, values: {}, outside: [], unknown: [], missing: [] };
  for (const key of Object.keys(given)) if (!(key in job.values)) result.unknown.push(key);
  for (const [key, spec] of Object.entries(job.values)) {
    const value = given[key] ?? spec.default;
    if (value === undefined) {
      if (spec.required) result.missing.push(key);
      continue;
    }
    const problem = problemFor(key, spec, value, who);
    if (problem) result.outside.push(problem);
    else result.values[key] = value as JobValue;
  }
  result.ok = !result.outside.length && !result.unknown.length && !result.missing.length;
  return result;
}

/**
 * The line a judge reads: "Refused: 1,000 presses is over rig-01's limit
 * (1–200), set by its owner. Nothing ran. Only the owner can raise it."
 */
export function refusalText(check: ValueCheck, who = "this machine"): string {
  const others = [
    ...check.unknown.map((key) => `${who} doesn't take a "${key}" setting`),
    ...check.outside.filter((problem) => !problem.limit).map((problem) => problem.text),
  ];
  const limits = check.outside.filter((problem) => problem.limit);
  const owner = limits.filter((problem) => problem.by !== "admin").map((problem) => problem.text);
  const admin = limits.filter((problem) => problem.by === "admin").map((problem) => problem.text);
  // Limit problems go last, so "set by …" attaches to a limit.
  const clauses = [
    ...(owner.length ? [`${[...others, ...owner].join("; ")}, set by its owner`] : others.length && admin.length ? [others.join("; ")] : []),
    ...(admin.length ? [`${admin.join("; ")}, set by your Jira admin`] : []),
  ];
  if (!limits.length) return `Refused: ${others.join("; ")}. Nothing ran.`;
  const tail = [owner.length ? "Only the owner can raise it." : "", admin.length ? "A Jira admin can change it on Legion's admin page." : ""].filter(Boolean).join(" ");
  return `Refused: ${clauses.join("; ")}. Nothing ran. ${tail}`;
}

// --- approval: a Jira admin narrows what a new machine may do --------------------

/** What a Jira admin allowed when approving a machine: its jobs, each value's narrower limits. */
export type ApprovedScope = { jobs: Record<string, Record<string, { min?: number; max?: number }>> };

const isNumeric = (spec: ValueSpec) => spec.type === "number" || spec.type === "integer";

/**
 * The jobs a machine may run on this site: only the approved ones, each value
 * held to the narrower of the owner's and the admin's limits. A job the
 * machine announces later (a connector update) is not allowed until approved.
 */
export function narrowJobs(ceiling: JobSpec[], scope: ApprovedScope | undefined): JobSpec[] {
  if (!scope) return ceiling;
  return ceiling
    .filter((job) => job.id in scope.jobs)
    .map((job) => {
      const limits = scope.jobs[job.id] ?? {};
      const values = Object.fromEntries(
        Object.entries(job.values).map(([key, spec]) => {
          const limit = limits[key];
          if (!limit || !isNumeric(spec)) return [key, spec];
          const min = limit.min !== undefined && (spec.min === undefined || limit.min > spec.min) ? limit.min : undefined;
          const max = limit.max !== undefined && (spec.max === undefined || limit.max < spec.max) ? limit.max : undefined;
          if (min === undefined && max === undefined) return [key, spec];
          const narrowed: ValueSpec = {
            ...spec,
            ...(min !== undefined ? { min } : {}),
            ...(max !== undefined ? { max } : {}),
            narrowed: { ...(min !== undefined ? { min: true } : {}), ...(max !== undefined ? { max: true } : {}) },
          };
          // A default outside the narrower limits moves to the nearest one.
          if (typeof spec.default === "number") {
            const low = narrowed.min ?? -Infinity;
            const high = narrowed.max ?? Infinity;
            narrowed.default = Math.min(Math.max(spec.default, low), high);
          }
          return [key, narrowed];
        }),
      );
      return { ...job, values };
    });
}

/**
 * Checks what an admin wants to allow, against what the machine's owner allows.
 * Limits can only be narrowed. Returns the scope to store, or what's wrong.
 */
export function checkScope(
  ceiling: JobSpec[],
  wanted: unknown,
  who = "this machine",
): { ok: true; scope: ApprovedScope } | { ok: false; message: string } {
  if (!isObject(wanted) || !Object.keys(wanted).length) return { ok: false, message: `Choose at least one job ${who} may run.` };
  const scope: ApprovedScope = { jobs: {} };
  for (const [jobId, rawLimits] of Object.entries(wanted)) {
    const job = ceiling.find((item) => item.id === jobId);
    if (!job) return { ok: false, message: `${who} doesn't offer a job called "${jobId}".` };
    const limits: ApprovedScope["jobs"][string] = {};
    for (const [key, raw] of Object.entries(isObject(rawLimits) ? rawLimits : {})) {
      const spec = job.values[key];
      if (!spec) return { ok: false, message: `${job.label} has no setting called "${key}".` };
      if (!isObject(raw)) continue;
      const name = nameOf(key, spec);
      const limit: { min?: number; max?: number } = {};
      for (const edge of ["min", "max"] as const) {
        const value = raw[edge];
        if (value === undefined || value === null || value === "") continue;
        if (!isNumeric(spec)) return { ok: false, message: `${name} has no number limits to narrow.` };
        if (typeof value !== "number" || !Number.isFinite(value)) return { ok: false, message: `${name}: the ${edge === "min" ? "lowest" : "highest"} value must be a number.` };
        if (spec.type === "integer" && !Number.isInteger(value)) return { ok: false, message: `${name}: the ${edge === "min" ? "lowest" : "highest"} value must be a whole number.` };
        const outside = (spec.min !== undefined && value < spec.min) || (spec.max !== undefined && value > spec.max);
        if (outside)
          return { ok: false, message: `${name} can only be narrowed: ${who}'s owner allows ${describeLimit(spec)}.` };
        limit[edge] = value;
      }
      if (limit.min !== undefined && limit.max !== undefined && limit.min > limit.max)
        return { ok: false, message: `${name}: the lowest value is above the highest.` };
      if (Object.keys(limit).length) limits[key] = limit;
    }
    scope.jobs[jobId] = limits;
  }
  return { ok: true, scope };
}

const UNIT_WORDS: Record<string, string> = { s: "seconds", min: "minutes", h: "hours", ms: "milliseconds" };

/**
 * When an answer can't be read as a value: what's wrong, then what it takes.
 * '"soon" isn't a number of seconds. Duration takes 1–60 s.'
 */
export function unreadableText(key: string, spec: ValueSpec, answer: string): string {
  const shown = `"${answer.trim().slice(0, 40)}"`;
  const name = nameOf(key, spec);
  if (spec.type === "boolean") return `${shown} isn't yes or no.`;
  if (spec.type === "integer" || spec.type === "number") {
    const words = spec.unit ? UNIT_WORDS[spec.unit] : undefined;
    const kind = words ? `a number of ${words}` : spec.type === "integer" ? "a whole number" : "a number";
    const limit = describeLimit(spec);
    return `${shown} isn't ${kind}.${limit && limit !== "a whole number" ? ` ${name} takes ${limit}.` : ""}`;
  }
  const limit = describeLimit(spec);
  return `${shown} isn't a value ${name} can take.${limit ? ` It takes ${limit}.` : ""}`;
}

/** The question asked when a required value is missing. */
export function questionFor(key: string, spec: ValueSpec): string {
  const limit = describeLimit(spec);
  return `${nameOf(key, spec)}: what should I use?${limit ? ` (${limit})` : ""}${spec.help ? `\n${spec.help}` : ""}`;
}

/** Reads a person's typed answer as a value of the right type; undefined if it can't. */
export function readAnswer(spec: ValueSpec, answer: string): JobValue | undefined {
  const text = answer.trim().replace(/^\*+|\*+$/g, "").trim();
  if (!text) return undefined;
  if (spec.type === "boolean") {
    if (/^(y|yes|true|on|1)$/i.test(text)) return true;
    if (/^(n|no|false|off|0)$/i.test(text)) return false;
    return undefined;
  }
  if (spec.type === "string") {
    if (!spec.enum) return text;
    return (spec.enum.find((option) => String(option).toLowerCase() === text.toLowerCase()) as string | undefined) ?? text;
  }
  const number = /-?[0-9]*\.?[0-9]+(?:[eE][-+]?\d+)?/.exec(text.replace(/,/g, ""));
  return number ? Number(number[0]) : undefined;
}

/** Checks a single value (used for answers to a missing-value question). */
export function checkValue(key: string, spec: ValueSpec, value: unknown, who = "this machine"): string | undefined {
  const problem = problemFor(key, spec, value, who)?.text;
  return problem ? problem.charAt(0).toUpperCase() + problem.slice(1) + "." : undefined;
}

/** "deltaT" -> "DELTA_T", for LEGION_VALUE_<NAME> environment variables. */
export const envName = (key: string) =>
  key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .toUpperCase();
