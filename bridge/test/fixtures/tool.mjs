// A stand-in command-line tool for the shell adapter tests.
// Behaviour follows LEGION_SUMMARY.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const summary = process.env.LEGION_SUMMARY ?? "";
const say = (line) => console.log(`@legion ${line}`);
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();

if (summary === "happy") {
  say(`progress Working on ${process.env.LEGION_ISSUE_KEY}`);
  console.log("ordinary log line");
  say("ask Pick one:\\nA or B");
  const answer = (await lines.next()).value;
  writeFileSync(join(process.env.LEGION_WORK_DIR, "out.csv"), `answer\n${answer}\n`);
  writeFileSync(join(process.env.LEGION_WORK_DIR, "pic.png"), Buffer.from([137, 80, 78, 71]));
  say("attach out.csv");
  say("attach pic.png");
  say(`done Used ${answer}`);
} else if (summary === "failed") {
  say("detail first line");
  say("failed Settings refused");
} else if (summary === "crash") {
  console.error("Segmentation fault (core dumped)");
  process.exit(3);
} else if (summary === "quiet") {
  // exits 0 without an ending
} else if (summary === "values") {
  // Echoes what the Bridge passed: the job, one value from the environment, and the values file.
  const file = readFileSync(process.env.LEGION_VALUES_FILE, "utf8");
  say(`done job=${process.env.LEGION_JOB} deltaT=${process.env.LEGION_VALUE_DELTA_T} file=${JSON.stringify(JSON.parse(file))}`);
} else if (summary === "help") {
  // A step only a person can do: wait for "done" on stdin, then carry on.
  say("help Plug the v2.3 lamp into the test slot");
  const reply = (await lines.next()).value;
  say(`done carried on after "${reply}"`);
} else if (summary === "help-seen") {
  // A step the machine can sense: it sees it done, says so, then waits for the go-ahead.
  say("help Press the lamp's button");
  await new Promise((resolve) => setTimeout(resolve, 300));
  say("helped the lamp reported its button was pressed");
  const reply = (await lines.next()).value;
  say(`done carried on after "${reply}"`);
} else if (summary === "hang") {
  say("progress started");
  setInterval(() => {}, 1000);
}
process.stdin.destroy();
