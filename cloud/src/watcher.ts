// Starts runs that Jira itself did not start.
//
// Live finding (8 Dec 2026): Jira invokes a rovo:agentConnector agent only when a
// person assigns the work item. Automation rules running as "Automation for Jira"
// and other apps can set the assignee, but no agent session starts. The Forge app
// forwards every assignment to a machine (avi:jira:assigned:issue) here; after a
// short grace period, if Jira has not started a run for that work item, Legion
// starts it. Questions on such runs go out as comments (see JobManager).

import { JiraClient, type Adf } from "./jira.ts";
import type { JobManager, JobUpdate } from "./jobs.ts";
import { PRODUCT_NAME } from "./record.ts";
import { useSavedJob } from "./savedjob.ts";
import type { AppTokens } from "./tokens.ts";
import type { Store } from "./store.ts";
import type { AgentNote } from "./server.ts";

export type AssignmentNotice = {
  tenantId: string;
  apiBaseUrl: string;
  token: string; // app (system) token from the Forge invocation
  issueKey: string;
  classKey: string;
  agentAccountId: string; // the machine-class agent the work item was assigned to
  actor: { accountId: string | null; accountType: string | null; displayName: string | null };
  assignedAt: string; // ISO time the notice arrived
};

type Logger = { info(object: unknown, message: string): void; warn(object: unknown, message: string): void };

export type WatcherOptions = {
  store: Store;
  jobs: JobManager;
  jiraFetch?: typeof fetch;
  /** How long to give Jira to start the run itself. */
  graceMs?: number;
  log?: Logger;
  /** Newest app token per site, so the record still gets written after a long run. */
  appTokens?: AppTokens;
  /** The AI agent behind an approved assignment, if any (the same note Jira-started runs read). */
  viaAgentFor?: (tenantId: string, issueKey: string, approver: string | undefined) => AgentNote | undefined;
};

const comment = (...paragraphs: string[]): Adf => ({
  type: "doc",
  version: 1,
  content: paragraphs.map((value) => ({ type: "paragraph", content: [{ type: "text", text: value }] })),
});

/** Machine questions are written in Markdown for Jira's agent panel; comments get plain text. */
export const plain = (markdown: string): string =>
  markdown.replace(/\*\*(.+?)\*\*/g, "$1").replace(/(^|\s)_(.+?)_(?=\s|$)/g, "$1$2");

export class AssignmentWatcher {
  private options: WatcherOptions;
  private graceMs: number;
  private timers = new Map<string, NodeJS.Timeout>();
  private log: Logger;
  /** Checks in flight, so tests can wait for them. */
  private pending = new Set<Promise<unknown>>();

  constructor(options: WatcherOptions) {
    this.options = options;
    this.graceMs = options.graceMs ?? 20_000;
    this.log = options.log ?? { info: () => {}, warn: () => {} };
  }

  notice(notice: AssignmentNotice): void {
    const key = `${notice.tenantId}|${notice.issueKey}`;
    clearTimeout(this.timers.get(key));
    const timer = setTimeout(() => {
      this.timers.delete(key);
      const check = this.check(notice).catch((error) =>
        this.log.warn({ error: String(error), issueKey: notice.issueKey }, "[watcher] check failed"),
      );
      this.pending.add(check);
      void check.finally(() => this.pending.delete(check));
    }, this.graceMs);
    this.timers.set(key, timer);
  }

  async settled(): Promise<void> {
    while (this.timers.size || this.pending.size) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await Promise.allSettled([...this.pending]);
    }
  }

  close(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private async check(notice: AssignmentNotice): Promise<void> {
    const { store, jobs } = this.options;
    const { tenantId, issueKey } = notice;
    // Jira started (or refused) a run since the assignment: nothing to do.
    const since = new Date(Date.parse(notice.assignedAt) - 5_000).toISOString();
    if (store.runsForIssueSince(tenantId, issueKey, since).length || jobs.activeRunForIssue(tenantId, issueKey)) return;

    const token = this.options.appTokens?.source(tenantId, notice.token) ?? notice.token;
    const jira = new JiraClient(notice.apiBaseUrl, token, this.options.jiraFetch);
    const issue = await jira.getIssue(issueKey);
    if (issue.assigneeId !== notice.agentAccountId) return; // reassigned meanwhile

    const isApp = notice.actor.accountType === "app";
    const requesterKind = isApp ? (/automation/i.test(notice.actor.displayName ?? "") ? "automation" : "app") : null;
    this.log.info({ issueKey, classKey: notice.classKey, requesterKind }, "[watcher] starting a run Jira did not start");

    const sink = (update: JobUpdate) => {
      if (update.kind === "needs_help" && update.helpIssueKey) {
        void jira
          .addComment(
            issueKey,
            comment(
              `🙋 ${jobs.className(notice.classKey)} needs help: ${update.step}`,
              `${update.assigneeName ? `Asked ${update.assigneeName}` : "Asked a person"} in ${update.helpIssueKey}, which blocks this work item. The machine carries on when ${update.helpIssueKey} is Done. (${PRODUCT_NAME})`,
            ),
          )
          .catch((error) => this.log.warn({ error: String(error) }, "[watcher] help comment failed"));
        return;
      }
      if (update.kind !== "ask") return;
      void jira
        .addComment(
          issueKey,
          comment(
            `❓ ${jobs.className(notice.classKey)} needs input: ${plain(update.question)}`,
            `Answer in ${PRODUCT_NAME}'s panel on this work item, or reply with a comment. (${PRODUCT_NAME})`,
          ),
        )
        .catch((error) => this.log.warn({ error: String(error) }, "[watcher] question comment failed"));
    };

    const saved = useSavedJob(issue.savedJob, notice.classKey, (key) => jobs.className(key));
    const note = requesterKind ? undefined : this.options.viaAgentFor?.(tenantId, issueKey, notice.actor.accountId ?? undefined);
    await jobs.start({
      tenantId,
      taskId: `legion-${crypto.randomUUID()}`,
      classKey: notice.classKey,
      request: {
        issueKey,
        summary: issue.summary,
        description: issue.description,
        ...("job" in saved && saved.job ? { job: saved.job, values: saved.values } : {}),
      },
      unitId: note?.unitId ?? ("unitId" in saved ? saved.unitId : null) ?? null,
      ...("mismatch" in saved ? { refusal: saved.mismatch } : {}),
      requestedBy: notice.actor.accountId,
      viaAgent: note?.agentName ?? null,
      actingFor: note?.actingFor ?? null,
      invocationType: "LEGION_TRIGGER",
      requesterKind,
      requesterName: requesterKind ? notice.actor.displayName : null,
      answerByComment: true,
      jira,
      sink,
    });
  }
}
