# Legion

**Assign Jira work to your team's machines.**

[![CI](https://github.com/patrick-steve/legion/actions/workflows/ci.yml/badge.svg)](https://github.com/patrick-steve/legion/actions/workflows/ci.yml) · coverage 93.7% · [![npm](https://img.shields.io/npm/v/legion-bridge)](https://www.npmjs.com/package/legion-bridge) · MIT

**Codegeist 2026 · Apps for Specialized Industries · Bonus prize: Best Agents.**

**[Install](https://developer.atlassian.com/console/install/a3945661-3935-4f96-8210-6bf87d67909c?signature=AYABeODn%2FIhJVg42EeFLY3TZy38AAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucB%2BJ71sixHiBRwIg59Rjj6ZgAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDLzYasPHK9GsfU7oYQIBEIA71UR0VqbzrVLWJbyNFdjRPxt3tH4b5WgwEFY5vo7olbQpuy2xZNp3qhpA%2Fafl3zZn5iIrDrR9Ecubao0AB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgHZYMZW2ZYPW7d4uPMsyoXtAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMHUWRs160uB7zerBpAgEQgDusJz3%2F2N7QDw27F5JO1LbOhPQDuLEQ2R3vnafPwM4CtL8ZSJ9B6Bhy4GyzGEGN6RrJgu2ZGz7Dps%2BxJwAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAaBngUPBXXboyY53Gel3XWwAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAy45IrG5pUdGNWuodICARCAO3pYLsP08CmSOsvYs%2BFxMPdIZUdyDM3Bq6Za%2FbbHqYut106B80aYPOUgH1dBXG31CeFC2gGALUzXQtwfAgAAAAAMAAAQAAAAAAAAAAAAAAAAALSicsBedXxUVg1hqILwN%2Fv%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJ49IlPjvJXZZx0VKmT49o%2Fz2j2XK6uevCilTBc3ijWZfVLyEhoVG1ljFwm%2FBdsSP0mkgfhmBH6tYmH2%2FkSbjEdQXI%3D&product=jira)** · **[Watch the video](https://youtu.be/UZj-sdpMnrk)** · **[Try it: a real run in about a minute](#testing-for-judges-about-5-minutes-no-hardware)**

![A person presses the Smart Lamp's button; Legion's panel goes from "Needs help" to "Running", because the machine saw the press, closed its help task and carried on.](docs/help-request.gif)

*AI can think. Only the machine knows what really happened.*

At my university lab, using a shared test bench meant walking around asking who had it, then running the tests by hand. The booking system only held the slot: nothing ran until someone came. At my own startup, it happened again.

## The problem

- **AI agents stop at the machine.** A coding agent can write the firmware, but it can't run it on the real board or see what really happened. In Embedded Arena, frontier models "fail entirely without hardware feedback (0% deployment success)"; with the hardware in the loop, the first deployment succeeded within three iterations ([arXiv 2606.16190](https://arxiv.org/abs/2606.16190)).
- **People wait on shared machines.** You find out who has the machine by asking around. A booking only holds the slot, so nothing runs until someone comes, and the hands-on steps live in someone's head. Booked isn't running: one university nanofab measures enabled time against reserved time, and warns users who fall under 60% ([CUNY ASRC](https://asrc.gc.cuny.edu/facilities/nanofabrication/policies-procedures-resources/equipment-access-reservations)).
- **One expert workflow, in numbers.** A 2026 survey of 241 microscopy core facilities found 3.1 instruments per staff member, most facilities serving 51–100 users, and 57% of facility heads also doing their own research ([survey](https://eprints.whiterose.ac.uk/id/eprint/240955/1/Global_survey_of_Microscopy_Core_Facilities_.pdf)). University cores publish turnaround times of 2–3 weeks to 4–6 weeks, and users describe the wait as "like a black box" ([Michigan](https://research.umich.edu/wp-content/uploads/2021/12/Cores-Committee-Final-Report-July-2021.pdf)). With Legion, the request is a work item assigned to the machine: it starts when the machine is free, shows every step on the work item, and gives the expert one task, the step that needs a person. On our own rig, that loop took about 4 minutes from the first run to firmware that passed on the real lamp (Jira times 02:39:26 PM to 02:43:32 PM).
- **Machines already live in Atlassian, as records, not teammates.** Ginkgo Bioworks tracks "well over 700 pieces of equipment" in Jira Service Management ([Atlassian](https://www.atlassian.com/customers/ginkgo-bioworks)). Atlassian Williams Racing keeps 1,700+ factory machines in Assets and built its own Forge app for machine bookings and downtime ([Atlassian blog](https://www.atlassian.com/blog/jira-service-management/how-atlassian-williams-f1-team-manages-assets)). Mercedes-Benz test engineers use Rovo agents, with data from "connected vehicles, test benches, and development environments" ([Atlassian blog](https://www.atlassian.com/blog/context/mercedes-benz-ai-agents-enterprise)).
- **Who has it:** hardware test teams, R&D labs at device makers, automotive test benches, simulation teams: anyone whose company shares machines, and any team whose AI agents need one.

Sources for every number here are under [Sources](#sources).

Even ChromeOS developers book shared test devices: their guide says to check out lab-based test devices with a tool called crosfleet, and a lease lasts 60 minutes by default ([source](https://www.chromium.org/chromium-os/developer-library/guides/device/crosfleet/)). The lease holds the device; someone still has to run the test.

Labs were first. Any machine your company shares can be a teammate.

Built for Codegeist 2026 on Atlassian Forge. The git history starts with a 14 Dec snapshot of work begun on 8 Dec.

## What it does

Legion makes machines Jira assignees. Connect a test rig, a simulation server or any computer, and it shows up in Jira as a machine type you can assign work items to. Then:

1. **Connect** a machine once: a pairing code, the jobs it may do, and its owner's limits. It takes no work until a Jira admin approves it.
2. **Assign** it a work item, as you would a teammate: by hand, from an automation rule, or through an AI agent (Rovo or any coding agent over MCP). Agents propose; a person clicks Approve before anything runs. Legion's panel on the work item says in one sentence what the machine will do, for example *"Practice Server will run the lid-driven cavity flow at Reynolds number 1,000 on a 20 × 20 grid to t = 0.5 s, with a 0.005 s time step."*
3. **It runs, and gives work back** when it needs a person. A free machine of that type picks it up, moves the work item to In Progress, reports progress, attaches its results, and moves it to Done when the run passes (a failed run stays In Progress). When it needs a value, it asks in Legion's panel. When a step needs a person (plug something in, load a sample), it puts a task on that person's board, which blocks the work, and carries on when the task is Done. If the same problem comes back, the task goes to whoever fixed it last time, and says so.
4. **Every run leaves a trace** on the work item: who asked, who approved, what ran, what was refused, and the result. Jira search can query it, for example `legionMachine = "cfd-01" AND legionOutcome = "Failed"`.

What a team gets:

- **No more walking around asking.** Assign the work item to the machine type. A free unit takes it, or it waits in the queue.
- **People only when the machine needs them.** On our demo site, a laptop asked its owner to unplug the charger, saw for itself that it was on battery, closed that task, and attached its speed on mains and on battery.
- **AI agents get the context they can't guess:** the real result from the real machine, inside its owner's limits. Agents propose; a person approves.
- **The owner sets the limits; the machine enforces them.** Limits live in a connector file on the machine's own computer, and are checked in the form, by Legion when the run starts, and again on that computer. A request past a limit is refused with the limit quoted, and nothing runs.
- **Faults become repair tickets.** A machine that reports a fault goes out of service, raises a repair ticket that blocks the work, and comes back only when the ticket is resolved and its own self-check passes. A repeat fault goes to whoever fixed it last time. (Not in the video or the judges' steps; see the end-to-end tests "a machine fault raises a repair ticket, blocks the request, and takes the unit out of service until a self-check passes" and "the same fault again goes to whoever fixed it last time, once the machine passed its self-check" in [`cloud/test/e2e.test.ts`](cloud/test/e2e.test.ts).)

## Testing for judges (about 5 minutes, no hardware)

1. **Install Legion** on your Jira site with [this installation link](https://developer.atlassian.com/console/install/a3945661-3935-4f96-8210-6bf87d67909c?signature=AYABeODn%2FIhJVg42EeFLY3TZy38AAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucB%2BJ71sixHiBRwIg59Rjj6ZgAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDLzYasPHK9GsfU7oYQIBEIA71UR0VqbzrVLWJbyNFdjRPxt3tH4b5WgwEFY5vo7olbQpuy2xZNp3qhpA%2Fafl3zZn5iIrDrR9Ecubao0AB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgHZYMZW2ZYPW7d4uPMsyoXtAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMHUWRs160uB7zerBpAgEQgDusJz3%2F2N7QDw27F5JO1LbOhPQDuLEQ2R3vnafPwM4CtL8ZSJ9B6Bhy4GyzGEGN6RrJgu2ZGz7Dps%2BxJwAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAaBngUPBXXboyY53Gel3XWwAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAy45IrG5pUdGNWuodICARCAO3pYLsP08CmSOsvYs%2BFxMPdIZUdyDM3Bq6Za%2FbbHqYut106B80aYPOUgH1dBXG31CeFC2gGALUzXQtwfAgAAAAAMAAAQAAAAAAAAAAAAAAAAALSicsBedXxUVg1hqILwN%2Fv%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJ49IlPjvJXZZx0VKmT49o%2Fz2j2XK6uevCilTBc3ijWZfVLyEhoVG1ljFwm%2FBdsSP0mkgfhmBH6tYmH2%2FkSbjEdQXI%3D&product=jira). A Jira admin needs to do this, on a site with Rovo: Legion's machines join Jira as Rovo agents. The Rovo-enabled developer site Atlassian offers for Codegeist and Atlassian's demo sites have it; a standard free trial may not.
2. Open **⚙ Settings → Marketplace apps → Legion machines**. At the top, under **Try a sample**, pick a project and click **Try a sample**. Legion adds its **Practice Server** (a real OpenFOAM simulation server it hosts, with small limits: up to 40 × 40 cells, 2 s of simulated time), creates a sample work item and assigns it to **Simulation Server**, all as you.
3. Click **Open** on the work item it names and expand **Legion** in the right-hand column: it shows the run; within a minute it attaches a velocity plot and the residuals, writes the run record and moves the work item to **Done**. The Practice Server is shared by every site that tries Legion, so sites take turns: if another site's run is on it, Legion's panel shows *"Waiting for Legion's shared practice server: another site's run is on it."* and your run starts when it's free (in our load check, five sites running the largest job at once were all Done within 35 seconds). To run your own, open **Legion** on any work item, choose **Simulation Server → Lid-driven cavity flow**, and assign it.
4. **Ask Rovo.** With the sample work item open, click **Ask Rovo**, choose the **Legion Dispatcher** agent, and click **Run this case on the Simulation Server**. Rovo's **Please review** card shows what the machine will do, for the sample, *"Practice Server will run the lid-driven cavity flow at Reynolds number 1,000 on a 20 × 20 grid to t = 0.5 s, with a 0.005 s time step."* Legion checks that those values are what will really run. Click **Confirm selected**, and it runs again; the run record says it was assigned by Legion Dispatcher (AI agent) and approved by you.
5. **Watch it ask.** In the panel, click **Change job**, set **Reynolds number 1,000** and **Time step 0.1**, and click **Run again**. The solver blows up, and Practice Server asks in the panel whether to retry with a smaller time step. Answer **A**: it reruns and attaches the first attempt's solver log too.
6. **Watch it refuse.** Set **Mesh** to **100** and try to assign. Legion refuses, quoting Practice Server's limit, and nothing runs.
7. **Find it again.** In Jira search (JQL): `legionRanOn = "practice-01"` lists every work item that ran on the Practice Server, and `legionOutcome = "Failed"` the ones that failed. Each work item's run record has every step, including the solver blowing up.

### See a machine give you a task (about 3 minutes, your laptop)

This is the new part: a machine that gives a person a step, checks it was really done, and carries on. Your own laptop can be that machine.

1. On the admin page, under **Connect a machine**, click **Get a pairing code**. On your laptop (Node.js 22.4+, plugged in to its charger):

   ```sh
   npx legion-bridge add benchmark
   npx legion-bridge --code <your code>
   ```

2. **PC 1 wants to join** appears on the admin page: check its type, name and jobs, and click **Approve**.
3. Create a work item, open **Legion**, choose **Computer → Mains vs battery comparison**, and assign it. It runs on mains, then puts **"Unplug its power cable"** on your board as a task that blocks the work item.
4. **Unplug the charger.** Within a few seconds the laptop sees it is on battery, Legion moves the task to **Done** for you ("PC 1 saw this done: it switched to battery power"), and the job runs again and attaches a chart of the two runs. Plug it back in. (A computer that can't report its power source asks you to mark the task Done instead.)
5. **Run it again** (about 1 more minute). Click **Run again** in Legion's panel. The new **"Unplug its power cable"** task comes to you again, and its description says why: *"Fixed before: … fixed the same problem on this machine in <the first task> …, so Legion assigned this to them."* On a site with teammates, the task goes to whoever did the step last time, even when someone else started the run.

### AI agents, now with hands (optional)

Through Atlassian's MCP server, a coding agent can run a job on a real machine and read what really happened. A person approves first. A site admin allows Legion's tools once, under Atlassian Administration → Apps → Sites → your site → Connected apps → Legion → **Expose tools via external MCP endpoint**. Then, in Claude Code:

```sh
claude mcp add --transport http legion https://mcp.atlassian.com/forge/a3945661-3935-4f96-8210-6bf87d67909c
```

Ask it to run something on the Simulation Server for a work item. It proposes the run; reload the work item, and Legion's panel shows what the agent wants to run and why. Nothing happens until you click **Approve and run**. Then ask the agent what happened: it reads the result, the steps and the result files.

### For judges: where to see each criterion

| Criterion | Where to see it | In the video | Checked on a live site |
|---|---|---|---|
| Technological Implementation | Steps 3–7: a real OpenFOAM run on Legion's own server, a question in the middle of a run, a refusal at the owner's limit, a JQL search over runs. The Bridge enforces limits on the machine's own computer. 141 tests, 93.7% line coverage (Cloud and Bridge), CI. | 2:32 (an agent proposes, a person approves, the rig runs it, the fix passes 50 of 50); 4:13 (the limit enforced on the machine) | 15 Dec 2026: Try a sample, PLAT-33559; a question answered in the panel, PLAT-33545; a fresh install on a brand-new demo site under a second account, install link to run record in about a minute (one-atlas-itio, PLAT-33510) |
| Design | One panel on every work item: pick a job, read in one sentence what the machine will do, assign, watch, answer. The same sentence appears on Rovo's card, to MCP agents and in the run record. | 1:45 (install, Try a sample, add a machine); 4:23 (every run in JQL) | 15 Dec 2026: Rovo's card, PLAT-33546 |
| Potential Impact | [The problem](#the-problem) above, with one expert workflow in numbers and [sources](#sources). Your own laptop becomes a machine in [See a machine give you a task](#see-a-machine-give-you-a-task-about-3-minutes-your-laptop). | 0:04 (the problem); 1:00 (machines already in Atlassian); 3:27 (about 4 minutes from first run to a passing release test) | 15 Dec 2026: a Smart Lamp test rig, PLAT-33556 |
| Innovation | Machines are Jira assignees (`rovo:agentConnector`). They give people work back as blocking tasks, close those tasks themselves when they can see the step done, and send a repeat problem to whoever fixed it last time. Try it yourself in [See a machine give you a task](#see-a-machine-give-you-a-task-about-3-minutes-your-laptop), steps 3–5. | 0:46 (a machine gives a person a task, sees it done, closes it); 3:55 (the laptop's unplug task closes itself) | 15 Dec 2026: help request closed by the rig, PLAT-33549 |
| Presentation | [The video](https://youtu.be/UZj-sdpMnrk). | The whole film, 4:49 | |

**Best Agents:** each machine type (Simulation Server, Computer, Test Rig) is a Rovo agent (`rovo:agentConnector`) that you assign like a teammate. It reports progress in Jira's Agent sessions, asks questions mid-run (answered in Legion's panel) and gives people tasks. The **Legion Dispatcher** `rovo:agent` assigns work as you, after Rovo's **Please review** card. In the video, Agent sessions shows "Test Rig · Working" at 2:37, and the Dispatcher with its review card at 3:42.

### FAQ

- **Isn't this a booking app?** Booking holds the machine. Legion gives it the ticket: the machine runs the job, asks a person when it needs one, and records what happened.
- **Isn't this a job runner, like CI?** CI runs code on servers you set up for it. Legion makes the machines a team shares (test rigs, simulation servers, computers) into Jira teammates: they take jobs from work items, give the hands-on steps to people, and refuse anything beyond their owner's limits.
- **Isn't this logging machine data into Jira?** Data apps send readings to Jira. Here the machine takes work from Jira and gives work back.
- **Isn't this another agent-approval app?** Approval is one safety step in Legion. What's new is what gets approved: real work on a real machine, which can stop and ask a person for help.
- **Does it need Rovo?** Yes: Legion's machines join Jira as Rovo agents, so the site needs Rovo. Codegeist's Rovo-enabled developer sites, Atlassian's demo sites and Teamwork Collection plans have it; a site without Rovo gets a clear message from Legion before anything is made.
- **Why does Legion have its own cloud?** A run can take hours and needs a live connection to the machine's computer; Forge functions are short-lived. See [How it is built](#how-it-is-built).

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
- **A real test rig:** [`examples/smart-lamp`](examples/smart-lamp) is the rig in the video: an Arduino lamp, toggled over Bluetooth and watched by a camera, which asks a person to press the lamp's pairing button, sees the press and closes that task itself.
- **Your own machine:** any command-line tool can be a machine. Describe its jobs, values and limits in a connector file, add it with `legion-bridge add ./connector.json`, and it talks back to Jira with lines such as `@legion progress`, `@legion ask`, `@legion help`, `@legion helped` and `@legion attach`. See [`bridge/README.md`](bridge/README.md). Built-in connectors: `benchmark` (any computer) and `openfoam` (OpenFOAM's lid-driven cavity flow).

## Quality

- 141 tests: Legion Cloud and the Bridge end to end against a fake Jira, and the Forge app's server code. Line coverage is 93.7% for Cloud and Bridge and 97.8% for the Forge server code (UI files not counted).
- CI on every push: type check, tests with coverage, `npm audit` and a secret scan.
- An outside uptime monitor calls Legion Cloud's `/healthz` every 5 minutes and emails us if it fails, including when a site's practice machine is offline.

**Known issues**

- `npm audit` reports 8 moderate advisories in `forge/`, all in the dependencies of `@forge/manifest`, Atlassian's manifest tooling (pulled in by `@forge/api` and `@forge/bridge`). Legion Cloud and the Bridge have none.
- **A question left unanswered for over an hour.** While a machine waits for an answer, Jira keeps checking on the run, about twice a minute. After about an hour it stops (measured 15 Dec 2026: 03:21 to 04:25 UTC), and Jira's **Agent sessions** list then shows the session as *Needs input* even after the run ends. Legion's panel and the run record on the work item still show the true outcome (that run ended Done).
- The **Test Rig** type needs real hardware next to a computer running `legion-bridge`; there is no practice Test Rig.
- **The Smart Lamp's bug is planted on purpose**, so the demo can be repeated; the firmware says so ([`examples/smart-lamp`](examples/smart-lamp)). The fix in the video was written by a coding agent from Legion's run result, and the rerun proved it: *"Smart Lamp v2.3.1: 50 of 50 toggles OK, each confirmed by the camera."*

## Sources

- **AI agents without the hardware:** Embedded Arena, [arXiv 2606.16190](https://arxiv.org/abs/2606.16190) (2026): frontier models reach 0% deployment success without hardware feedback.
- **Firmware that compiles but fails on the board:** EmbedGym, [arXiv 2611.21845](https://arxiv.org/abs/2611.21845): 19.9% of compiled firmwares fail at runtime.
- **Agents with "no hands":** an MCP server author on why an agent can't flash a board ([dev.to](https://dev.to/tonythehacker/i-built-an-mcp-server-so-ai-agents-can-flash-1000-embedded-boards-5bbd)).
- **Booked isn't running:** CUNY ASRC nanofabrication facility, [equipment reservation policy](https://asrc.gc.cuny.edu/facilities/nanofabrication/policies-procedures-resources/equipment-access-reservations): efficiency is enabled time over reserved time, with a warning under 60%.
- **Machines waiting on a person:** [Mozilla bug 1786254](https://bugzilla.mozilla.org/show_bug.cgi?id=1786254): test phones went offline and needed human intervention, and worker health fell to 23.19%.
- **Machines already in Atlassian:** [Ginkgo Bioworks customer story](https://www.atlassian.com/customers/ginkgo-bioworks) (over 700 pieces of equipment in Jira Service Management); [Atlassian Williams Racing](https://www.atlassian.com/blog/jira-service-management/how-atlassian-williams-f1-team-manages-assets) (1,700+ factory machines in Assets, a self-built Forge booking and downtime calendar); [Mercedes-Benz](https://www.atlassian.com/blog/context/mercedes-benz-ai-agents-enterprise) (Rovo agents fed by data from test benches).
- **Shared test devices are leased, not run:** ChromeOS [crosfleet guide](https://www.chromium.org/chromium-os/developer-library/guides/device/crosfleet/): lab devices are checked out, 60 minutes by default.
- **People are the scarce resource:** [Global Survey of Microscopy Core Facilities](https://eprints.whiterose.ac.uk/id/eprint/240955/1/Global_survey_of_Microscopy_Core_Facilities_.pdf) (J. Microscopy 2026, 241 facilities): 3.1 instruments per staff member; 57% of facility heads also do their own research.
- **Weeks in a black box:** University of Michigan [cores committee report](https://research.umich.edu/wp-content/uploads/2021/12/Cores-Committee-Final-Report-July-2021.pdf) (2021): turnaround is "like a black box". Published core turnaround: 2–3 weeks (UChicago, UC Davis) to 4–6 weeks (Indiana, UCSF).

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
