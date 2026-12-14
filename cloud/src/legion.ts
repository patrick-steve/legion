// Wires Legion Cloud together: store + bridge hub + job engine + HTTP/WS server.

import { createServer as createHttpServer, type Server } from "node:http";
import { BridgeHub } from "./bridges.ts";
import { JobManager } from "./jobs.ts";
import { AgentAssignments, createServer, MACHINE_CLASSES, type ServerOptions } from "./server.ts";
import { Store } from "./store.ts";
import { AppTokens } from "./tokens.ts";
import { AssignmentWatcher } from "./watcher.ts";
import { PracticeHost } from "./practice.ts";
import type { AdapterFactory } from "../../bridge/src/bridge.ts";

type Logger = {
  info(object: unknown, message: string): void;
  warn(object: unknown, message: string): void;
};

export type LegionOptions = {
  appId: string;
  dbPath?: string;
  log?: Logger;
  jiraFetch?: typeof fetch;
  authMiddleware?: ServerOptions["authMiddleware"];
  selfCheckTimeoutMs?: number;
  /** Grace period before Legion starts a run Jira did not start (default 20s). */
  watcherGraceMs?: number;
  pairingLimiter?: ServerOptions["pairingLimiter"];
  /** Tests replace the practice machine's adapters (the server runs OpenFOAM). */
  practiceAdapters?: Record<string, AdapterFactory>;
};

export type Legion = {
  store: Store;
  hub: BridgeHub;
  jobs: JobManager;
  assignments: AgentAssignments;
  watcher: AssignmentWatcher;
  appTokens: AppTokens;
  /** Practice machines Legion hosts; start() once the HTTP server is listening. */
  practice: PracticeHost;
  http: Server;
  close(): Promise<void>;
};

export function createLegion(options: LegionOptions): Legion {
  const log = options.log ?? { info: () => {}, warn: () => {} };
  const store = new Store(options.dbPath);
  const hub = new BridgeHub(store, log);
  const jobs = new JobManager({
    store,
    link: hub,
    classNames: MACHINE_CLASSES,
    log,
    selfCheckTimeoutMs: options.selfCheckTimeoutMs,
  });
  hub.bindJobs(jobs);
  const assignments = new AgentAssignments();
  const appTokens = new AppTokens();
  const watcher = new AssignmentWatcher({
    store,
    jobs,
    jiraFetch: options.jiraFetch,
    graceMs: options.watcherGraceMs,
    log,
    appTokens,
    viaAgentFor: (tenantId, issueKey, approver) => assignments.take(tenantId, issueKey, approver),
  });
  const practice = new PracticeHost({ store, log, adapters: options.practiceAdapters });
  const app = createServer({
    appId: options.appId,
    store,
    jobs,
    assignments,
    watcher,
    appTokens,
    practice,
    log,
    jiraFetch: options.jiraFetch,
    authMiddleware: options.authMiddleware,
    pairingLimiter: options.pairingLimiter,
    isOnline: (tenantId, unitId) => hub.isOnline(tenantId, unitId),
  });
  const http = createHttpServer(app);
  const wss = hub.attach(http);
  return {
    store,
    hub,
    jobs,
    assignments,
    watcher,
    appTokens,
    practice,
    http,
    async close() {
      watcher.close();
      practice.close();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await jobs.settled();
      store.close();
    },
  };
}
