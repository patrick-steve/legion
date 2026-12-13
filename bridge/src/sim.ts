// The simulated machine. Behaviour follows the work item text, so every path
// can be shown without hardware:
//   "[ask]"   the machine asks a question and waits for the reply
//   "[fault]" the machine faults mid-run (-> out of service + repair ticket)
// Options: stepMs (default 1500), label for the result file.

import { type Adapter, type JobContext, type JobOutcome, sleep } from "./adapter.ts";
import type { JobRequest } from "../../protocol/protocol.ts";

export function createSimAdapter(options: Record<string, unknown> = {}): Adapter {
  const stepMs = typeof options.stepMs === "number" ? options.stepMs : 1500;
  let faulted = false;

  return {
    async run(request: JobRequest, context: JobContext): Promise<JobOutcome> {
      const text = `${request.summary}\n${request.description}`.toLowerCase();
      context.emit({ kind: "progress", text: "Self-test passed, starting." });
      await sleep(stepMs, context.signal);

      let choice = "default";
      if (text.includes("[ask]")) {
        choice = (await context.ask("Which setting should I use: **A** (fast) or **B** (thorough)?")).trim() || "A";
        context.emit({ kind: "progress", text: `Using setting ${choice}.` });
      }

      for (const [index, step] of ["Preparing", "Running", "Measuring"].entries()) {
        context.emit({ kind: "progress", text: `${step} (${index + 1}/3)…` });
        await sleep(stepMs, context.signal);
        if (step === "Running" && text.includes("[fault]")) {
          faulted = true;
          return { kind: "fault", reason: "Motor stalled", detail: "Position sensor did not confirm the move within 2 s." };
        }
      }

      const csv = ["step,value,unit", "1,0.98,ratio", "2,1.02,ratio", "3,0.99,ratio"].join("\n");
      context.emit({ kind: "artifact", name: `${request.issueKey}-result.csv`, mediaType: "text/csv", text: csv });
      return { kind: "done", summary: `3/3 steps passed (setting ${choice}).` };
    },

    async selfCheck() {
      await sleep(Math.min(stepMs, 500));
      const detail = faulted ? "motor re-homed, sensor confirms position" : "all axes respond";
      faulted = false;
      return { passed: true, detail };
    },
  };
}
