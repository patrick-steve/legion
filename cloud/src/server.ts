// Legion Cloud HTTP surface.
// - POST /a2a/:classKey   Jira's A2A JSON-RPC for one machine class (FIT-verified)
// - POST /forge/agent-assignment  the Forge app announces "an AI agent is assigning
//   <issue> on behalf of <approver>" just before it sets the assignee (FIT-verified)
// - POST /forge/board            the Legion machines page: every machine, its state, the work it holds
// - POST /forge/self-check        run a unit's self-check (FIT-verified)
// - POST /forge/help-done         a machine's help request was closed in Jira (FIT-verified)
// - POST /forge/panel             what Legion's panel on a work item shows (FIT-verified)
// - POST /forge/job-check         checks a job before the panel saves it (FIT-verified)
// - POST /forge/assigned          a work item was assigned to a machine (Forge trigger);
//   Legion starts the run if Jira does not (automation rules, other apps)
// - POST /forge/comment           a person commented; may answer a machine's question
// - POST /forge/refresh         hourly + install/upgrade: brings a fresh app token
// - POST /forge/admin/pairing-code  "Connect a machine": a 6-character code (Jira admins)
// - POST /forge/admin/practice      "Add a practice machine": a Simulation Server Legion hosts (Jira admins)
// - POST /forge/admin/approve       approve a new machine: type, name, allowed jobs, narrower limits (Jira admins)
// - POST /forge/admin/decline       turn a new machine away (Jira admins)
// - POST /forge/admin/remove        remove an approved machine from Legion (Jira admins)
// - POST /pair                a Bridge swaps a pairing code for its credential (public, throttled)
// - GET  /healthz
// - GET  /privacy, /terms          the app's privacy policy and terms (PRIVACY.md, TERMS.md)
// - WS   /bridge             Legion Bridges dial in here (see bridges.ts)

import { readFileSync } from "node:fs";
import type { AgentCard } from "@a2a-js/sdk";
import { DefaultRequestHandler, InMemoryTaskStore } from "@a2a-js/sdk/server";
import { jsonRpcHandler } from "@a2a-js/sdk/server/express";
import { ATLASSIAN_FORGE_JWKS_URL } from "@forge-ahead/remote";
import {
  type ForgeRemoteRequest,
  forgeRemoteAuthMiddleware,
  forgeRemoteServerCallContextBuilder,
  forgeRemoteUserBuilder,
} from "@forge-ahead/remote/express";
import express, { type Express } from "express";
import { createMachineExecutor, credentials } from "./executor.ts";
import { JiraClient } from "./jira.ts";
import { findUnit, type JobManager } from "./jobs.ts";
import {
  AttemptLimiter,
  CODE_LENGTH,
  CODE_TTL_MS,
  newBridgeCredential,
  newPairingCode,
  normalizeCode,
  showCode,
} from "./pairing.ts";
import { PRODUCT_NAME, STATE_WORDS, VIA_MCP } from "./record.ts";
import type { Store } from "./store.ts";
import { AppTokens } from "./tokens.ts";
import type { AssignmentWatcher } from "./watcher.ts";
import { PRACTICE_UNIT, type PracticeHost } from "./practice.ts";
import { checkScope, type JobSpec } from "../../protocol/connector.ts";

/** Machine classes = one rovo:agentConnector agent each (manifest names must match). */
export const MACHINE_CLASSES: Record<string, string> = {
  "test-rig": "Test Rig",
  "simulation-server": "Simulation Server",
  computer: "Computer",
};

const agentCard = (name: string): AgentCard =>
  ({
    name,
    description: `${PRODUCT_NAME} machine: ${name}`,
    supportedInterfaces: [{ protocolBinding: "JSONRPC", protocolVersion: "1.0", tenant: "", url: "https://example.invalid/a2a" }],
    provider: undefined,
    version: "1.0.0",
    capabilities: { extensions: [], streaming: true },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/markdown"],
    skills: [],
    signatures: [],
  }) as unknown as AgentCard;

/**
 * Short-lived notes from the Forge app: "agent X is assigning issue K for user U"
 * (optionally "on unit N", when the person asked for a specific machine).
 */
export type AgentNote = {
  agentName: string;
  unitId?: string;
  /** The person an agent proposed the run for (MCP); the approver is the person who assigns it. */
  actingFor?: string;
};
export class AgentAssignments {
  private notes = new Map<string, AgentNote & { approver: string; expires: number }>();
  private ttlMs: number;
  constructor(ttlMs = 5 * 60_000) {
    this.ttlMs = ttlMs;
  }
  announce(tenantId: string, issueKey: string, note: AgentNote, approver: string, now = Date.now()): void {
    this.notes.set(`${tenantId}|${issueKey}`, { ...note, approver, expires: now + this.ttlMs });
  }
  /** Consumes the note if it matches the human behind the invocation. */
  take(tenantId: string, issueKey: string, approver: string | undefined, now = Date.now()): AgentNote | undefined {
    const key = `${tenantId}|${issueKey}`;
    const note = this.notes.get(key);
    if (!note || note.expires < now) return undefined;
    if (approver && note.approver !== approver) return undefined;
    this.notes.delete(key);
    return { agentName: note.agentName, unitId: note.unitId, ...(note.actingFor ? { actingFor: note.actingFor } : {}) };
  }
}

export type ServerOptions = {
  appId: string;
  store: Store;
  jobs: JobManager;
  assignments?: AgentAssignments;
  watcher?: AssignmentWatcher;
  practice?: PracticeHost;
  jwksUrl?: string;
  jiraFetch?: typeof fetch;
  /** Tests can replace FIT verification. */
  authMiddleware?: express.RequestHandler;
  isOnline?: (tenantId: string, unitId: string) => boolean;
  /** Newest app token per site; every authenticated Forge call refreshes it. */
  appTokens?: AppTokens;
  log?: { info(object: unknown, message: string): void; warn(object: unknown, message: string): void };
  /** Throttles pairing-code guesses (tests pass their own clock). */
  pairingLimiter?: AttemptLimiter;
};

export function createServer(options: ServerOptions): Express {
  const { store, jobs } = options;
  const assignments = options.assignments ?? new AgentAssignments();
  const appTokens = options.appTokens ?? new AppTokens();
  const verify =
    options.authMiddleware ??
    (forgeRemoteAuthMiddleware({
      audience: `ari:cloud:ecosystem::app/${options.appId}`,
      issuer: "forge/invocation-token",
      jwksUrl: options.jwksUrl ?? ATLASSIAN_FORGE_JWKS_URL,
    }) as express.RequestHandler);
  // Every verified Forge call brings a fresh app token: keep the newest per site.
  // Work items whose runs ended without their searchable data get it, at most every
  // 10 minutes per site, whenever a Forge call brings a fresh app token.
  const lastCatchUp = new Map<string, number>();
  const catchUpRunData = (tenantId: string, apiBaseUrl: string | undefined) => {
    const now = Date.now();
    if (now - (lastCatchUp.get(tenantId) ?? 0) < 10 * 60_000) return;
    const token = appTokens.current(tenantId);
    const base = apiBaseUrl ?? store.tenant(tenantId)?.apiBaseUrl ?? undefined;
    if (!token || !base) {
      options.log?.warn({ tenantId, token: Boolean(token), base: Boolean(base) }, "[jobs] run data catch-up skipped");
      return;
    }
    lastCatchUp.set(tenantId, now);
    const jira = new JiraClient(base, appTokens.source(tenantId, token), options.jiraFetch);
    void jobs
      .writeMissingRunData(tenantId, jira)
      .then((written) => written && options.log?.info({ tenantId, written }, "[jobs] run data written for past runs"))
      .catch((error) => options.log?.warn({ error: String(error) }, "[jobs] run data catch-up failed"));
  };

  const keepToken: express.RequestHandler = (request, _response, next) => {
    const creds = credentials({
      context: { user: { forgeRemoteContext: (request as ForgeRemoteRequest).forgeRemoteContext } },
    });
    if (creds.tenantId && creds.systemToken) {
      appTokens.offer(creds.tenantId, creds.systemToken);
      catchUpRunData(creds.tenantId, creds.apiBaseUrl);
    }
    next();
  };
  const auth: express.RequestHandler = (request, response, next) => {
    // A rejected Forge call would otherwise leave no trace (e.g. a trigger misconfigured).
    response.on("finish", () => {
      if (response.statusCode === 401 || response.statusCode === 403)
        options.log?.warn({ path: request.path, status: response.statusCode }, "[auth] Forge call rejected");
    });
    verify(request, response, (error?: unknown) => (error ? next(error) : keepToken(request, response, next)));
  };

  const app = express();
  // Caddy on the same host forwards the caller's address; trust only it.
  app.set("trust proxy", "loopback");
  // 204 when healthy. 503 when a site's practice machine is enabled but not
  // connected: a count only, never which site (this endpoint is public).
  // The privacy policy and terms the Marketplace listing and install link point to.
  for (const [path, file, title] of [
    ["/privacy", "PRIVACY.md", "Legion: privacy policy"],
    ["/terms", "TERMS.md", "Legion: terms of use"],
  ] as const) {
    app.get(path, (_request, response) => {
      let text: string;
      try {
        text = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
      } catch {
        response.status(404).type("text/plain").send("Not found");
        return;
      }
      const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      response
        .type("text/html")
        .send(
          `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>` +
            `<pre style="white-space:pre-wrap;font:16px/1.5 system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem">${escaped}</pre>`,
        );
    });
  }

  app.get("/healthz", (_request, response) => {
    const offline = options.practice && options.isOnline ? options.practice.offline(options.isOnline) : 0;
    if (offline > 0) response.status(503).type("text/plain").send(`${offline} practice machine(s) offline`);
    else response.status(204).end();
  });

  // A Bridge swaps a pairing code for its own credential. Public (the Bridge has
  // no Forge token), so wrong guesses are throttled per caller and overall.
  const pairingAttempts = options.pairingLimiter ?? new AttemptLimiter();
  app.post("/pair", express.json({ limit: "4kb" }), (request, response) => {
    const caller = request.ip ?? "unknown";
    if (!pairingAttempts.allowed(caller)) {
      response.status(429).json({ error: "Too many attempts. Wait a minute, then try again." });
      return;
    }
    const body = (request.body ?? {}) as { code?: unknown; name?: unknown };
    const code = typeof body.code === "string" ? normalizeCode(body.code) : "";
    const result = code.length === CODE_LENGTH ? store.redeemPairingCode(code) : "unknown";
    if (typeof result === "string") {
      pairingAttempts.fail(caller);
      const why = {
        unknown: "That isn't a valid pairing code. Check it in Jira (Legion → Connect a machine).",
        used: "That pairing code was already used. Get a new one in Jira (Legion → Connect a machine).",
        expired: "That pairing code has expired (codes last 10 minutes). Get a new one in Jira (Legion → Connect a machine).",
      }[result];
      response.status(400).json({ error: why });
      return;
    }
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 80) : result.label;
    const credential = newBridgeCredential();
    store.addBridge(credential, result.tenantId, name);
    options.log?.info({ tenantId: result.tenantId, name }, "[pairing] bridge paired");
    response.json({ credential, name });
  });

  for (const [classKey, className] of Object.entries(MACHINE_CLASSES)) {
    const handler = new DefaultRequestHandler(
      agentCard(className),
      new InMemoryTaskStore(),
      createMachineExecutor({
        classKey,
        jobs,
        store,
        jiraFetch: options.jiraFetch,
        appTokens,
        viaAgentFor: (tenantId, issueKey, approver) => assignments.take(tenantId, issueKey, approver),
      }),
    );
    app.use(
      `/a2a/${classKey}`,
      auth,
      express.json({ limit: "2mb" }),
      // Which A2A calls Jira makes (SendStreamingMessage, GetTask, SubscribeToTask…), with
      // the task id only: it shows whether Jira ever reads a task after a question.
      ((request, _response, next) => {
        const body = (request.body ?? {}) as { method?: unknown; params?: { id?: unknown; message?: { taskId?: unknown } } };
        const taskId = body.params?.id ?? body.params?.message?.taskId;
        options.log?.info(
          { classKey, method: typeof body.method === "string" ? body.method.slice(0, 40) : null, taskId: typeof taskId === "string" ? taskId.slice(0, 64) : null },
          "[a2a] request",
        );
        next();
      }) as express.RequestHandler,
      jsonRpcHandler({
        requestHandler: handler,
        userBuilder: forgeRemoteUserBuilder,
        contextBuilder: forgeRemoteServerCallContextBuilder(),
      }) as unknown as express.RequestHandler,
    );
  }

  // Forge functions call these with invokeRemote(). The FIT proves the call comes
  // from this app's own backend (audience = our app), so values in the body that
  // our backend code set (e.g. the invoking user's account id) can be trusted.
  // The FIT principal is not always set for backend-function calls.
  const forgeCredentials = (request: express.Request) => {
    const creds = credentials({
      context: { user: { forgeRemoteContext: (request as ForgeRemoteRequest).forgeRemoteContext } },
    });
    if (creds.tenantId && !creds.apiBaseUrl) creds.apiBaseUrl = store.tenant(creds.tenantId)?.apiBaseUrl ?? undefined;
    return creds;
  };
  const accountIdPattern = /^[A-Za-z0-9:_-]{1,128}$/;

  app.post("/forge/agent-assignment", auth, express.json(), (request, response) => {
    const creds = forgeCredentials(request);
    const body = (request.body ?? {}) as {
      issueKey?: unknown;
      agentName?: unknown;
      approverAccountId?: unknown;
      actingForAccountId?: unknown;
      classKey?: unknown;
      unit?: unknown;
    };
    const approver =
      creds.principal ??
      (typeof body.approverAccountId === "string" && accountIdPattern.test(body.approverAccountId) ? body.approverAccountId : undefined);
    if (!creds.tenantId || !approver || typeof body.issueKey !== "string" || typeof body.agentName !== "string") {
      response.status(400).json({ error: "tenant, approver, issueKey and agentName are required" });
      return;
    }
    let unitId: string | undefined;
    if (typeof body.unit === "string" && body.unit.trim()) {
      // The person asked for a specific machine: it must exist in that class.
      const classKey = typeof body.classKey === "string" ? body.classKey : "";
      const units = MACHINE_CLASSES[classKey] ? store.units(creds.tenantId, classKey) : [];
      const unit = findUnit(units, body.unit, MACHINE_CLASSES[classKey]);
      if (!unit) {
        const names = units.map((candidate) => `${candidate.label} (${candidate.unitId})`).join(", ");
        response.status(422).json({
          error: `There is no ${MACHINE_CLASSES[classKey] ?? "machine"} called "${body.unit.slice(0, 40)}".${names ? ` Units: ${names}.` : ""}`,
        });
        return;
      }
      unitId = unit.unitId;
    }
    const actingFor =
      typeof body.actingForAccountId === "string" && accountIdPattern.test(body.actingForAccountId) ? body.actingForAccountId : undefined;
    assignments.announce(
      creds.tenantId,
      body.issueKey,
      { agentName: body.agentName.slice(0, 60), unitId, ...(actingFor ? { actingFor } : {}) },
      approver,
    );
    response.status(204).end();
  });

  /** Each job of a machine type once, as the first unit offering it describes it. */
  const jobsOf = (tenantId: string, classKey: string): JobSpec[] => {
    const jobs: JobSpec[] = [];
    for (const unit of store.units(tenantId, classKey))
      for (const job of unit.jobs) if (!jobs.some((known) => known.id === job.id)) jobs.push(job);
    return jobs;
  };

  // Machine list for the Rovo agent and the work item panel (any user of the site).
  app.post("/forge/machines", auth, express.json(), (request, response) => {
    const creds = forgeCredentials(request);
    if (!creds.tenantId) {
      response.status(400).json({ error: "tenant required" });
      return;
    }
    const tenantId = creds.tenantId;
    response.json({
      classes: Object.entries(MACHINE_CLASSES).map(([key, name]) => {
        const units = store.units(tenantId, key).map((unit) => ({
          unitId: unit.unitId,
          label: unit.label,
          state: options.isOnline?.(tenantId, unit.unitId) === false ? "offline" : unit.state,
          reason: unit.reason,
        }));
        return {
          key,
          name,
          restricted: store.operators(tenantId, key).length > 0,
          units,
          free: units.filter((unit) => unit.state === "ready").length,
          jobs: jobsOf(tenantId, key),
        };
      }),
    });
  });

  // The Legion machines page (any signed-in person): one row per machine.
  // States are the four people use: free, running, needs help, out of service (offline counts).
  app.post("/forge/board", auth, express.json(), (request, response) => {
    const tenantId = forgeCredentials(request).tenantId;
    if (!tenantId) {
      response.status(400).json({ error: "tenant required" });
      return;
    }
    const live = jobs.liveRunsByUnit(tenantId);
    const machines = Object.entries(MACHINE_CLASSES).flatMap(([classKey, className]) =>
      store.units(tenantId, classKey).map((unit) => {
        const online = options.isOnline?.(tenantId, unit.unitId) !== false;
        const held = live.get(unit.unitId);
        const run = held ? store.run(held.runId) : undefined;
        const state = !online || unit.state === "out-of-service"
          ? "out-of-service"
          : held?.helpIssueKey || held?.waiting
            ? "needs-help"
            : held || unit.state === "busy"
              ? "running"
              : "free";
        return {
          unitId: unit.unitId,
          label: unit.label,
          classKey,
          className,
          state,
          reason: !online ? "Its computer is offline." : unit.state === "out-of-service" ? unit.reason : null,
          issueKey: held?.issueKey ?? null,
          helpIssueKey: held?.helpIssueKey ?? null,
          askedBy: run
            ? run.requesterKind
              ? { name: run.requesterName ?? (run.requesterKind === "automation" ? "An automation rule" : "An app") }
              : run.requestedBy
                ? { accountId: run.requestedBy, viaAgent: run.viaAgent ?? null }
                : null
            : null,
          // Who answers for the machine on this site: the admin who approved it (Legion, for its practice machine).
          owner: unit.approvedBy === "connected before approval existed" ? null : unit.approvedBy && accountIdPattern.test(unit.approvedBy) ? { accountId: unit.approvedBy } : unit.approvedBy ? { name: unit.approvedBy } : null,
          computer: store.unitComputer(tenantId, unit.unitId),
        };
      }),
    );
    response.json({ machines });
  });

  app.post("/forge/self-check", auth, express.json(), async (request, response) => {
    const creds = forgeCredentials(request);
    const body = (request.body ?? {}) as { unitId?: unknown; repairIssueKey?: unknown; actorAccountId?: unknown };
    if (!creds.tenantId || typeof body.unitId !== "string") {
      response.status(400).json({ error: "tenant and unitId are required" });
      return;
    }
    const token = creds.systemToken ? appTokens.source(creds.tenantId, creds.systemToken) : creds.userToken;
    const jira = creds.apiBaseUrl && token ? new JiraClient(creds.apiBaseUrl, token, options.jiraFetch) : undefined;
    const result = await jobs.requestSelfCheck(creds.tenantId, body.unitId, {
      jira,
      repairIssueKey: typeof body.repairIssueKey === "string" ? body.repairIssueKey : undefined,
      byAccountId: typeof body.actorAccountId === "string" && accountIdPattern.test(body.actorAccountId) ? body.actorAccountId : null,
    });
    response.json(result);
  });

  // Hourly scheduled trigger + install/upgrade events (manifest: legion-refresh).
  // The call itself is the point: keepToken has stored the fresh app token.
  app.post("/forge/refresh", auth, express.json(), (request, response) => {
    const creds = forgeCredentials(request);
    if (creds.tenantId) {
      if (creds.apiBaseUrl) store.upsertTenant(creds.tenantId, { apiBaseUrl: creds.apiBaseUrl });
      options.log?.info({ tenantId: creds.tenantId, minutesLeft: appTokens.minutesLeft(creds.tenantId) }, "[tokens] refreshed");
      // Work items whose runs ended without their searchable data get it now.
      catchUpRunData(creds.tenantId, creds.apiBaseUrl);
    }
    response.status(200).json({});
  });

  // --- Forge triggers ---------------------------------------------------------
  const issueKeyPattern = /^[A-Z][A-Z0-9_]{0,49}-[1-9][0-9]{0,9}$/;
  const optionalText = (value: unknown, max: number) => (typeof value === "string" && value ? value.slice(0, max) : null);

  app.post("/forge/assigned", auth, express.json(), (request, response) => {
    const creds = forgeCredentials(request);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const { issueKey, classKey, agentAccountId, actorAccountId } = body;
    if (
      !creds.tenantId ||
      !creds.apiBaseUrl ||
      !creds.systemToken ||
      typeof issueKey !== "string" ||
      !issueKeyPattern.test(issueKey) ||
      typeof classKey !== "string" ||
      !(classKey in MACHINE_CLASSES) ||
      typeof agentAccountId !== "string" ||
      !accountIdPattern.test(agentAccountId) ||
      (actorAccountId !== undefined && actorAccountId !== null && (typeof actorAccountId !== "string" || !accountIdPattern.test(actorAccountId)))
    ) {
      response.status(400).json({ error: "tenant, app token, issueKey, classKey and agentAccountId are required" });
      return;
    }
    store.upsertTenant(creds.tenantId, { apiBaseUrl: creds.apiBaseUrl });
    options.watcher?.notice({
      tenantId: creds.tenantId,
      apiBaseUrl: creds.apiBaseUrl,
      token: creds.systemToken,
      issueKey,
      classKey,
      agentAccountId,
      actor: {
        accountId: (actorAccountId as string | undefined) ?? null,
        accountType: optionalText(body.actorType, 20),
        displayName: optionalText(body.actorName, 80),
      },
      assignedAt: new Date().toISOString(),
    });
    response.status(202).json({ watching: true });
  });

  // --- the panel on a work item (job form now, run card later) ---------------------
  // What the panel shows: the machines this site has, the jobs each offers with
  // their limits, and the work item's latest run with what it is doing now.
  app.post("/forge/panel", auth, express.json(), (request, response) => {
    const creds = forgeCredentials(request);
    const issueKey = (request.body ?? {}).issueKey;
    if (!creds.tenantId || typeof issueKey !== "string" || !issueKeyPattern.test(issueKey)) {
      response.status(400).json({ error: "tenant and issueKey are required" });
      return;
    }
    const tenantId = creds.tenantId;
    const classes = Object.entries(MACHINE_CLASSES)
      .map(([key, name]) => {
        const units = store.units(tenantId, key).map((unit) => ({
          unitId: unit.unitId,
          label: unit.label,
          state: options.isOnline?.(tenantId, unit.unitId) === false ? "offline" : unit.state,
          jobs: unit.jobs.map((job) => job.id),
        }));
        return { key, name, restricted: store.operators(tenantId, key).length > 0, units, jobs: jobsOf(tenantId, key) };
      })
      .filter((machineClass) => machineClass.units.length);
    const latest = store.runsForIssueSince(tenantId, issueKey, "1970-01-01")[0];
    const live = jobs.liveState(tenantId, issueKey);
    const unit = latest?.unitId ? store.unit(tenantId, latest.unitId) : undefined;
    const allEvents = latest ? store.runEvents(latest.id) : [];
    const steps = latest ? allEvents.filter((event) => ["job", "progress", "ask", "suggest", "answer", "help", "helped", "assigned", "queued", "failed", "fault"].includes(event.kind)) : [];
    // detail: the whole step log, for agents (MCP get_run_result) that need to read why a run failed.
    const detail = (request.body ?? {}).detail === true;
    response.json({
      classes,
      run: latest
        ? {
            className: MACHINE_CLASSES[latest.classKey] ?? latest.classKey,
            classKey: latest.classKey,
            // The machine's own state now (Free / Running / Out of service), kept apart from the run's outcome.
            unit: unit
              ? {
                  unitId: unit.unitId,
                  label: unit.label,
                  state: options.isOnline?.(tenantId, unit.unitId) === false ? "offline" : unit.state,
                }
              : null,
            outcome: latest.outcome,
            live: Boolean(live),
            // Result files or the run record still on their way to the work item.
            saving: jobs.isWriting(tenantId, issueKey),
            queued: live?.queued ?? false,
            question: live?.question ?? null,
            // An AI agent's pick for that question, waiting for a person's approval.
            suggestion: live?.suggestion
              ? { agentName: live.suggestion.agentName, answer: live.suggestion.answer, reason: live.suggestion.reason, at: live.suggestion.at }
              : null,
            help: live?.help ?? null,
            startedAt: latest.startedAt,
            endedAt: latest.endedAt,
            summary: latest.summary,
            repairIssueKey: latest.repairIssueKey,
            lastStep: steps.at(-1)?.text ?? null,
            // Who started it, as the run record says it (the panel shows people by name and avatar).
            by: {
              kind: latest.requesterKind
                ? latest.requesterKind
                : !latest.viaAgent
                  ? "person"
                  : latest.actingFor
                    ? "proposed"
                    : latest.viaAgent.endsWith(VIA_MCP)
                      ? "agent-for"
                      : "agent-approved",
              accountId: latest.requestedBy,
              actingFor: latest.actingFor ?? null,
              agentName: latest.viaAgent,
              name: latest.requesterName ?? null,
            },
            // What it was asked to do, in the words the person approved.
            job: allEvents.find((event) => event.kind === "job")?.text.replace(/^Job: /, "") ?? null,
            files: allEvents.filter((event) => event.kind === "artifact").map((event) => event.text.replace(/^Result: /, "")),
            ...(detail ? { steps: steps.slice(-100).map((event) => ({ at: event.at, kind: event.kind, text: event.text })) } : {}),
          }
        : null,
    });
  });

  // One machine's recent runs, newest first (MCP get_machine_history). Forge shows an
  // agent only the runs on work items its person can see.
  app.post("/forge/machine-history", auth, express.json(), (request, response) => {
    const creds = forgeCredentials(request);
    const body = (request.body ?? {}) as { machine?: unknown; limit?: unknown };
    if (!creds.tenantId || typeof body.machine !== "string" || !body.machine.trim()) {
      response.status(400).json({ error: "Name the machine, such as cfd-01 or CFD Server 1 (from list_machines)." });
      return;
    }
    const all = store.units(creds.tenantId);
    const unit = findUnit(all, body.machine, undefined);
    if (!unit) {
      const names = all.map((candidate) => `${candidate.label} (${candidate.unitId})`).join(", ");
      response.status(404).json({ error: `There is no machine called "${body.machine.slice(0, 40)}".${names ? ` Machines: ${names}.` : ""}` });
      return;
    }
    const limit = typeof body.limit === "number" && body.limit > 0 ? Math.min(Math.floor(body.limit), 50) : 20;
    const runs = store.runsForUnit(creds.tenantId, unit.unitId, limit).map((run) => {
      const job = store.runEvents(run.id).find((event) => event.kind === "job")?.text.replace(/^Job: /, "") ?? null;
      return {
        issueKey: run.issueKey,
        outcome: STATE_WORDS[run.outcome] ?? run.outcome,
        job,
        summary: run.summary,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        by: run.requestedBy,
        agent: run.viaAgent,
        repairIssueKey: run.repairIssueKey,
      };
    });
    response.json({
      machine: {
        unitId: unit.unitId,
        label: unit.label,
        type: MACHINE_CLASSES[unit.classKey] ?? unit.classKey,
        state: options.isOnline?.(creds.tenantId, unit.unitId) === false ? "offline" : unit.state,
        reason: unit.reason,
      },
      runs,
    });
  });

  app.post("/forge/job-check", auth, express.json({ limit: "16kb" }), (request, response) => {
    const creds = forgeCredentials(request);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const values = body.values ?? {};
    if (
      !creds.tenantId ||
      typeof body.classKey !== "string" ||
      !(body.classKey in MACHINE_CLASSES) ||
      typeof body.job !== "string" ||
      typeof values !== "object" ||
      values === null ||
      Array.isArray(values) ||
      !Object.values(values).every((value) => typeof value === "string" && value.length <= 100) ||
      (body.unitId !== undefined && body.unitId !== null && typeof body.unitId !== "string")
    ) {
      response.status(400).json({ error: "tenant, classKey, job and values (text) are required" });
      return;
    }
    response.json(
      jobs.checkJob(creds.tenantId, body.classKey, {
        job: body.job.slice(0, 64),
        values: values as Record<string, string>,
        unitId: (body.unitId as string | undefined) || null,
      }),
    );
  });

  // A help request (label legion-help) moved to a done status: the job carries on, or stops on Won't Do.
  app.post("/forge/help-done", auth, express.json(), async (request, response) => {
    const creds = forgeCredentials(request);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const { issueKey, actorAccountId } = body;
    if (
      !creds.tenantId ||
      typeof issueKey !== "string" ||
      !issueKeyPattern.test(issueKey) ||
      (actorAccountId !== undefined && actorAccountId !== null && (typeof actorAccountId !== "string" || !accountIdPattern.test(actorAccountId)))
    ) {
      response.status(400).json({ error: "tenant and issueKey are required" });
      return;
    }
    const result = await jobs.helpClosed(creds.tenantId, issueKey, {
      byAccountId: (actorAccountId as string | undefined) ?? null,
      resolution: optionalText(body.resolution, 60),
      status: optionalText(body.status, 60),
    });
    response.json({ result });
  });

  app.post("/forge/comment", auth, express.json({ limit: "256kb" }), (request, response) => {
    const creds = forgeCredentials(request);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const { issueKey, authorAccountId, text } = body;
    if (
      !creds.tenantId ||
      typeof issueKey !== "string" ||
      !issueKeyPattern.test(issueKey) ||
      typeof authorAccountId !== "string" ||
      !accountIdPattern.test(authorAccountId) ||
      typeof text !== "string"
    ) {
      response.status(400).json({ error: "tenant, issueKey, authorAccountId and text are required" });
      return;
    }
    const result = jobs.answerFromComment(creds.tenantId, issueKey, authorAccountId, text.trim().slice(0, 4000) || "(empty reply)");
    response.json({ result });
  });

  // An AI agent (MCP suggest_answer) picks an answer to the machine's question.
  // It is only a suggestion: the machine gets it when a person approves it.
  app.post("/forge/suggest-answer", auth, express.json({ limit: "64kb" }), (request, response) => {
    const creds = forgeCredentials(request);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const { issueKey, agentName, answer, reason, actingForAccountId } = body;
    if (
      !creds.tenantId ||
      typeof issueKey !== "string" ||
      !issueKeyPattern.test(issueKey) ||
      typeof agentName !== "string" ||
      !agentName.trim() ||
      typeof answer !== "string" ||
      !answer.trim() ||
      (actingForAccountId !== undefined && actingForAccountId !== null && (typeof actingForAccountId !== "string" || !accountIdPattern.test(actingForAccountId)))
    ) {
      response.status(400).json({ error: "tenant, issueKey, agentName and answer are required" });
      return;
    }
    const result = jobs.suggestAnswer(creds.tenantId, issueKey, {
      agentName: agentName.trim().slice(0, 60),
      actingFor: (actingForAccountId as string | undefined) ?? null,
      actingForName: optionalText(body.actingForName, 80),
      answer: answer.trim().slice(0, 500),
      reason: typeof reason === "string" ? reason.trim().slice(0, 1000) : "",
    });
    response.json(result);
  });

  // A person answers in Legion's panel: their own answer, or an agent's suggestion approved.
  app.post("/forge/answer", auth, express.json({ limit: "64kb" }), (request, response) => {
    const creds = forgeCredentials(request);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const { issueKey, actorAccountId } = body;
    if (
      !creds.tenantId ||
      typeof issueKey !== "string" ||
      !issueKeyPattern.test(issueKey) ||
      typeof actorAccountId !== "string" ||
      !accountIdPattern.test(actorAccountId) ||
      (body.approveSuggestion !== true && (typeof body.text !== "string" || !body.text.trim()))
    ) {
      response.status(400).json({ error: "tenant, issueKey, actorAccountId and an answer are required" });
      return;
    }
    const result = jobs.answerFromPanel(creds.tenantId, issueKey, {
      accountId: actorAccountId,
      name: optionalText(body.actorName, 80),
      ...(body.approveSuggestion === true ? { approveSuggestion: true } : { text: (body.text as string).slice(0, 4000) }),
    });
    response.json({ result });
  });

  // --- admin (called from the Forge admin page; caller must be a Jira admin) ---
  const requireAdmin = async (request: express.Request, response: express.Response) => {
    const creds = forgeCredentials(request);
    if (!creds.tenantId || !creds.apiBaseUrl || !creds.userToken) {
      response.status(401).json({ error: "user token required" });
      return undefined;
    }
    const isAdmin = await new JiraClient(creds.apiBaseUrl, creds.userToken, options.jiraFetch).isAdmin();
    if (!isAdmin) {
      response.status(403).json({ error: "Jira admin permission required" });
      return undefined;
    }
    store.upsertTenant(creds.tenantId, { apiBaseUrl: creds.apiBaseUrl });
    return creds.tenantId;
  };

  // "Connect a machine": a short code the Bridge swaps for its credential (see /pair).
  app.post("/forge/admin/pairing-code", auth, express.json(), async (request, response) => {
    const tenantId = await requireAdmin(request, response);
    if (!tenantId) return;
    const label = String((request.body ?? {}).label ?? "").trim().slice(0, 80) || "Bridge";
    const expiresAt = new Date(Date.now() + CODE_TTL_MS);
    let code = newPairingCode();
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        store.addPairingCode({ code, tenantId, label, createdBy: forgeCredentials(request).principal ?? null, expiresAt });
        break;
      } catch {
        code = newPairingCode(); // a clash with a live code: draw again
      }
    }
    response.json({ code: showCode(code), expiresAt: expiresAt.toISOString(), minutes: CODE_TTL_MS / 60_000 });
  });

  app.post("/forge/admin/overview", auth, express.json(), async (request, response) => {
    const tenantId = await requireAdmin(request, response);
    if (!tenantId) return;
    response.json({
      classes: Object.entries(MACHINE_CLASSES).map(([key, name]) => ({
        key,
        name,
        operators: store.operators(tenantId, key),
        units: store.units(tenantId, key).map((unit) => ({
          ...unit,
          state: options.isOnline?.(tenantId, unit.unitId) === false ? "offline" : unit.state,
          recentRuns: store.runsForUnit(tenantId, unit.unitId, 5),
        })),
      })),
      repairProjectKey: store.tenant(tenantId)?.repairProjectKey ?? null,
      practice: { enabled: options.practice?.isEnabled(tenantId) ?? false, label: PRACTICE_UNIT.label, unitId: PRACTICE_UNIT.unitId },
      // New machines waiting for approval, with what their owner allows (the ceiling an admin can narrow).
      pending: store.pendingUnits(tenantId).map((unit) => ({
        unitId: unit.unitId,
        label: unit.label,
        classKey: unit.classKey in MACHINE_CLASSES ? unit.classKey : null,
        connector: unit.connector ?? null,
        computer: store.unitComputer(tenantId, unit.unitId),
        online: options.isOnline?.(tenantId, unit.unitId) ?? false,
        jobs: unit.announcedJobs,
      })),
    });
  });

  // Approving a new machine: until then it is connected but takes no work.
  app.post("/forge/admin/approve", auth, express.json(), async (request, response) => {
    const tenantId = await requireAdmin(request, response);
    if (!tenantId) return;
    const body = (request.body ?? {}) as { unitId?: unknown; classKey?: unknown; label?: unknown; jobs?: unknown };
    const unit = typeof body.unitId === "string" ? store.unit(tenantId, body.unitId) : undefined;
    if (!unit) {
      response.status(404).json({ error: "That machine isn't connected to this site any more." });
      return;
    }
    if (typeof body.classKey !== "string" || !(body.classKey in MACHINE_CLASSES)) {
      response.status(400).json({ error: "Choose the machine's type." });
      return;
    }
    const label = typeof body.label === "string" ? body.label.trim().slice(0, 80) : "";
    if (!label) {
      response.status(400).json({ error: "Give the machine a name people will know it by." });
      return;
    }
    const clash = store.units(tenantId).find((other) => other.unitId !== unit.unitId && other.label.toLowerCase() === label.toLowerCase());
    if (clash) {
      response.status(400).json({ error: `${clash.unitId} is already called "${clash.label}". Choose another name.` });
      return;
    }
    const scope = checkScope(unit.announcedJobs, body.jobs, label);
    if (!scope.ok) {
      response.status(400).json({ error: scope.message });
      return;
    }
    store.approveUnit(tenantId, unit.unitId, { classKey: body.classKey, label, scope: scope.scope, approvedBy: forgeCredentials(request).principal ?? null });
    jobs.pump(tenantId);
    response.json({ approved: true, unitId: unit.unitId, label, classKey: body.classKey });
  });

  // Turning a new machine away: it is forgotten; if its computer connects again it waits here again.
  app.post("/forge/admin/decline", auth, express.json(), async (request, response) => {
    const tenantId = await requireAdmin(request, response);
    if (!tenantId) return;
    const unitId = (request.body ?? {}).unitId;
    const unit = typeof unitId === "string" ? store.unit(tenantId, unitId) : undefined;
    if (!unit || unit.approved) {
      response.status(404).json({ error: "That machine isn't waiting for approval." });
      return;
    }
    store.removeUnit(tenantId, unit.unitId);
    response.json({ declined: true, unitId: unit.unitId });
  });

  // Removing a machine: it takes no more work and leaves the list. Its past runs stay on
  // their work items. If its computer announces it again, it waits for approval again.
  app.post("/forge/admin/remove", auth, express.json(), async (request, response) => {
    const tenantId = await requireAdmin(request, response);
    if (!tenantId) return;
    const unitId = (request.body ?? {}).unitId;
    const unit = typeof unitId === "string" ? store.unit(tenantId, unitId) : undefined;
    if (!unit || !unit.approved) {
      response.status(404).json({ error: "That machine isn't on this site any more." });
      return;
    }
    if (unit.unitId === PRACTICE_UNIT.unitId && options.practice?.isEnabled(tenantId)) {
      response.status(400).json({ error: `Remove the ${PRACTICE_UNIT.label} with "Remove the practice machine" below.` });
      return;
    }
    if (jobs.hasWorkFor(tenantId, unit.unitId)) {
      response.status(409).json({ error: `${unit.label} has a job running or queued for it. Remove it when that finishes.` });
      return;
    }
    store.removeUnit(tenantId, unit.unitId);
    const online = options.isOnline?.(tenantId, unit.unitId) === true;
    response.json({
      removed: true,
      unitId: unit.unitId,
      label: unit.label,
      message: `${unit.label} (${unit.unitId}) is removed. Its past runs stay on their work items.${
        online ? " Its computer is still connected: take it out of that computer's Bridge settings too, or it comes back here waiting for approval." : ""
      }`,
    });
  });

  // "Add a practice machine": a Simulation Server Legion hosts for this site (see practice.ts).
  app.post("/forge/admin/practice", auth, express.json(), async (request, response) => {
    const tenantId = await requireAdmin(request, response);
    if (!tenantId) return;
    if (!options.practice) {
      response.status(503).json({ error: "Practice machines aren't available on this Legion server." });
      return;
    }
    if ((request.body ?? {}).enabled === false) {
      const result = options.practice.disable(tenantId);
      if (!result.ok) {
        response.status(409).json({ error: result.message });
        return;
      }
      response.json({ enabled: false });
      return;
    }
    options.practice.enable(tenantId, forgeCredentials(request).principal ?? null);
    response.json({ enabled: true, label: PRACTICE_UNIT.label, unitId: PRACTICE_UNIT.unitId });
  });

  app.post("/forge/admin/settings", auth, express.json(), async (request, response) => {
    const tenantId = await requireAdmin(request, response);
    if (!tenantId) return;
    const body = (request.body ?? {}) as { classKey?: unknown; operators?: unknown; repairProjectKey?: unknown };
    if (typeof body.classKey === "string" && body.classKey in MACHINE_CLASSES && Array.isArray(body.operators))
      store.setOperators(tenantId, body.classKey, body.operators.filter((id): id is string => typeof id === "string"));
    if (body.repairProjectKey === null || typeof body.repairProjectKey === "string")
      store.setRepairProject(tenantId, (body.repairProjectKey as string | null) || null);
    response.status(204).end();
  });

  app.use((_request, response) => {
    response.status(404).end();
  });
  return app;
}
