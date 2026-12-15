# Legion

**Your machines, now on the team. Your AI agents, now with hands.**

Legion is a Jira app that makes machines Jira assignees. Connect a test rig, a simulation server or any computer, and it shows up in Jira as a machine type you can assign work items to. Assign a work item to it, and the machine:

- **runs the job** you chose in Legion's panel on the work item, within the limits its owner set;
- **reports progress** live, and **asks in Jira** when it needs a value;
- **puts a task on a person's board** when it needs a pair of hands (plug something in, load a sample), and carries on when that task is Done;
- **attaches its results** (files, charts) and **writes a run record** on the work item: who asked, who approved, what ran, the outcome;
- **raises its own repair ticket** when it breaks. That ticket blocks the work, and the machine returns to service only after the repair and a passing self-check.

People assign work by hand or through automation rules. **AI agents** propose work through Rovo or any MCP client, such as Claude Code. Agents propose, people approve: an agent's run waits for a person's Approve in Jira.

Built for Codegeist 2026 on Atlassian Forge.

## Try it in five minutes (no hardware needed)

1. **Install Legion** on your Jira site. A Jira admin needs to do this.
2. In Jira, open **⚙ Settings → Marketplace apps → Legion machines**.
3. Choose your machine:
   - **This computer:** under **Connect a machine**, click **Get a pairing code**, then on your computer (Node.js 22.4+):

     ```sh
     npx legion-bridge add benchmark
     npx legion-bridge --code <your code>
     ```

     Back on the admin page, **PC 1 wants to join** appears. Check its type, name and jobs, then click **Approve**.
   - **No machine to hand:** under **Practice machine**, click **Add a practice machine**. Legion hosts a Simulation Server that runs real OpenFOAM (the lid-driven cavity flow) with small limits.
4. Create a work item, open **Legion** in its right-hand column, choose a job, and assign the work item to **Computer** (or **Simulation Server**).

Try the **Mains vs battery comparison** job on a laptop. It runs once on mains power, then puts "Unplug its power cable" on your board. When you mark that task Done, it checks the laptop really is on battery, runs again, and attaches a chart of the difference.

## What a team gets

| | |
|---|---|
| **Assign work to machines** | Each machine type is a Jira assignee. Legion picks a free machine of that type, or the one you asked for, and queues the work when all are busy. |
| **Owners set the limits** | Jobs, values and hard limits live in a connector file on the machine's own computer. Legion sends a job name and values, never commands. A request past a limit is refused with the limit quoted, and nothing runs. A Jira admin can narrow limits further, never widen them. |
| **New machines need approval** | A machine that connects takes no work until a Jira admin approves it, its type, its name and the jobs it may run. |
| **People in the loop** | Questions go to the person who assigned the work. Help steps become tasks on a person's board that block the work. If the same problem comes back, the task goes to whoever fixed it last time, and says so. |
| **AI agents propose, people approve** | The Legion Dispatcher Rovo agent and Legion's MCP tools let an agent find a machine, propose a run and suggest answers, each with its reason. Every proposal waits for a person's Approve in Legion's panel. The run record names both: "Proposed by <agent> (AI agent), acting for <person> · approved by <person>". |
| **Searchable history** | Every run leaves data on its work item that Jira search can query, for example `legionRanOn = "cfd-01"`, `legionMachine = "cfd-01" AND legionOutcome = "Failed"` or `legionRanAt >= -7d`. Agents read the same history with `get_machine_history`. |
| **Faults become repair tickets** | A machine that reports a fault goes out of service at once and raises a repair ticket that blocks the work. It comes back only when the ticket is resolved and its own self-check passes. |

## AI agents over MCP

Legion's tools are served by Atlassian's MCP server, as the person who connects:

```sh
claude mcp add --transport http legion https://mcp.atlassian.com/forge/a3945661-3935-4f96-8210-6bf87d67909c
```

Five tools: `list_machines`, `run_on_machine`, `get_run_result`, `suggest_answer`, `get_machine_history`. The skill in [`skills/legion/SKILL.md`](skills/legion/SKILL.md) tells an agent how to use them. A site admin first allows Legion's tools under Atlassian Administration → Apps → Sites → your site → Connected apps → Legion → Tools.

## Connect your own machine

Any command-line tool can be a machine. Describe its jobs, values and limits in a connector file, add it with `legion-bridge add ./connector.json`, and it talks back to Jira with lines such as `@legion progress`, `@legion ask`, `@legion help` and `@legion attach`. See [`bridge/README.md`](bridge/README.md).

Built-in connectors: `benchmark` (any computer: processor benchmark, mains vs battery comparison) and `openfoam` (a Simulation Server running OpenFOAM's lid-driven cavity flow).

## How it is built

```
Jira and Rovo ──A2A──▶ Legion Cloud ◀──outbound WebSocket── legion-bridge ──▶ machines
MCP clients ──Atlassian MCP──▶ Forge functions ──Forge Remote──▶ Legion Cloud
```

| Part | What it is |
|---|---|
| [`forge/`](forge) | The Forge app: one `rovo:agentConnector` agent per machine type (Test Rig, Simulation Server, Computer), the Legion Dispatcher Rovo agent, the MCP tools (`rovo:mcp`), Legion's panel on every work item, the admin page, the run data that Jira search indexes (`jira:entityProperty`), and Jira event triggers. |
| [`cloud/`](cloud) | Legion Cloud: Node.js and SQLite, one tenant per Jira site. It serves the A2A agents, runs the job engine (pools, queues, approval, limits, questions, help requests, faults and repair tickets), writes the run records, and holds the Bridges' connections. |
| [`bridge/`](bridge) | `legion-bridge` ([npm](https://www.npmjs.com/package/legion-bridge)): runs next to the machines. It pairs with a one-time code, dials out (no open ports), checks every value against the owner's connector, and runs the jobs. |
| [`protocol/`](protocol) | The messages between the Bridge and Legion Cloud, with validators. |
| [`skills/legion/`](skills/legion) | The agent skill for MCP clients. |

Security in short: the Bridge only dials out, and a machine's limits are enforced on its own computer, so nothing sent from Jira can raise them. Jira's calls to Legion Cloud are signed by Forge and checked. Each Bridge has its own credential, stored readable by its user only where the system supports it. A new machine takes no work until a Jira admin approves it.

## Develop

Node.js 24+ (TypeScript runs directly, no build step for Cloud).

```sh
npm install && npm --prefix forge install
npm test               # 121 tests: Cloud and Bridge end to end, and Forge
npm run coverage       # line and branch coverage
npm run typecheck
```

Deploy scripts: `deploy/azure.sh` (Legion Cloud on a Linux VM, behind Caddy) and `deploy/forge.sh` (the Forge app; it reads Forge credentials from a local `.env` that is never committed). CI (`.github/workflows/ci.yml`) runs the type check, the tests with coverage, `npm audit` and a secret scan.

## License

MIT
