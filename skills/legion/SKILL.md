---
name: legion
description: Run jobs on real machines (test rigs, simulation servers, connected computers) through Legion, from Jira work items. Use when the user asks to test, simulate, benchmark or otherwise run something on a physical or remote machine their team has connected to Jira, or to read the result of such a run.
---

# Legion: run work on your team's machines

Legion makes machines Jira assignees. Each run lives on a Jira work item: the job, its values, the machine's progress, any question it asks, its result and its files are all recorded there, so people can follow and trust what happened.

## Connect

Legion's tools are served by Atlassian's MCP server, as the person who connects:

```
claude mcp add --transport http legion https://mcp.atlassian.com/forge/a3945661-3935-4f96-8210-6bf87d67909c
```

Then run `/mcp`, sign in to Atlassian, pick the site and approve. Every tool runs as you: the agent can do only what you can do in Jira, Jira's history shows you, and Legion's run record reads "<agent name> via MCP (AI agent), acting for <you>". The agent name is the agent's own label (`agentName`); accountability sits with the person it acts for. A site admin must first allow Legion's tools under Atlassian Administration → Apps → Sites → your site → Connected apps → Legion → Tools.

## Tools

| Tool | Use it to |
|---|---|
| `list_machines` | See which machine types are connected, which units are free, and each job's values with the owner's limits and defaults. |
| `run_on_machine` | Start a job: `machineType`, `job`, `values` (a JSON object), and `issueKey` — or `projectKey` + `summary` to create the work item. Optional: `unit` to insist on one machine, `agentName` (your name, recorded as "<name> via MCP"). |
| `get_run_result` | Read the latest run on a work item: `status`, `finished`, `result`, `steps`, `question`, and `attachments` (small text files such as CSVs and logs come back inline). |

## How to work

1. **Call `list_machines` first.** Use only machine types, jobs and value keys it returns. Never guess a work item key.
2. **Stay inside the limits.** Each value has the owner's `min`/`max`. A value outside them is refused with a sentence like "Refused: Reynolds number 5,000 is over the Simulation Server's limit (1–2,000), set by its owner. Nothing ran. Only the owner can raise it." Do not retry around a refusal: tell the user, and that only the machine's owner can change the limit.
3. **Put the run on a work item.** Use the work item the user is working on. If there is none, create one with a summary that says what is being run and why.
4. **Poll, don't wait blind.** `run_on_machine` returns at once. Call `get_run_result` every 15–30 seconds until `finished` is true. Runs can take minutes or hours.
5. **If the machine asks a question** (`status: "Waiting for an answer"`), a person answers by commenting on the work item. Tell the user the question and where to answer; don't answer on their behalf.
6. **If it needs help** (`status: "Needs help"`), a person has to do something at the machine. Tell the user what the machine asked for.
7. **When it fails, read before you retry.** Look at `result`, the last `steps` and the attached text files, explain the cause, change what caused it (code, values), then run again on the same work item.
8. **Report with the link.** Give the user the work item `url`, the result, and the names of the files the machine attached (images are viewed in Jira).

## Example

```
list_machines
→ Simulation Server: CFD Server 1 (cfd-01) free; job "cavity" — Reynolds number 1–2,000 (default 100), Mesh 5–200 cells per side (default 20) …

run_on_machine { machineType: "Simulation Server", job: "cavity", values: "{\"reynolds\": 1000}", issueKey: "PLAT-12", agentName: "Claude Code" }
→ ok, job: "A free Simulation Server will run the lid-driven cavity flow at Reynolds number 1,000 on a 20 × 20 grid to t = 0.5 s."

get_run_result { issueKey: "PLAT-12" }
→ finished: true, status: "Done", result: "Ran to t = 0.5 s in 100 time steps …", attachments: velocity plot, residuals.csv (inline)
```
