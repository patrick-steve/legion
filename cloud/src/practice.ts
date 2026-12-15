// The practice machine: a Simulation Server that Legion itself hosts, so a site
// can try Legion with no hardware and no terminal. A Jira admin clicks "Add a
// practice machine" on Legion's admin page and the site gets "Practice Server"
// (practice-01), running real OpenFOAM on Legion's own server.
//
// It is not a shortcut around the product: it is an ordinary Legion Bridge with
// the built-in OpenFOAM connector, connected over the same WebSocket, paired to
// that one site, and refused anything past its limits by the same checks as a
// customer's Bridge. Legion is its owner, so Legion sets tighter limits (each
// run takes seconds), and runs from every site take turns on the shared server.
// A customer's own machines still join with `npx legion-bridge --code`.
//
// Its credential is never stored: a fresh one is issued (and the old one
// revoked) each time Legion Cloud starts the practice Bridge.

import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Adapter } from "../../bridge/src/adapter.ts";
import { ADAPTERS, Bridge, type AdapterFactory } from "../../bridge/src/bridge.ts";
import { builtinConnectorPath } from "../../bridge/src/state.ts";
import { newBridgeCredential } from "./pairing.ts";
import type { Store } from "./store.ts";

export const PRACTICE_UNIT = { unitId: "practice-01", classKey: "simulation-server", label: "Practice Server" } as const;
export const PRACTICE_BRIDGE_LABEL = "Legion practice machine";

/** Legion's limits as the practice server's owner: at most 40 × 40 cells, 2 s simulated, 4,000 steps. */
const PRACTICE_LIMITS: Record<string, { min?: number; max?: number }> = {
  mesh: { max: 40 },
  endTime: { max: 2 },
  deltaT: { min: 0.0005 },
};

type Json = Record<string, any>;

/** The built-in OpenFOAM connector, with the practice server's limits and its commands made absolute. */
export function practiceConnector(): Json {
  const path = builtinConnectorPath("openfoam");
  const dir = dirname(path);
  const raw = JSON.parse(readFileSync(path, "utf8")) as Json;
  const expand = (command: string[]) => command.map((part) => part.replaceAll("${CONNECTOR_DIR}", dir));
  return {
    ...raw,
    id: "openfoam-practice",
    label: "OpenFOAM lid-driven cavity (Legion's practice server)",
    jobs: (raw.jobs as Json[]).map((job) => ({
      ...job,
      values: Object.fromEntries(Object.entries(job.values as Json).map(([key, spec]) => [key, { ...spec, ...(PRACTICE_LIMITS[key] ?? {}) }])),
      ...(job.run?.command ? { run: { ...job.run, command: expand(job.run.command) } } : {}),
    })),
    ...(raw.selfCheck?.command ? { selfCheck: { ...raw.selfCheck, command: expand(raw.selfCheck.command) } } : {}),
  };
}

/** One run at a time on the shared server, whichever site it comes from. */
class Turns {
  private tail: Promise<unknown> = Promise.resolve();
  private active = 0;
  async take<T>(work: () => Promise<T>, onWait?: () => void): Promise<T> {
    if (this.active > 0) onWait?.();
    this.active++;
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => (release = resolve));
    try {
      await previous;
      return await work();
    } finally {
      this.active--;
      release();
    }
  }
}

const sharing =
  (factory: AdapterFactory, turns: Turns): AdapterFactory =>
  (options) => {
    const adapter = factory(options);
    const shared: Adapter = {
      run: (request, context) =>
        turns.take(
          () => adapter.run(request, context),
          () => context.emit({ kind: "progress", text: "Waiting for Legion's shared practice server: another site's run is on it." }),
        ),
      selfCheck: () => turns.take(() => adapter.selfCheck()),
    };
    return shared;
  };

type Logger = { info(object: unknown, message: string): void; warn(object: unknown, message: string): void };

export class PracticeHost {
  private store: Store;
  private log: Logger;
  private adapters: Record<string, AdapterFactory>;
  private bridges = new Map<string, Bridge>();
  private cloudUrl: string | undefined;
  private turns = new Turns();
  /** When each site's practice Bridge was last started: a fresh one gets a minute to connect. */
  private startedAt = new Map<string, number>();

  constructor(options: { store: Store; log?: Logger; adapters?: Record<string, AdapterFactory> }) {
    this.store = options.store;
    this.log = options.log ?? { info: () => {}, warn: () => {} };
    // Tests replace the command adapter; on the server it runs OpenFOAM.
    const base = { ...ADAPTERS, ...options.adapters };
    this.adapters = Object.fromEntries(Object.entries(base).map(([kind, factory]) => [kind, sharing(factory, this.turns)]));
  }

  /** Starts the practice Bridges of every site that has one, once Legion Cloud is listening. */
  start(cloudUrl: string): void {
    this.cloudUrl = cloudUrl;
    for (const tenantId of this.store.practiceTenants()) this.connect(tenantId);
  }

  /**
   * How many sites' practice machines are enabled but not connected (after a
   * minute's grace to connect). /healthz reports it, so an outside uptime monitor
   * sees the judges' easiest path breaking, not only Legion Cloud going down.
   */
  offline(isOnline: (tenantId: string, unitId: string) => boolean, now = Date.now()): number {
    return this.store
      .practiceTenants()
      .filter((tenantId) => !isOnline(tenantId, PRACTICE_UNIT.unitId) && now - (this.startedAt.get(tenantId) ?? 0) > 60_000).length;
  }

  isEnabled(tenantId: string): boolean {
    return this.store.hasPractice(tenantId);
  }

  enable(tenantId: string, enabledBy: string | null): void {
    this.store.enablePractice(tenantId, enabledBy);
    this.connect(tenantId);
  }

  /** Removes the site's practice machine. Refused while it is running a job. */
  disable(tenantId: string): { ok: true } | { ok: false; message: string } {
    const unit = this.store.unit(tenantId, PRACTICE_UNIT.unitId);
    if (unit?.state === "busy") return { ok: false, message: "The Practice Server is running a job. Remove it when that finishes." };
    this.bridges.get(tenantId)?.stop();
    this.bridges.delete(tenantId);
    this.store.disablePractice(tenantId);
    this.store.removeBridges(tenantId, PRACTICE_BRIDGE_LABEL);
    this.store.removeUnit(tenantId, PRACTICE_UNIT.unitId);
    return { ok: true };
  }

  private connect(tenantId: string): void {
    if (!this.cloudUrl || this.bridges.has(tenantId)) return;
    const credential = newBridgeCredential();
    this.store.removeBridges(tenantId, PRACTICE_BRIDGE_LABEL);
    // Legion vouches for its own machine: the admin who clicked "Add" has approved it.
    this.store.addBridge(credential, tenantId, PRACTICE_BRIDGE_LABEL, { preapproved: true });
    try {
      const bridge = new Bridge(
        { cloudUrl: this.cloudUrl, token: credential, units: [{ ...PRACTICE_UNIT, connector: practiceConnector() }] },
        {
          adapters: this.adapters,
          log: { info: () => {}, warn: (message) => this.log.warn({ tenantId }, `[practice] ${message}`) },
        },
      );
      bridge.start();
      this.bridges.set(tenantId, bridge);
      this.startedAt.set(tenantId, Date.now());
      this.log.info({ tenantId }, "[practice] started");
    } catch (error) {
      this.log.warn({ tenantId, error: String(error) }, "[practice] could not start");
    }
  }

  close(): void {
    for (const bridge of this.bridges.values()) bridge.stop();
    this.bridges.clear();
  }
}
