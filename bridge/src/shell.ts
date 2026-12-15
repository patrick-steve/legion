// The shell adapter: any command-line tool becomes a machine.
//
// Legion runs the job's command once per job, in a fresh work folder, with the
// work item and the job's values (already checked against the connector's
// limits) in the environment:
//   LEGION_ISSUE_KEY, LEGION_SUMMARY, LEGION_DESCRIPTION, LEGION_WORK_DIR
//   LEGION_UNIT, LEGION_UNIT_LABEL  this machine's name in Jira, e.g. "pc-01", "PC 1"
//   LEGION_JOB                      the job id, e.g. "cavity"
//   LEGION_VALUE_<NAME>             one per value, e.g. LEGION_VALUE_DELTA_T=0.005
//   LEGION_VALUES_FILE              values.json in the work folder (all values, typed)
//   LEGION_LIMITS_FILE              limits.json: each value's limits ({ "deltaT": { "min": …, "max": … } }),
//                                   so a tool that changes a value mid-run (a retry) stays inside them
// The ticket text is context only: tools take their settings from the values.
// The command talks back with lines on stdout that start with "@legion":
//   @legion progress <text>        shown live in Jira
//   @legion ask <question>         asks the requester; the reply arrives as one line on stdin
//   @legion help <step>            asks a person to do one physical step (a Jira task on
//                                  their board); "done" arrives as one line on stdin when
//                                  they mark it Done. Check it really was done if you can.
//   @legion helped <what it saw>   the machine saw that step done itself: Legion moves the
//                                  task to Done for the person; "done" then arrives as usual.
//   @legion attach <file> [type]   attaches a result file (path relative to the work folder)
//   @legion detail <text>          adds a line of detail to the final failed/fault report
//   @legion done <summary>         finished
//   @legion failed <reason>        the job could not be done; the machine is fine
//   @legion fault <reason>         the machine is broken: out of service + repair ticket
// "\n" in a text is a line break. Other output is kept as the log tail.
// Exit 0 without an ending counts as done; any other exit code as a fault.
//
// Options: jobs ({ jobId: argv }, from the connector) or command (one argv for
// every job), selfCheck (argv array), cwd (default: the Bridge's folder),
// workRoot (default: OS temp), env.

import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { envName } from "../../protocol/connector.ts";
import { type Adapter, CanceledError, type JobContext, type JobOutcome, type RunRequest } from "./adapter.ts";

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const TAIL_LINES = 20;

const TEXT_TYPES: Record<string, string> = {
  ".txt": "text/plain",
  ".log": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".md": "text/markdown",
};
const BINARY_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
};

function argv(value: unknown, name: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length || !value.every((part) => typeof part === "string"))
    throw new Error(`shell adapter: "${name}" must be a non-empty array of strings`);
  return value as string[];
}

const unescape = (text: string) => text.replace(/\\n/g, "\n").trim();

/** Splits "@legion verb rest" into its parts, or undefined for an ordinary log line. */
export function parseLine(line: string): { verb: string; rest: string } | undefined {
  const match = /^@legion\s+([a-z]+)\s*(.*)$/.exec(line.trimEnd());
  return match ? { verb: match[1] as string, rest: match[2] as string } : undefined;
}

type Exit = { code: number | null; signal: NodeJS.Signals | null };

export function createShellAdapter(options: Record<string, unknown> = {}): Adapter {
  const fallback = argv(options.command, "command");
  const perJob = new Map<string, string[]>();
  if (options.jobs !== undefined) {
    if (typeof options.jobs !== "object" || options.jobs === null) throw new Error('shell adapter: "jobs" must map job ids to commands');
    for (const [id, value] of Object.entries(options.jobs)) perJob.set(id, argv(value, `jobs.${id}`)!);
  }
  if (!fallback && !perJob.size) throw new Error('shell adapter: give each job a "run.command" in the connector');
  const selfCheckCommand = argv(options.selfCheck, "selfCheck");
  const cwd = typeof options.cwd === "string" ? resolve(options.cwd) : process.cwd();
  const workRoot = typeof options.workRoot === "string" ? options.workRoot : tmpdir();
  const extraEnv = (typeof options.env === "object" && options.env ? options.env : {}) as Record<string, string>;
  const limits = (typeof options.limits === "object" && options.limits ? options.limits : {}) as Record<string, Record<string, unknown>>;
  /** { value: { min, max } } for a job, from the connector the Bridge checked the values against. */
  const limitsFor = (job: string) =>
    Object.fromEntries(
      Object.entries(limits[job] ?? {}).map(([key, spec]) => [
        key,
        Object.fromEntries((["min", "max"] as const).filter((edge) => typeof (spec as Record<string, unknown>)[edge] === "number").map((edge) => [edge, (spec as Record<string, number>)[edge]])),
      ]),
    );

  function launch(args: string[], env: Record<string, string>) {
    const [file, ...rest] = args as [string, ...string[]];
    return spawn(file, rest, {
      cwd,
      env: { ...process.env, ...extraEnv, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      // Own process group on Unix, so a cancel stops the whole tool tree.
      detached: process.platform !== "win32",
    });
  }

  return {
    async run(request: RunRequest, context: JobContext): Promise<JobOutcome> {
      const command = perJob.get(request.job) ?? fallback;
      if (!command) return { kind: "failed", reason: `This machine has no command for the job "${request.job}".` };
      const workDir = await mkdtemp(join(workRoot, `legion-${request.issueKey}-`));
      const valuesFile = join(workDir, "values.json");
      await writeFile(valuesFile, JSON.stringify(request.values, null, 2));
      const limitsFile = join(workDir, "limits.json");
      await writeFile(limitsFile, JSON.stringify(limitsFor(request.job), null, 2));
      const child = launch(command, {
        LEGION_ISSUE_KEY: request.issueKey,
        LEGION_SUMMARY: request.summary,
        LEGION_DESCRIPTION: request.description,
        LEGION_WORK_DIR: workDir,
        LEGION_JOB: request.job,
        LEGION_VALUES_FILE: valuesFile,
        LEGION_LIMITS_FILE: limitsFile,
        ...Object.fromEntries(Object.entries(request.values).map(([key, value]) => [`LEGION_VALUE_${envName(key)}`, String(value)])),
      });
      const exited = new Promise<Exit>((resolveExit, rejectExit) => {
        child.once("error", rejectExit);
        child.once("close", (code, signal) => resolveExit({ code, signal }));
      });
      const stop = () => {
        try {
          if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGTERM");
          else child.kill();
        } catch {
          // already gone
        }
      };
      context.signal.addEventListener("abort", stop, { once: true });
      child.stdin.on("error", () => {}); // the tool may exit without reading its answers

      const tail: string[] = [];
      const remember = (line: string) => {
        if (!line.trim()) return;
        tail.push(line);
        if (tail.length > TAIL_LINES) tail.shift();
      };
      const details: string[] = [];
      let ending: JobOutcome | undefined;
      const attachments: Promise<void>[] = [];

      const attach = async (spec: string) => {
        const [path = "", explicitType] = spec.split(/\s+/);
        const file = resolve(workDir, path);
        const type = explicitType ?? TEXT_TYPES[extname(file).toLowerCase()] ?? BINARY_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
        const name = `${request.issueKey}-${file.split(/[\\/]/).pop()}`;
        try {
          const size = (await stat(file)).size;
          if (size > MAX_ATTACHMENT_BYTES) {
            context.emit({ kind: "progress", text: `${name} is too large to attach (${Math.round(size / 1e6)} MB).` });
            return;
          }
          const data = await readFile(file);
          const isText = type.startsWith("text/") || type === "application/json";
          context.emit(
            isText
              ? { kind: "artifact", name, mediaType: type, text: data.toString("utf8") }
              : { kind: "artifact", name, mediaType: type, base64: data.toString("base64") },
          );
        } catch {
          context.emit({ kind: "progress", text: `Could not attach ${path}: file not found.` });
        }
      };

      const stdout = createInterface({ input: child.stdout });
      stdout.on("line", (line) => {
        const parsed = parseLine(line);
        if (!parsed) return remember(line);
        const text = unescape(parsed.rest);
        switch (parsed.verb) {
          case "progress":
            context.emit({ kind: "progress", text });
            return;
          case "ask":
            context.ask(text).then(
              (answer) => {
                if (child.exitCode === null) child.stdin.write(`${answer.replace(/\s*\n\s*/g, " ").trim()}\n`);
              },
              () => {}, // canceled: the abort handler stops the tool
            );
            return;
          case "help":
            context.needsHelp(text || "Check the machine.").then(
              () => {
                if (child.exitCode === null) child.stdin.write("done\n");
              },
              () => {}, // canceled: the abort handler stops the tool
            );
            return;
          case "helped":
            // The machine saw its help step done: Legion closes the task, then "done" comes on stdin.
            if (text.trim()) context.emit({ kind: "help_seen", seen: text.trim() });
            return;
          case "attach":
            attachments.push(attach(parsed.rest.trim()));
            return;
          case "detail":
            details.push(text);
            return;
          case "done":
            ending = { kind: "done", summary: text || "Finished." };
            return;
          case "failed":
          case "fault":
            ending = { kind: parsed.verb, reason: text || "No reason given." };
            return;
          default:
            remember(line);
        }
      });
      createInterface({ input: child.stderr }).on("line", remember);

      try {
        const exit = await exited;
        // "close" comes after stdout has ended, so every line has been read.
        await Promise.all(attachments);
        if (context.signal.aborted) throw new CanceledError();
        const detail = details.length ? details.join("\n") : tail.slice(-10).join("\n") || undefined;
        if (ending?.kind === "done") return ending;
        if (ending) return { ...ending, detail };
        if (exit.code === 0) return { kind: "done", summary: "Finished." };
        return {
          kind: "fault",
          reason: exit.signal ? `${command[0]} was stopped (${exit.signal})` : `${command[0]} exited with code ${exit.code}`,
          detail,
        };
      } finally {
        context.signal.removeEventListener("abort", stop);
        await rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    },

    async selfCheck() {
      if (!selfCheckCommand) return { passed: true, detail: "no self-check configured" };
      const child = launch(selfCheckCommand, {});
      child.stdin.end();
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      const code = await new Promise<number | null>((resolveCode) => {
        child.once("error", () => resolveCode(-1));
        child.once("close", resolveCode);
      });
      const lastLine = output.trim().split("\n").filter(Boolean).pop()?.replace(/^@legion\s+\w+\s*/, "") ?? "";
      return code === 0
        ? { passed: true, detail: lastLine || "self-check passed" }
        : { passed: false, detail: lastLine || `self-check exited with code ${code}` };
    },
  };
}
