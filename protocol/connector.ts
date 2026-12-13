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
};

export type JobSpec = {
  id: string;
  label: string;
  description?: string;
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
  if (spec.default !== undefined && checkOne(spec, spec.default) !== undefined) return undefined;
  return spec;
}

/** Validates an untrusted job description (from a connector file or a Bridge's hello). */
export function parseJobSpec(value: unknown): JobSpec | undefined {
  if (!isObject(value) || typeof value.id !== "string" || !KEY.test(value.id) || typeof value.label !== "string") return undefined;
  if (value.description !== undefined && typeof value.description !== "string") return undefined;
  if (!isObject(value.values)) return undefined;
  const values: Record<string, ValueSpec> = {};
  for (const [key, raw] of Object.entries(value.values)) {
    const spec = parseValueSpec(raw);
    if (!KEY.test(key) || !spec) return undefined;
    values[key] = spec;
  }
  return { id: value.id, label: value.label, ...(value.description ? { description: value.description } : {}), values };
}

const nameOf = (key: string, spec: ValueSpec) => spec.label ?? key;
const withUnit = (value: JobValue, spec: ValueSpec) => `${value}${spec.unit ? ` ${spec.unit}` : ""}`;

/** "5–200", "at least 1 s", "one of: fast, thorough"; empty when anything goes. */
export function describeLimit(spec: ValueSpec): string {
  if (spec.enum) return `one of: ${spec.enum.join(", ")}`;
  const unit = spec.unit ? ` ${spec.unit}` : "";
  if (spec.min !== undefined && spec.max !== undefined) return `${spec.min}–${spec.max}${unit}`;
  if (spec.min !== undefined) return `at least ${spec.min}${unit}`;
  if (spec.max !== undefined) return `at most ${spec.max}${unit}`;
  if (spec.type === "integer") return "a whole number";
  if (spec.type === "boolean") return "yes or no";
  return "";
}

/** Why one value breaks its spec, or undefined if it's fine. */
function checkOne(spec: ValueSpec, value: unknown): string | undefined {
  const limit = describeLimit(spec);
  const allowed = limit ? ` (allowed: ${limit})` : "";
  switch (spec.type) {
    case "boolean":
      if (typeof value !== "boolean") return `must be yes or no`;
      return undefined;
    case "string":
      if (typeof value !== "string") return `must be text`;
      break;
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value)) return `must be a whole number${allowed}`;
      break;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return `must be a number${allowed}`;
      break;
  }
  if (spec.enum && !spec.enum.includes(value as string | number)) return `${String(value)} is not allowed${allowed}`;
  if (typeof value === "number") {
    if ((spec.min !== undefined && value < spec.min) || (spec.max !== undefined && value > spec.max))
      return `${withUnit(value, spec)} is outside the limit${allowed}`;
  }
  return undefined;
}

export type ValueCheck = {
  ok: boolean;
  /** The values to run with: the ones given, plus defaults. Only complete when ok. */
  values: JobValues;
  /** Values that break the limits: never run. */
  outside: string[];
  /** Values the job doesn't take: never run (no smuggled settings). */
  unknown: string[];
  /** Required values nobody gave: ask for them. */
  missing: string[];
};

/** Checks values against a job's spec, filling in defaults. */
export function checkValues(job: JobSpec, given: Record<string, unknown>): ValueCheck {
  const result: ValueCheck = { ok: false, values: {}, outside: [], unknown: [], missing: [] };
  for (const key of Object.keys(given)) if (!(key in job.values)) result.unknown.push(key);
  for (const [key, spec] of Object.entries(job.values)) {
    const value = given[key] ?? spec.default;
    if (value === undefined) {
      if (spec.required) result.missing.push(key);
      continue;
    }
    const problem = checkOne(spec, value);
    if (problem) result.outside.push(`${nameOf(key, spec)}: ${problem}`);
    else result.values[key] = value as JobValue;
  }
  result.ok = !result.outside.length && !result.unknown.length && !result.missing.length;
  return result;
}

/** One sentence for a refused request. */
export function refusalText(job: JobSpec, check: ValueCheck): string {
  const parts = [...check.outside];
  if (check.unknown.length) parts.push(`${job.label} doesn't take ${check.unknown.join(", ")}`);
  return parts.join("; ");
}

/** The question asked when a required value is missing. */
export function questionFor(key: string, spec: ValueSpec): string {
  const limit = describeLimit(spec);
  return `What ${nameOf(key, spec).toLowerCase()} should I use?${limit ? ` (${limit})` : ""}${spec.help ? `\n${spec.help}` : ""}`;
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
export function checkValue(key: string, spec: ValueSpec, value: unknown): string | undefined {
  const problem = checkOne(spec, value);
  return problem ? `${nameOf(key, spec)}: ${problem}` : undefined;
}

/** "deltaT" -> "DELTA_T", for LEGION_VALUE_<NAME> environment variables. */
export const envName = (key: string) =>
  key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .toUpperCase();
