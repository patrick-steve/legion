// Legion Bridge: dials out to Legion Cloud and runs jobs on local machines.

import {
  type BridgeMessage,
  type CloudMessage,
  PROTOCOL_VERSION,
  parseCloudMessage,
} from "../../protocol/protocol.ts";
import { type Adapter, CanceledError, type UnitConfig } from "./adapter.ts";
import { createShellAdapter } from "./shell.ts";
import { createSimAdapter } from "./sim.ts";

export const BRIDGE_VERSION = "0.1.0";

export type AdapterFactory = (options: Record<string, unknown>) => Adapter;
export const ADAPTERS: Record<string, AdapterFactory> = { sim: createSimAdapter, shell: createShellAdapter };

export type BridgeConfig = { cloudUrl: string; token: string; units: UnitConfig[] };

type Logger = { info(message: string): void; warn(message: string): void };

type ActiveJob = { unitId: string; abort: AbortController; answer?: (text: string) => void };

export class Bridge {
  private config: BridgeConfig;
  private adapters = new Map<string, Adapter>();
  private log: Logger;
  private socket: WebSocket | undefined;
  private jobs = new Map<string, ActiveJob>();
  private stopped = false;
  private retryMs = 1000;
  private onState: (state: "connected" | "rejected" | "disconnected", detail?: string) => void;

  constructor(
    config: BridgeConfig,
    options: {
      log?: Logger;
      adapters?: Record<string, AdapterFactory>;
      onState?: (state: "connected" | "rejected" | "disconnected", detail?: string) => void;
    } = {},
  ) {
    this.config = config;
    this.log = options.log ?? { info: () => {}, warn: () => {} };
    this.onState = options.onState ?? (() => {});
    const factories = { ...ADAPTERS, ...options.adapters };
    for (const unit of config.units) {
      const factory = factories[unit.adapter];
      if (!factory) throw new Error(`Unknown adapter "${unit.adapter}" for unit ${unit.unitId}`);
      this.adapters.set(unit.unitId, factory(unit.options ?? {}));
    }
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    for (const job of this.jobs.values()) job.abort.abort();
    this.socket?.close();
  }

  private send(message: BridgeMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private connect(): void {
    const url = this.config.cloudUrl.replace(/^http/, "ws").replace(/\/+$/, "") + "/bridge";
    const socket = new WebSocket(url);
    this.socket = socket;
    let rejected = false;
    socket.addEventListener("open", () => {
      this.send({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        bridgeToken: this.config.token,
        bridgeVersion: BRIDGE_VERSION,
        units: this.config.units.map(({ unitId, classKey, label, adapter }) => ({ unitId, classKey, label, adapter })),
      });
    });
    socket.addEventListener("message", (event) => {
      const message = parseCloudMessage(String(event.data));
      if (!message) return;
      if (message.type === "reject") rejected = true;
      this.handle(message);
    });
    socket.addEventListener("close", () => {
      for (const job of this.jobs.values()) job.abort.abort();
      this.jobs.clear();
      if (rejected) {
        this.stopped = true;
        return;
      }
      this.onState("disconnected");
      if (this.stopped) return;
      this.log.warn(`[bridge] disconnected; retrying in ${Math.round(this.retryMs / 1000)}s`);
      setTimeout(() => {
        if (!this.stopped) this.connect();
      }, this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 30_000);
    });
    socket.addEventListener("error", () => {
      // "close" follows and handles the retry.
    });
  }

  private handle(message: CloudMessage): void {
    switch (message.type) {
      case "welcome":
        this.retryMs = 1000;
        this.log.info(`[bridge] connected (${this.config.units.length} machine(s))`);
        this.onState("connected", message.tenantId);
        return;
      case "reject":
        this.log.warn(`[bridge] rejected by Legion Cloud: ${message.reason}`);
        this.onState("rejected", message.reason);
        return;
      case "job-start":
        void this.runJob(message.jobId, message.unitId, message.request);
        return;
      case "job-answer":
        this.jobs.get(message.jobId)?.answer?.(message.text);
        return;
      case "job-cancel":
        this.jobs.get(message.jobId)?.abort.abort();
        return;
      case "run-self-check":
        void this.selfCheck(message.unitId);
        return;
    }
  }

  private async runJob(jobId: string, unitId: string, request: Parameters<Adapter["run"]>[0]): Promise<void> {
    const adapter = this.adapters.get(unitId);
    if (!adapter) {
      this.send({ type: "job-event", jobId, event: { kind: "fault", reason: `Unknown unit ${unitId}` } });
      return;
    }
    const job: ActiveJob = { unitId, abort: new AbortController() };
    this.jobs.set(jobId, job);
    this.log.info(`[bridge] ${unitId} starting ${request.issueKey}`);
    try {
      const outcome = await adapter.run(request, {
        signal: job.abort.signal,
        emit: (event) => this.send({ type: "job-event", jobId, event }),
        ask: (question) =>
          new Promise<string>((resolve, reject) => {
            job.answer = (text) => {
              job.answer = undefined;
              resolve(text);
            };
            job.abort.signal.addEventListener("abort", () => reject(new CanceledError()), { once: true });
            this.send({ type: "job-event", jobId, event: { kind: "ask", question } });
          }),
      });
      if (!job.abort.signal.aborted) this.send({ type: "job-event", jobId, event: outcome });
      this.log.info(`[bridge] ${unitId} ${outcome.kind} ${request.issueKey}`);
    } catch (error) {
      if (error instanceof CanceledError || job.abort.signal.aborted) {
        this.log.info(`[bridge] ${unitId} canceled ${request.issueKey}`);
      } else {
        const reason = error instanceof Error ? error.message : String(error);
        this.send({ type: "job-event", jobId, event: { kind: "fault", reason } });
      }
    } finally {
      this.jobs.delete(jobId);
    }
  }

  private async selfCheck(unitId: string): Promise<void> {
    const adapter = this.adapters.get(unitId);
    if (!adapter) return;
    try {
      const result = await adapter.selfCheck();
      this.send({ type: "self-check-result", unitId, ...result });
    } catch (error) {
      this.send({ type: "self-check-result", unitId, passed: false, detail: String(error) });
    }
  }
}
