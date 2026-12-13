// A stand-in command-line tool for the shell adapter tests.
// Behaviour follows LEGION_SUMMARY.
import { writeFileSync } from "node:fs";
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
} else if (summary === "hang") {
  say("progress started");
  setInterval(() => {}, 1000);
}
process.stdin.destroy();
