# Legion

Machines become Jira assignees. Assign a work item to **Test Rig** or
**Simulation Server** — by hand, from an automation rule, or through the
**Legion Dispatcher** Rovo agent — and Legion picks a free unit, runs the job,
asks in Jira when it needs input, attaches results, and writes a run record on
the work item. If a machine faults, Legion takes it out of service and raises a
repair ticket that blocks the request; it returns to the pool only after its
self-check passes.

```
Jira / Rovo ──A2A (FIT-signed)──▶ Legion Cloud ◀──WebSocket (outbound)── Legion Bridge ──▶ machines
   forge/                          cloud/                                 bridge/          sim | shell | serial
```

| Part | What it is |
|---|---|
| `forge/` | Forge app: one `rovo:agentConnector` agent per machine class, the Dispatcher Rovo agent (list / assign), the admin page (pair a Bridge, machine states, operators, self-check). |
| `cloud/` | Legion Cloud: multi-tenant remote (tenant = Jira cloudId). A2A executor per class, job engine (pool, queue, permission gate, questions, faults → repair tickets), run records, SQLite store, Bridge hub. |
| `bridge/` | Legion Bridge: runs next to the machines, dials out to Cloud with a pairing token, drives each unit through an adapter. `sim` is built in; `shell` (OpenFOAM) and `serial` (Arduino) come next. |
| `protocol/` | The Bridge ↔ Cloud message types and validators. |

## Run locally

Node 24+ (runs TypeScript directly; no build step).

```
npm install
npm test                                   # cloud end-to-end + forge logic
APP_ID=<forge app uuid> npm run cloud      # Legion Cloud on :8080
cp bridge.config.example.json bridge.config.json   # paste a pairing token
npm run bridge
```

The simulated machine follows the work item text: `[ask]` makes it ask a
question, `[fault]` makes it fault mid-run.
