# Legion

**Assign Jira work to your team's test machines.**

*AI can think. Only the machine knows what really happened.*

At my university lab, using a shared test bench meant walking around asking who had it, then running the tests by hand. The booking system only held the slot: nothing ran until someone came. At my own startup, it happened again.

Hardware test teams, R&D labs at device makers, automotive test benches, simulation teams: anyone whose company shares machines.

Even ChromeOS developers book shared test devices: their guide says to check out lab-based test devices with a tool called crosfleet, and a lease lasts 60 minutes by default ([source](https://www.chromium.org/chromium-os/developer-library/guides/device/crosfleet/)). The lease holds the device; someone still has to run the test. Booked isn't running: one university nanofab measures enabled time against reserved time, and warns users who fall under 60% ([CUNY ASRC](https://asrc.gc.cuny.edu/facilities/nanofabrication/policies-procedures-resources/equipment-access-reservations)).

Labs were first. Any machine your company shares can be a teammate.

Built for Codegeist 2026 on Atlassian Forge.

## What it does

Legion makes machines Jira assignees. Connect a test rig, a simulation server or any computer, and it shows up in Jira as a machine type you can assign work items to. Then:

1. **Connect** a machine once: a pairing code, the jobs it may do, and its owner's limits. It takes no work until a Jira admin approves it.
2. **Assign** it a work item, as you would a teammate: by hand, from an automation rule, or through an AI agent (Rovo or any coding agent over MCP). Agents propose; a person clicks Approve before anything runs. Legion's panel on the work item says in one sentence what the machine will do, for example *"A free Simulation Server will run the lid-driven cavity flow at Reynolds number 1,000 on a 20 × 20 grid to t = 0.5 s, with a 0.1 s time step."*
3. **It runs, and gives work back** when it needs a person. A free machine of that type picks it up, reports progress, and attaches its results. When it needs a value, it asks in Legion's panel. When a step needs a person (plug something in, load a sample), it puts a task on that person's board, which blocks the work, and carries on when the task is Done. If the same problem comes back, the task goes to whoever fixed it last time, and says so.
4. **Every run leaves a trace** on the work item: who asked, who approved, what ran, what was refused, and the result. Jira search can query it, for example `legionMachine = "cfd-01" AND legionOutcome = "Failed"`.

What a team gets:

- **No more walking around asking.** Assign the work item to the machine type. A free unit takes it, or it waits in the queue.
- **People only when the machine needs them.** On our demo site, a laptop asked its owner to unplug the charger, checked it really was on battery, and attached the result: 30% slower on battery.
- **AI agents get the context they can't guess:** the real result from the real machine, inside its owner's limits. Agents propose; a person approves.
- **The owner sets the limits; the machine enforces them.** Limits live in a connector file on the machine's own computer, and are checked in the form, by Legion when the run starts, and again on that computer. A request past a limit is refused with the limit quoted, and nothing runs.
- **Faults become repair tickets.** A machine that reports a fault goes out of service, raises a repair ticket that blocks the work, and comes back only when the ticket is resolved and its own self-check passes.

## Testing for judges (about 5 minutes, no hardware)

1. **Install Legion** on your Jira site: INSTALL_LINK. A Jira admin needs to do this.
2. Open **⚙ Settings → Marketplace apps → Legion machines**. Under **Practice machine**, click **Add a practice machine**. **Practice Server** appears under Simulation Server: a real OpenFOAM simulation server that Legion hosts for you, with small limits (up to 40 × 40 cells, 2 s of simulated time).
3. Create a work item and open **Legion** in its right-hand column. Choose **Simulation Server → Lid-driven cavity flow**, keep the values, and assign it. Within about a minute the panel shows the run, then attaches a velocity plot and the residuals, and writes the run record.
4. **Ask Rovo.** With the work item open, click **Ask Rovo**, choose the **Legion Dispatcher** agent, and click **Run this case on the Simulation Server**. Rovo's **Please review** card shows what the machine will do, for example *"A free Simulation Server will run the lid-driven cavity flow at Reynolds number 100 on a 20 × 20 grid to t = 0.5 s, using a 0.005 s time step."* Legion checks that those values are what will really run. Click **Confirm selected**, and it runs again; the run record says it was assigned by Legion Dispatcher (AI agent) and approved by you.
5. **Watch it ask.** In the panel, click **Change job**, set **Reynolds number 1,000** and **Time step 0.1**, and click **Run again**. The solver blows up, and Practice Server asks in the panel whether to retry with a smaller time step. Answer **A**: it reruns and attaches the first attempt's solver log too.
6. **Watch it refuse.** Set **Mesh** to **100** and try to assign. Legion refuses, quoting Practice Server's limit, and nothing runs.
7. **Find it again.** In Jira search (JQL): `legionRanOn = "practice-01"` lists every work item that ran on the Practice Server, and `legionOutcome = "Failed"` the ones that failed. Each work item's run record has every step, including the solver blowing up.

**Even your own laptop** can be a machine. On the admin page, under **Connect a machine**, click **Get a pairing code**, then on your computer (Node.js 22.4+):

```sh
npx legion-bridge add benchmark
npx legion-bridge --code <your code>
```

**PC 1 wants to join** appears on the admin page: check its type, name and jobs, and click **Approve**. Assign a work item to **Computer** with the **Mains vs battery comparison** job: it runs on mains, puts "Unplug its power cable" on your board, and when you mark that task Done, checks it really is on battery, runs again and attaches a chart of the difference.

**AI agents (optional).** A site admin allows Legion's tools once, under Atlassian Administration → Apps → Sites → your site → Connected apps → Legion → Tools. Then, in Claude Code:

```sh
claude mcp add --transport http legion https://mcp.atlassian.com/forge/a3945661-3935-4f96-8210-6bf87d67909c
```

Ask it to run something on the Simulation Server for a work item. It proposes the run; nothing happens until you click **Approve and run** in Legion's panel.

## How it is built

```
Jira and Rovo ──A2A──▶ Legion Cloud ◀──outbound WebSocket── legion-bridge ──▶ machines
MCP clients ──Atlassian MCP──▶ Forge functions ──Forge Remote──▶ Legion Cloud
```

| Part | What it is |
|---|---|
| [`forge/`](forge) | The Forge app: one `rovo:agentConnector` agent per machine type (Test Rig, Simulation Server, Computer), the Legion Dispatcher Rovo agent, the MCP tools (`rovo:mcp`), Legion's panel on every work item (`jira:issueContext`), the admin page (`jira:adminPage`), the run data Jira search indexes (`jira:entityProperty`), and Jira event triggers. |
| [`cloud/`](cloud) | Legion Cloud: Node.js and SQLite, one tenant per Jira site. It serves the A2A agents, runs the job engine (pools, queues, approval, limits, questions, help requests, faults and repair tickets), writes the run records, hosts the practice machines, and holds the Bridges' connections. |
| [`bridge/`](bridge) | `legion-bridge` ([npm](https://www.npmjs.com/package/legion-bridge)): runs next to the machines. It pairs with a one-time code, dials out (no open ports), checks every value against the owner's connector, and runs the jobs. |
| [`protocol/`](protocol) | The messages between the Bridge and Legion Cloud, with validators. |
| [`skills/legion/`](skills/legion) | The agent skill for MCP clients. |

**Why there is a cloud.** A machine's job can take minutes or hours, it needs a live connection to the computer next to the machine, and it must keep going when nobody has Jira open. Forge functions are short-lived and can't hold a connection open, so Legion Cloud holds the Bridges' connections and the running jobs, and Jira calls it over Forge Remote.

**Security in short.** The Bridge only dials out, so nothing connects in to your network. Legion sends a job name and values, never commands, and a machine's limits are enforced on its own computer, so nothing sent from Jira, or from our cloud, can raise them. Jira's calls to Legion Cloud are signed by Forge and checked. Each Bridge has its own credential. A new machine takes no work until a Jira admin approves it, and a Jira admin can narrow a machine's limits but never widen them. What Legion Cloud stores is listed in [PRIVACY.md](PRIVACY.md).

## Usage guide

- **People:** open **Legion** in a work item's right-hand column, choose a machine type and job, and assign. Answer the machine's questions in the same panel. Help requests land on your board as ordinary Jira tasks.
- **Automation rules:** set the assignee to a machine type. The job saved on the work item runs.
- **Rovo:** the **Legion Dispatcher** agent lists the machines you can use and assigns work items to them as you.
- **Coding agents:** five MCP tools, `list_machines`, `run_on_machine`, `get_run_result`, `suggest_answer` and `get_machine_history`, used as described in [`skills/legion/SKILL.md`](skills/legion/SKILL.md). Agents propose runs and suggest answers, each with its reason; a person approves. The run record names both: "Proposed by <agent> (AI agent), acting for <person> · approved by <person>".
- **Your own machine:** any command-line tool can be a machine. Describe its jobs, values and limits in a connector file, add it with `legion-bridge add ./connector.json`, and it talks back to Jira with lines such as `@legion progress`, `@legion ask`, `@legion help` and `@legion attach`. See [`bridge/README.md`](bridge/README.md). Built-in connectors: `benchmark` (any computer) and `openfoam` (OpenFOAM's lid-driven cavity flow).

## Quality

- 123 tests: Legion Cloud and the Bridge end to end against a fake Jira, and the Forge app's server code. Line coverage is 93.5% for Cloud and Bridge and 97.8% for the Forge server code (UI files not counted).
- CI on every push: type check, tests with coverage, `npm audit` and a secret scan.
- An uptime check calls Legion Cloud's `/healthz` every 10 minutes; it fails if a site's practice machine is offline.

**Known issues**

- `npm audit` reports 8 moderate advisories in `forge/`, all in the dependencies of `@forge/manifest`, Atlassian's manifest tooling (pulled in by `@forge/api` and `@forge/bridge`). Legion Cloud and the Bridge have none.
- **A question left unanswered for over an hour.** While a machine waits for an answer, Jira keeps checking on the run, about twice a minute. After about an hour it stops (measured 15 Dec 2026: 03:21 to 04:25 UTC), and Jira's **Agent sessions** list then shows the session as *Needs input* even after the run ends. Legion's panel and the run record on the work item still show the true outcome (that run ended Done).
- The **Test Rig** type needs real hardware next to a computer running `legion-bridge`; there is no practice Test Rig.
- PLANTED_BUG_NOTE

## What's next

- A dashboard gadget that shows where each machine's time goes: running, waiting for a person, out of service.
- More ready-made connectors for common lab equipment: instruments with standard command protocols, and serial command sets.
- A Marketplace listing, so teams can install Legion without the developer link.

## Develop

Node.js 24+ (TypeScript runs directly; no build step for Legion Cloud).

```sh
npm install && npm --prefix forge install
npm test               # Cloud and Bridge end to end, and Forge
npm run coverage       # line and branch coverage
npm run typecheck
```

Deploy scripts: `deploy/azure.sh` (Legion Cloud on a Linux VM, behind Caddy) and `deploy/forge.sh` (the Forge app). Both read their credentials from a local `.env` that is never committed.

## License

MIT. See [LICENSE](LICENSE), [PRIVACY.md](PRIVACY.md) and [TERMS.md](TERMS.md).
