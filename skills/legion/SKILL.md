---
name: legion
description: Run jobs on real machines (test rigs, simulation servers, connected computers) through Legion, from Jira work items. Use when the user asks to test, simulate, benchmark or otherwise run something on a physical or remote machine their team has connected to Jira, or to read the result of such a run.
---

# Legion: run work on your team's machines

Legion makes machines Jira assignees. Each run lives on a Jira work item: the job, its values, the machine's progress, any question it asks, its result and its files are all recorded there, so people can follow and trust what happened.

**Agents propose. People approve.** You can propose a run and suggest answers to a machine's questions, each with your reason. Nothing reaches the machine until a person approves it in Jira, in Legion's panel on the work item. Values past the owner's limits are refused at once and never reach a person.

## Connect

Legion's tools are served by Atlassian's MCP server, as the person who connects:

```
claude mcp add --transport http legion https://mcp.atlassian.com/forge/a3945661-3935-4f96-8210-6bf87d67909c
```

Then run `/mcp`, sign in to Atlassian, pick the site and approve. Every tool runs as you: the agent can do only what you can do in Jira, and Legion's run record reads "Proposed by: <agent name> via MCP (AI agent), acting for <you> · approved by <the person who clicked Approve>". The agent name is the agent's own label (`agentName`); accountability sits with the person it acts for. A site admin must first allow Legion's tools under Atlassian Administration → Apps → Sites → your site → Connected apps → Legion → Tools.

## Tools

| Tool | Use it to |
|---|---|
| `list_machines` | See which machine types are connected, which units are free, and each job's values with the owner's limits and defaults. |
| `run_on_machine` | Propose a job: `machineType`, `job`, `values` (a JSON object), `reason`, and `issueKey` — or `projectKey` + `summary` to create the work item. Optional: `unit` to insist on one machine, `agentName` (your name, recorded as "<name> via MCP"). It runs once a person approves it. |
| `get_run_result` | Read where a work item is: `status` (Waiting for approval, Declined, Running, Waiting for an answer, Done …), `finished`, `result`, `steps`, `question`, any `suggestion`, and `attachments` (small text files such as CSVs and logs come back inline). |
| `suggest_answer` | Suggest an answer to the machine's question: `issueKey`, `answer`, `reason` (from the run's results). A person approves it, or gives their own answer. |
| `get_machine_history` | A machine's recent runs, newest first (`machine`: its id or name; optional `limit`): the job, the outcome and result, who or which agent started it, and any repair work item. Only runs on work items the user can see. |

## How to work

1. **Call `list_machines` first.** Use only machine types, jobs and value keys it returns. Never guess a work item key.
2. **Stay inside the limits.** Each value has a `min`/`max`, set by the machine's owner or narrowed by a Jira admin. A value outside them is refused with a sentence like "Refused: Reynolds number 5,000 is over the Simulation Server's limit (1–2,000), set by its owner. Nothing ran. Only the owner can raise it." Do not retry around a refusal: tell the user who the sentence says can change the limit.
3. **Check what the machine did before.** Before proposing a run, or when one fails, call `get_machine_history` for that machine: a similar run may already have failed, or passed with other values.
4. **Put the run on a work item.** Use the work item the user is working on. If there is none, create one with a summary that says what is being run and why.
5. **Say why, then wait for the person.** Give `reason` in a sentence the person can judge. `run_on_machine` returns `status: "Waiting for approval"`: tell the user, give them the link, and don't propose the same run again. Call `get_run_result` every 30–60 seconds; once approved, every 15–30 seconds until `finished` is true. Runs can take minutes or hours. If it comes back `Declined`, ask the user what to change.
6. **If the machine asks a question** (`status: "Waiting for an answer"`), answer it only when you can explain why from the run's results (the log, the numbers, the attached files): call `suggest_answer` with the answer and that reason, then tell the user it is waiting for their approval. If you can't tell, don't guess: tell the user the question and let them answer.
7. **If it needs help** (`status: "Needs help"`), a person has to do something at the machine with their hands. Only a person can do it and mark it Done. Tell the user what the machine asked for; never mark a help request Done.
8. **When it fails, read before you retry.** Look at `result`, the last `steps` and the attached text files, explain the cause, change what caused it (code, values), then propose the run again on the same work item, with the cause as your reason.
9. **Report with the link.** Give the user the work item `url`, the result, and the names of the files the machine attached (images are viewed in Jira).

## Example

```
list_machines
→ Simulation Server: CFD Server 1 (cfd-01) free; job "cavity" — Reynolds number 1–2,000 (default 100), Mesh 5–200 cells per side (default 20) …

run_on_machine { machineType: "Simulation Server", job: "cavity", values: "{\"reynolds\": 1000, \"deltaT\": 0.1}", issueKey: "PLAT-12", agentName: "Claude Code", reason: "Coarse first pass of the sweep." }
→ status: "Waiting for approval", job: "A free Simulation Server will run the lid-driven cavity flow at Reynolds number 1,000 …"

(a person clicks Approve and run in Jira)

get_run_result { issueKey: "PLAT-12" }
→ status: "Waiting for an answer", question: "The solver blew up at t = 0.2 s … A: 0.002 s  B: 0.001 s  C: stop here", attachments: log (inline)

suggest_answer { issueKey: "PLAT-12", answer: "A", reason: "The Courant number reached 6.87 and must stay below 1; 0.002 s gives about 0.4.", agentName: "Claude Code" }
→ status: "Waiting for approval"

(a person clicks Approve answer in Jira)

get_run_result { issueKey: "PLAT-12" }
→ finished: true, status: "Done", result: "Ran to t = 0.5 s …", attachments: velocity plot, residuals.csv (inline)
```
