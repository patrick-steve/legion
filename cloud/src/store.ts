// Persistent state for Legion Cloud, in SQLite (node:sqlite, built into Node 24).
// One database serves every tenant; every row carries tenant_id.
//
// Live connection state (which bridge is online right now) is NOT here; that is
// in-memory in bridges.ts. A unit whose bridge is offline is shown as offline.

import { DatabaseSync } from "node:sqlite";
import { type ApprovedScope, type JobSpec, narrowJobs, parseJobSpec } from "../../protocol/connector.ts";
import { hashCredential } from "./pairing.ts";
import type { UnitInfo, UnitState } from "../../protocol/protocol.ts";

export type StoredUnit = UnitInfo & {
  tenantId: string;
  state: Exclude<UnitState, "offline">;
  reason: string | null;
  /** A Jira admin approved it for this site (or Legion did, for its own practice machine). */
  approved: boolean;
  approvedBy: string | null;
  /** What the admin allowed; `jobs` is already narrowed to it. */
  scope: ApprovedScope | null;
  /** The jobs as the machine's owner announced them (the ceiling), before any narrowing. */
  announcedJobs: JobSpec[];
};

/** A paired computer: its site, and whether Legion vouches for its machines (the practice machine). */
export type BridgeInfo = { tenantId: string; hash: string; label: string; preapproved: boolean };

export type RunOutcome =
  | "running"
  | "waiting-for-input"
  | "needs-help"
  | "completed"
  | "failed"
  | "rejected"
  | "canceled";

export type Run = {
  id: string;
  tenantId: string;
  taskId: string;
  issueKey: string;
  classKey: string;
  unitId: string | null;
  requestedBy: string | null; // account id of the human behind the request
  viaAgent: string | null; // display name of the AI agent that assigned it, if any
  /** The person an AI agent proposed the run for, when a person (requestedBy) approved it. */
  actingFor?: string | null;
  /** Who assigned it when it was not a person: an automation rule or another app. */
  requesterKind?: "automation" | "app" | null;
  requesterName?: string | null; // display name for automation / app requesters
  invocationType: string | null;
  startedAt: string;
  endedAt: string | null;
  outcome: RunOutcome;
  summary: string | null;
  repairIssueKey: string | null;
};

export type RunEvent = { runId: string; at: string; kind: string; text: string };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tenants (
  tenant_id TEXT PRIMARY KEY,
  api_base_url TEXT,
  repair_project_key TEXT
);
CREATE TABLE IF NOT EXISTS bridges (
  token TEXT PRIMARY KEY, -- "sha256:<hex>" of the Bridge's credential, never the credential
  tenant_id TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pairing_codes (
  code TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  label TEXT NOT NULL,
  created_by TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE IF NOT EXISTS units (
  tenant_id TEXT NOT NULL,
  unit_id TEXT NOT NULL,
  class_key TEXT NOT NULL,
  label TEXT NOT NULL,
  adapter TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'ready',
  reason TEXT,
  PRIMARY KEY (tenant_id, unit_id)
);
CREATE TABLE IF NOT EXISTS operators (
  tenant_id TEXT NOT NULL,
  class_key TEXT NOT NULL,
  account_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, class_key, account_id)
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  issue_key TEXT NOT NULL,
  class_key TEXT NOT NULL,
  unit_id TEXT,
  requested_by TEXT,
  via_agent TEXT,
  invocation_type TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  outcome TEXT NOT NULL,
  summary TEXT,
  repair_issue_key TEXT
);
CREATE INDEX IF NOT EXISTS runs_by_task ON runs (tenant_id, task_id);
CREATE INDEX IF NOT EXISTS runs_by_unit ON runs (tenant_id, unit_id, started_at);
CREATE TABLE IF NOT EXISTS run_events (
  run_id TEXT NOT NULL,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS run_events_by_run ON run_events (run_id, at);
CREATE TABLE IF NOT EXISTS practice (
  tenant_id TEXT PRIMARY KEY,
  enabled_by TEXT,
  enabled_at TEXT NOT NULL
);
-- Every help request and repair ticket a machine raised, and who fixed it:
-- the next time the same problem comes up, it goes to that person first.
CREATE TABLE IF NOT EXISTS problems (
  tenant_id TEXT NOT NULL,
  issue_key TEXT NOT NULL,
  unit_id TEXT NOT NULL,
  class_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  problem TEXT NOT NULL,
  problem_key TEXT NOT NULL,
  raised_at TEXT NOT NULL,
  fixed_by TEXT,
  fixed_at TEXT,
  PRIMARY KEY (tenant_id, issue_key)
);
CREATE INDEX IF NOT EXISTS problems_by_key ON problems (tenant_id, kind, problem_key, fixed_at);
`;

/**
 * Two problems are "the same" when their words match, ignoring case and numbers:
 * "Froze on toggle 12" and "froze on toggle 7" are one problem.
 */
export function problemKey(problem: string): string {
  return problem
    .toLowerCase()
    .replace(/\d+(?:[.,]\d+)*/g, "#")
    .replace(/[^\p{L}\p{N}#]+/gu, " ")
    .trim();
}

export type FixedBefore = { issueKey: string; unitId: string; fixedBy: string; fixedAt: string; sameMachine: boolean };

type Row = Record<string, unknown>;

/** Bump when the "legion-run" run data changes shape or format (2: dates Jira can index). */
const RUN_DATA_FORMAT = "2";
const str = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

export class Store {
  private db: DatabaseSync;

  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** Adds columns introduced after the first deploy (SQLite has no ADD COLUMN IF NOT EXISTS). */
  private migrate(): void {
    const columns = new Set(
      (this.db.prepare("PRAGMA table_info(runs)").all() as Row[]).map((row) => String(row.name)),
    );
    for (const [name, type] of [
      ["requester_kind", "TEXT"],
      ["requester_name", "TEXT"],
      ["acting_for", "TEXT"],
      // When the work item's searchable run data ("legion-run") last included this run.
      ["indexed_at", "TEXT"],
    ] as const)
      if (!columns.has(name)) this.db.exec(`ALTER TABLE runs ADD COLUMN ${name} ${type}`);
    // When the run data's format changes, every work item gets it written again.
    this.db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const format = this.db.prepare("SELECT value FROM meta WHERE key = 'run-data-format'").get() as Row | undefined;
    if (format?.value !== RUN_DATA_FORMAT) {
      this.db.exec("UPDATE runs SET indexed_at = NULL");
      this.db
        .prepare("INSERT INTO meta (key, value) VALUES ('run-data-format', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(RUN_DATA_FORMAT);
    }
    // Protocol 2: each unit's connector id and its jobs (with their hard limits), as JSON.
    const unitColumns = new Set(
      (this.db.prepare("PRAGMA table_info(units)").all() as Row[]).map((row) => String(row.name)),
    );
    for (const name of ["connector", "jobs"])
      if (!unitColumns.has(name)) this.db.exec(`ALTER TABLE units ADD COLUMN ${name} TEXT`);
    // Approval of new machines (15 Dec 2026). Machines connected before it existed stay approved.
    if (!unitColumns.has("approved_at")) {
      for (const name of ["approved_at", "approved_by", "scope", "bridge"]) this.db.exec(`ALTER TABLE units ADD COLUMN ${name} TEXT`);
      this.db.prepare("UPDATE units SET approved_at = ?, approved_by = 'connected before approval existed'").run(new Date().toISOString());
    }
    const bridgeColumns = new Set(
      (this.db.prepare("PRAGMA table_info(bridges)").all() as Row[]).map((row) => String(row.name)),
    );
    if (!bridgeColumns.has("preapproved")) this.db.exec("ALTER TABLE bridges ADD COLUMN preapproved INTEGER NOT NULL DEFAULT 0");
    // Bridge credentials stored before 14 Dec 2026 were kept as-is: replace each with its hash.
    const plain = this.db.prepare("SELECT token FROM bridges WHERE token NOT LIKE 'sha256:%'").all() as Row[];
    const rehash = this.db.prepare("UPDATE bridges SET token = ? WHERE token = ?");
    for (const row of plain) rehash.run(hashCredential(String(row.token)), String(row.token));
    this.db.exec("CREATE INDEX IF NOT EXISTS runs_by_issue ON runs (tenant_id, issue_key, started_at)");
  }

  close(): void {
    this.db.close();
  }

  // --- tenants -------------------------------------------------------------
  upsertTenant(tenantId: string, fields: { apiBaseUrl?: string } = {}): void {
    this.db
      .prepare(
        `INSERT INTO tenants (tenant_id, api_base_url) VALUES (?, ?)
         ON CONFLICT(tenant_id) DO UPDATE SET
           api_base_url = COALESCE(excluded.api_base_url, tenants.api_base_url)`,
      )
      .run(tenantId, fields.apiBaseUrl ?? null);
  }

  setRepairProject(tenantId: string, projectKey: string | null): void {
    this.upsertTenant(tenantId);
    this.db
      .prepare("UPDATE tenants SET repair_project_key = ? WHERE tenant_id = ?")
      .run(projectKey, tenantId);
  }

  tenant(
    tenantId: string,
  ): { apiBaseUrl: string | null; repairProjectKey: string | null } | undefined {
    const row = this.db
      .prepare("SELECT * FROM tenants WHERE tenant_id = ?")
      .get(tenantId) as Row | undefined;
    return row
      ? {
          apiBaseUrl: str(row.api_base_url),
          repairProjectKey: str(row.repair_project_key),
        }
      : undefined;
  }

  // --- bridges -------------------------------------------------------------
  /** Stores a Bridge credential (only its hash). */
  addBridge(credential: string, tenantId: string, label: string, options: { preapproved?: boolean; now?: Date } = {}): void {
    this.upsertTenant(tenantId);
    this.db
      .prepare(
        "INSERT INTO bridges (token, tenant_id, label, created_at, preapproved) VALUES (?, ?, ?, ?, ?)",
      )
      .run(hashCredential(credential), tenantId, label, (options.now ?? new Date()).toISOString(), options.preapproved ? 1 : 0);
  }

  bridge(credential: string): BridgeInfo | undefined {
    const hash = hashCredential(credential);
    const row = this.db.prepare("SELECT * FROM bridges WHERE token = ?").get(hash) as Row | undefined;
    return row ? { tenantId: String(row.tenant_id), hash, label: String(row.label), preapproved: Number(row.preapproved) === 1 } : undefined;
  }

  /** The name of the computer a machine connects through, as it was paired (for the admin page). */
  unitComputer(tenantId: string, unitId: string): string | null {
    const row = this.db
      .prepare("SELECT bridges.label FROM units JOIN bridges ON bridges.token = units.bridge WHERE units.tenant_id = ? AND units.unit_id = ?")
      .get(tenantId, unitId) as Row | undefined;
    return row ? String(row.label) : null;
  }

  /** Revokes every Bridge credential of a site with this label (e.g. the practice machine's). */
  removeBridges(tenantId: string, label: string): void {
    this.db.prepare("DELETE FROM bridges WHERE tenant_id = ? AND label = ?").run(tenantId, label);
  }

  // --- the practice machine (a Simulation Server Legion hosts for a site) ----
  practiceTenants(): string[] {
    return (this.db.prepare("SELECT tenant_id FROM practice ORDER BY enabled_at").all() as Row[]).map((row) => String(row.tenant_id));
  }

  hasPractice(tenantId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM practice WHERE tenant_id = ?").get(tenantId));
  }

  enablePractice(tenantId: string, enabledBy: string | null, now = new Date()): void {
    this.upsertTenant(tenantId);
    this.db
      .prepare("INSERT INTO practice (tenant_id, enabled_by, enabled_at) VALUES (?, ?, ?) ON CONFLICT(tenant_id) DO NOTHING")
      .run(tenantId, enabledBy, now.toISOString());
  }

  recordProblem(input: { tenantId: string; issueKey: string; unitId: string; classKey: string; kind: "help" | "repair"; problem: string; now?: Date }): void {
    this.db
      .prepare(
        `INSERT INTO problems (tenant_id, issue_key, unit_id, class_key, kind, problem, problem_key, raised_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(tenant_id, issue_key) DO NOTHING`,
      )
      .run(input.tenantId, input.issueKey, input.unitId, input.classKey, input.kind, input.problem.slice(0, 500), problemKey(input.problem), (input.now ?? new Date()).toISOString());
  }

  /** A person fixed it (help request Done; repair ticket resolved and the self-check passed). */
  problemFixed(tenantId: string, issueKey: string, by: string, now = new Date()): boolean {
    const result = this.db
      .prepare("UPDATE problems SET fixed_by = ?, fixed_at = ? WHERE tenant_id = ? AND issue_key = ?")
      .run(by, now.toISOString(), tenantId, issueKey);
    return Number(result.changes) > 0;
  }

  /** Who last fixed the same problem: on this machine first, else on another of its type. */
  fixedBefore(tenantId: string, unitId: string, classKey: string, kind: "help" | "repair", problem: string): FixedBefore | undefined {
    const row = this.db
      .prepare(
        `SELECT issue_key, unit_id, fixed_by, fixed_at FROM problems
         WHERE tenant_id = ? AND kind = ? AND problem_key = ? AND fixed_by IS NOT NULL AND (unit_id = ? OR class_key = ?)
         ORDER BY (unit_id = ?) DESC, fixed_at DESC LIMIT 1`,
      )
      .get(tenantId, kind, problemKey(problem), unitId, classKey, unitId) as Row | undefined;
    if (!row) return undefined;
    return {
      issueKey: String(row.issue_key),
      unitId: String(row.unit_id),
      fixedBy: String(row.fixed_by),
      fixedAt: String(row.fixed_at),
      sameMachine: String(row.unit_id) === unitId,
    };
  }

  disablePractice(tenantId: string): void {
    this.db.prepare("DELETE FROM practice WHERE tenant_id = ?").run(tenantId);
  }

  bridgeTenant(credential: string): string | undefined {
    const row = this.db
      .prepare("SELECT tenant_id FROM bridges WHERE token = ?")
      .get(hashCredential(credential)) as Row | undefined;
    return row ? String(row.tenant_id) : undefined;
  }

  addPairingCode(entry: { code: string; tenantId: string; label: string; createdBy: string | null; expiresAt: Date }): void {
    this.upsertTenant(entry.tenantId);
    this.db
      .prepare("INSERT INTO pairing_codes (code, tenant_id, label, created_by, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(entry.code, entry.tenantId, entry.label, entry.createdBy, entry.expiresAt.toISOString());
  }

  /** Uses up a pairing code. Each code works once, before it expires. */
  redeemPairingCode(code: string, now = new Date()): { tenantId: string; label: string } | "unknown" | "used" | "expired" {
    const row = this.db.prepare("SELECT * FROM pairing_codes WHERE code = ?").get(code) as Row | undefined;
    if (!row) return "unknown";
    if (row.used_at) return "used";
    if (String(row.expires_at) <= now.toISOString()) return "expired";
    const claimed = this.db
      .prepare("UPDATE pairing_codes SET used_at = ? WHERE code = ? AND used_at IS NULL")
      .run(now.toISOString(), code);
    if (!claimed.changes) return "used";
    return { tenantId: String(row.tenant_id), label: String(row.label) };
  }

  // --- units ---------------------------------------------------------------
  /**
   * Registers units a bridge announced. Keeps the stored state of known units.
   * A new machine waits for a Jira admin's approval, unless Legion vouches for
   * its computer (the practice machine). Once approved, the admin's type and
   * name stand; the machine's announced jobs and limits are refreshed. A known
   * machine announced by a different computer waits for approval again.
   * Returns the ids still waiting for approval.
   */
  registerUnits(tenantId: string, units: UnitInfo[], from?: Pick<BridgeInfo, "hash" | "preapproved" | "label">): string[] {
    const now = new Date().toISOString();
    const pending: string[] = [];
    for (const unit of units) {
      const row = this.db.prepare("SELECT * FROM units WHERE tenant_id = ? AND unit_id = ?").get(tenantId, unit.unitId) as Row | undefined;
      const jobs = JSON.stringify(unit.jobs ?? []);
      const preapproved = from?.preapproved === true;
      const approvedBy = preapproved ? `Legion (${from!.label})` : null;
      if (!row) {
        this.db
          .prepare(
            `INSERT INTO units (tenant_id, unit_id, class_key, label, adapter, connector, jobs, state, approved_at, approved_by, bridge)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?)`,
          )
          .run(tenantId, unit.unitId, unit.classKey, unit.label, unit.adapter, unit.connector ?? null, jobs, preapproved ? now : null, approvedBy, from?.hash ?? null);
        if (!preapproved) pending.push(unit.unitId);
        continue;
      }
      const otherComputer = Boolean(from && row.bridge && row.bridge !== from.hash);
      const approved = Boolean(row.approved_at) && (!otherComputer || preapproved);
      if (approved && !otherComputer) {
        this.db
          .prepare("UPDATE units SET adapter = ?, connector = ?, jobs = ?, bridge = COALESCE(bridge, ?) WHERE tenant_id = ? AND unit_id = ?")
          .run(unit.adapter, unit.connector ?? null, jobs, from?.hash ?? null, tenantId, unit.unitId);
        continue;
      }
      this.db
        .prepare(
          `UPDATE units SET class_key = ?, label = ?, adapter = ?, connector = ?, jobs = ?, bridge = ?,
             approved_at = ?, approved_by = ?, scope = NULL WHERE tenant_id = ? AND unit_id = ?`,
        )
        .run(unit.classKey, unit.label, unit.adapter, unit.connector ?? null, jobs, from?.hash ?? null, preapproved ? now : null, approvedBy, tenantId, unit.unitId);
      if (!preapproved) pending.push(unit.unitId);
    }
    return pending;
  }

  /** Machines waiting for a Jira admin's approval. */
  pendingUnits(tenantId: string): StoredUnit[] {
    return (this.db.prepare("SELECT * FROM units WHERE tenant_id = ? AND approved_at IS NULL ORDER BY unit_id").all(tenantId) as Row[]).map(toUnit);
  }

  /** A Jira admin approves a machine: its type, its name, and the jobs and limits it may use here. */
  approveUnit(tenantId: string, unitId: string, approval: { classKey: string; label: string; scope: ApprovedScope; approvedBy: string | null }): void {
    this.db
      .prepare("UPDATE units SET class_key = ?, label = ?, scope = ?, approved_at = ?, approved_by = ? WHERE tenant_id = ? AND unit_id = ?")
      .run(approval.classKey, approval.label, JSON.stringify(approval.scope), new Date().toISOString(), approval.approvedBy, tenantId, unitId);
  }

  setUnitState(
    tenantId: string,
    unitId: string,
    state: Exclude<UnitState, "offline">,
    reason: string | null = null,
  ): void {
    this.db
      .prepare("UPDATE units SET state = ?, reason = ? WHERE tenant_id = ? AND unit_id = ?")
      .run(state, reason, tenantId, unitId);
  }

  /** Forgets a machine (its past runs stay on the work items and in the run history). */
  removeUnit(tenantId: string, unitId: string): void {
    this.db.prepare("DELETE FROM units WHERE tenant_id = ? AND unit_id = ?").run(tenantId, unitId);
  }

  unit(tenantId: string, unitId: string): StoredUnit | undefined {
    const row = this.db
      .prepare("SELECT * FROM units WHERE tenant_id = ? AND unit_id = ?")
      .get(tenantId, unitId) as Row | undefined;
    return row ? toUnit(row) : undefined;
  }

  /** The machines that can take work on this site: approved ones only, held to what was approved. */
  units(tenantId: string, classKey?: string): StoredUnit[] {
    const rows = (
      classKey
        ? this.db
            .prepare("SELECT * FROM units WHERE tenant_id = ? AND class_key = ? AND approved_at IS NOT NULL ORDER BY unit_id")
            .all(tenantId, classKey)
        : this.db.prepare("SELECT * FROM units WHERE tenant_id = ? AND approved_at IS NOT NULL ORDER BY unit_id").all(tenantId)
    ) as Row[];
    return rows.map(toUnit);
  }

  // --- operators (permission gate) ----------------------------------------
  setOperators(tenantId: string, classKey: string, accountIds: string[]): void {
    this.db
      .prepare("DELETE FROM operators WHERE tenant_id = ? AND class_key = ?")
      .run(tenantId, classKey);
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO operators (tenant_id, class_key, account_id) VALUES (?, ?, ?)",
    );
    for (const accountId of accountIds) insert.run(tenantId, classKey, accountId);
  }

  operators(tenantId: string, classKey: string): string[] {
    return (
      this.db
        .prepare("SELECT account_id FROM operators WHERE tenant_id = ? AND class_key = ?")
        .all(tenantId, classKey) as Row[]
    ).map((row) => String(row.account_id));
  }

  // --- runs ----------------------------------------------------------------
  createRun(run: Run): void {
    this.db
      .prepare(
        `INSERT INTO runs (id, tenant_id, task_id, issue_key, class_key, unit_id, requested_by,
           via_agent, invocation_type, started_at, ended_at, outcome, summary, repair_issue_key,
           requester_kind, requester_name, acting_for)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.tenantId,
        run.taskId,
        run.issueKey,
        run.classKey,
        run.unitId,
        run.requestedBy,
        run.viaAgent,
        run.invocationType,
        run.startedAt,
        run.endedAt,
        run.outcome,
        run.summary,
        run.repairIssueKey,
        run.requesterKind ?? null,
        run.requesterName ?? null,
        run.actingFor ?? null,
      );
  }

  updateRun(
    id: string,
    fields: Partial<
      Pick<Run, "unitId" | "endedAt" | "outcome" | "summary" | "repairIssueKey" | "viaAgent" | "taskId">
    >,
  ): void {
    const columns: Record<string, string> = {
      unitId: "unit_id",
      endedAt: "ended_at",
      outcome: "outcome",
      summary: "summary",
      repairIssueKey: "repair_issue_key",
      viaAgent: "via_agent",
      taskId: "task_id",
    };
    const entries = Object.entries(fields).filter(([key]) => key in columns);
    if (!entries.length) return;
    const sql = `UPDATE runs SET ${entries.map(([key]) => `${columns[key]} = ?`).join(", ")} WHERE id = ?`;
    this.db
      .prepare(sql)
      .run(...entries.map(([, value]) => (value ?? null) as string | null), id);
  }

  run(id: string): Run | undefined {
    const row = this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as Row | undefined;
    return row ? toRun(row) : undefined;
  }

  runForTask(tenantId: string, taskId: string): Run | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM runs WHERE tenant_id = ? AND task_id = ? ORDER BY started_at DESC LIMIT 1",
      )
      .get(tenantId, taskId) as Row | undefined;
    return row ? toRun(row) : undefined;
  }

  runForTaskAnyTenant(taskId: string): Run | undefined {
    const row = this.db
      .prepare("SELECT * FROM runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1")
      .get(taskId) as Row | undefined;
    return row ? toRun(row) : undefined;
  }

  /** Runs for one work item that started at or after `sinceIso` (newest first). */
  /** Work items with finished runs whose searchable data isn't on the work item yet (oldest first). */
  unindexedIssues(tenantId: string, limit = 50): string[] {
    return (
      this.db
        .prepare(
          `SELECT issue_key, MIN(started_at) AS first FROM runs
           WHERE tenant_id = ? AND indexed_at IS NULL AND outcome IN ('completed', 'failed', 'rejected', 'canceled')
           GROUP BY issue_key ORDER BY first LIMIT ?`,
        )
        .all(tenantId, limit) as Row[]
    ).map((row) => String(row.issue_key));
  }

  markIndexed(tenantId: string, issueKey: string, runIds: string[], now = new Date()): void {
    const statement = this.db.prepare("UPDATE runs SET indexed_at = ? WHERE tenant_id = ? AND issue_key = ? AND id = ?");
    for (const id of runIds) statement.run(now.toISOString(), tenantId, issueKey, id);
  }

  runsForIssueSince(tenantId: string, issueKey: string, sinceIso: string): Run[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM runs WHERE tenant_id = ? AND issue_key = ? AND started_at >= ? ORDER BY started_at DESC",
        )
        .all(tenantId, issueKey, sinceIso) as Row[]
    ).map(toRun);
  }

  runsForUnit(tenantId: string, unitId: string, limit = 20): Run[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM runs WHERE tenant_id = ? AND unit_id = ? ORDER BY started_at DESC LIMIT ?",
        )
        .all(tenantId, unitId, limit) as Row[]
    ).map(toRun);
  }

  addRunEvent(event: RunEvent): void {
    this.db
      .prepare("INSERT INTO run_events (run_id, at, kind, text) VALUES (?, ?, ?, ?)")
      .run(event.runId, event.at, event.kind, event.text);
  }

  runEvents(runId: string): RunEvent[] {
    return (
      this.db
        .prepare("SELECT * FROM run_events WHERE run_id = ? ORDER BY at, rowid")
        .all(runId) as Row[]
    ).map((row) => ({
      runId: String(row.run_id),
      at: String(row.at),
      kind: String(row.kind),
      text: String(row.text),
    }));
  }
}

/** Stored job descriptions, re-checked on the way out (units from before protocol 2 have none). */
function parseJobs(raw: unknown): JobSpec[] {
  if (typeof raw !== "string") return [];
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value.map(parseJobSpec).filter((job): job is JobSpec => !!job) : [];
  } catch {
    return [];
  }
}

function toUnit(row: Row): StoredUnit {
  const announced = parseJobs(row.jobs);
  let scope: ApprovedScope | null = null;
  try {
    scope = row.scope ? (JSON.parse(String(row.scope)) as ApprovedScope) : null;
  } catch {
    scope = { jobs: {} }; // unreadable: allow nothing rather than everything
  }
  return {
    tenantId: String(row.tenant_id),
    unitId: String(row.unit_id),
    classKey: String(row.class_key),
    label: String(row.label),
    adapter: String(row.adapter),
    ...(row.connector ? { connector: String(row.connector) } : {}),
    jobs: narrowJobs(announced, scope ?? undefined),
    announcedJobs: announced,
    state: String(row.state) as StoredUnit["state"],
    reason: str(row.reason),
    approved: Boolean(row.approved_at),
    approvedBy: str(row.approved_by),
    scope,
  };
}

function toRun(row: Row): Run {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    taskId: String(row.task_id),
    issueKey: String(row.issue_key),
    classKey: String(row.class_key),
    unitId: str(row.unit_id),
    requestedBy: str(row.requested_by),
    viaAgent: str(row.via_agent),
    invocationType: str(row.invocation_type),
    startedAt: String(row.started_at),
    endedAt: str(row.ended_at),
    outcome: String(row.outcome) as RunOutcome,
    summary: str(row.summary),
    repairIssueKey: str(row.repair_issue_key),
    requesterKind: (str(row.requester_kind) as Run["requesterKind"]) ?? null,
    requesterName: str(row.requester_name),
    actingFor: str(row.acting_for),
  };
}
