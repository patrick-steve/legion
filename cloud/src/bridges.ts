// Bridge connections. A Legion Bridge dials OUT to Legion Cloud over a WebSocket
// and says hello with its pairing token; Cloud maps the token to a tenant and
// registers the units the bridge announced. Units of a disconnected bridge are
// offline (not faulty).

import type { Server as HttpServer } from "node:http";
import { WebSocketServer } from "ws";
import {
  type CloudMessage,
  PROTOCOL_VERSION,
  parseBridgeMessage,
} from "../../protocol/protocol.ts";
import type { BridgeLink, JobManager } from "./jobs.ts";
import type { Store } from "./store.ts";

/** The subset of a WebSocket the hub needs (lets tests use a fake). */
export interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: "message", listener: (data: unknown) => void): unknown;
  on(event: "close", listener: () => void): unknown;
}

type Connection = { socket: SocketLike; tenantId: string; unitIds: string[] };

type Logger = {
  info(object: unknown, message: string): void;
  warn(object: unknown, message: string): void;
};

export class BridgeHub implements BridgeLink {
  private store: Store;
  private jobs: JobManager | undefined;
  private log: Logger;
  /** tenantId|unitId -> connection */
  private byUnit = new Map<string, Connection>();

  constructor(store: Store, log: Logger = { info: () => {}, warn: () => {} }) {
    this.store = store;
    this.log = log;
  }

  /** Set after construction (JobManager needs the hub as its link). */
  bindJobs(jobs: JobManager): void {
    this.jobs = jobs;
  }

  attach(server: HttpServer, path = "/bridge"): WebSocketServer {
    const wss = new WebSocketServer({ server, path, maxPayload: 16 * 1024 * 1024 });
    wss.on("connection", (socket) => this.accept(socket as unknown as SocketLike));
    return wss;
  }

  isOnline(tenantId: string, unitId: string): boolean {
    return this.byUnit.has(`${tenantId}|${unitId}`);
  }

  send(tenantId: string, unitId: string, message: CloudMessage): boolean {
    const connection = this.byUnit.get(`${tenantId}|${unitId}`);
    if (!connection) return false;
    try {
      connection.socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  accept(socket: SocketLike): void {
    let connection: Connection | undefined;
    const helloTimer = setTimeout(() => {
      if (!connection) socket.close(4001, "hello timeout");
    }, 10_000);

    socket.on("message", (data) => {
      const raw = typeof data === "string" ? data : Buffer.from(data as ArrayBuffer).toString("utf8");
      const message = parseBridgeMessage(raw);
      if (!message) {
        this.log.warn({}, "[bridge] invalid message ignored");
        return;
      }
      if (!connection) {
        if (message.type !== "hello") {
          socket.close(4002, "hello first");
          return;
        }
        const info = this.store.bridge(message.bridgeToken);
        const tenantId = info?.tenantId;
        if (!tenantId || message.protocol !== PROTOCOL_VERSION) {
          const reason = !tenantId
            ? "unknown pairing token"
            : `This Legion Bridge is out of date (protocol ${message.protocol}; Legion Cloud needs ${PROTOCOL_VERSION}). Update the Bridge and start it again.`;
          socket.send(JSON.stringify({ type: "reject", reason } satisfies CloudMessage));
          socket.close(4003, "rejected");
          return;
        }
        clearTimeout(helloTimer);
        const pending = this.store.registerUnits(tenantId, message.units, info);
        connection = { socket, tenantId, unitIds: message.units.map((unit) => unit.unitId) };
        for (const unitId of connection.unitIds) {
          // A newer connection for the same unit replaces the old one.
          this.byUnit.set(`${tenantId}|${unitId}`, connection);
        }
        // Machines waiting for a Jira admin's approval are connected but take no work yet.
        socket.send(JSON.stringify({ type: "welcome", tenantId, ...(pending.length ? { pending } : {}) } satisfies CloudMessage));
        this.log.info({ tenantId, units: connection.unitIds, pending }, "[bridge] connected");
        this.jobs?.pump(tenantId);
        return;
      }
      const { tenantId } = connection;
      switch (message.type) {
        case "hello":
          return; // already connected
        case "unit-status":
          if (!connection.unitIds.includes(message.unitId)) return;
          // A machine can report itself out of service while idle; Cloud keeps
          // out-of-service sticky until a self-check passes.
          if (message.state === "out-of-service")
            this.store.setUnitState(tenantId, message.unitId, "out-of-service", message.reason ?? null);
          return;
        case "job-event":
          this.jobs?.onJobEvent(tenantId, message.jobId, message.event);
          return;
        case "self-check-result":
          if (!connection.unitIds.includes(message.unitId)) return;
          this.jobs?.onSelfCheckResult(tenantId, message.unitId, message.passed, message.detail);
          return;
      }
    });

    socket.on("close", () => {
      clearTimeout(helloTimer);
      if (!connection) return;
      const { tenantId } = connection;
      const dropped: string[] = [];
      for (const unitId of connection.unitIds) {
        const key = `${tenantId}|${unitId}`;
        if (this.byUnit.get(key) === connection) {
          this.byUnit.delete(key);
          dropped.push(unitId);
        }
      }
      this.log.info({ tenantId, units: dropped }, "[bridge] disconnected");
      if (dropped.length) this.jobs?.onBridgeDisconnected(tenantId, dropped);
    });
  }
}
