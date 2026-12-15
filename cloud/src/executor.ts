// Adapts Jira's A2A requests (rovo:agentConnector) to the job engine.
// One executor per machine class; each class has its own route and agent.

import { type Message, Role, TaskState, type TaskStatus } from "@a2a-js/sdk";
import { AgentEvent, type AgentExecutor } from "@a2a-js/sdk/server";
import { JiraClient } from "./jira.ts";
import type { JobManager, JobUpdate } from "./jobs.ts";
import type { AgentNote } from "./server.ts";
import type { Store } from "./store.ts";
import type { AppTokens } from "./tokens.ts";
import { useSavedJob } from "./savedjob.ts";

type Bus = { publish(event: unknown): void };
type RequestContextLike = {
  taskId: string;
  contextId: string;
  task?: unknown;
  userMessage: { parts: unknown[] };
  context: { tenant?: string; user?: unknown };
};

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

/** The FIT carries the site as a plain cloudId or as ari:cloud:jira::site/<cloudId>. */
const cloudIdOf = (value: unknown): string | undefined => {
  const raw = text(value);
  return raw?.replace(/^ari:cloud:jira::site\//, "");
};

export type Credentials = {
  tenantId?: string;
  apiBaseUrl?: string;
  principal?: string; // the human account behind the request (FIT principal)
  userToken?: string;
  systemToken?: string;
};

/** Reads trusted values from the verified Forge Invocation Token context. */
export function credentials(requestContext: { context: { tenant?: string; user?: unknown } }): Credentials {
  const remote = record(record(requestContext.context.user).forgeRemoteContext);
  const fit = record(remote.fit);
  const app = record(fit.app);
  const tokens = record(remote.forwardedTokens);
  return {
    tenantId: text(requestContext.context.tenant) ?? cloudIdOf(record(fit.context).cloudId),
    apiBaseUrl: text(app.apiBaseUrl ?? app.apiBaseURL),
    principal: text(fit.principal) ?? text(fit.sub),
    userToken: text(record(tokens.user).token),
    systemToken: text(record(tokens.system).token),
  };
}

export type Invocation = {
  text: string;
  issueKey?: string;
  summary?: string;
  invocationType?: string;
  userAccountId?: string;
};

/** Parses Jira's message parts (text + the data part with the work item). */
export function parseInvocation(parts: unknown[]): Invocation {
  const texts: string[] = [];
  let data: Record<string, unknown> = {};
  for (const part of parts) {
    const value = record(part);
    const content = record(value.content);
    const partText = value.text ?? (content.$case === "text" ? content.value : undefined);
    if (typeof partText === "string") texts.push(partText);
    const partData = value.data ?? (content.$case === "data" ? content.value : undefined);
    if (partData && !Object.keys(data).length) data = record(partData);
  }
  const context = record(data.invocationContext ?? data);
  const issue = record(context.issue ?? context.workItem);
  const fields = record(issue.fields);
  return {
    text: texts.join("\n").trim(),
    issueKey: text(issue.key) ?? text(fields.key),
    summary: text(fields.summary) ?? text(issue.summary),
    invocationType: text(context.invocationType),
    userAccountId: text(context.userAccountId),
  };
}

/** A tiny async queue: the job engine pushes, the executor awaits. */
class UpdateQueue {
  private items: JobUpdate[] = [];
  private waiter: ((update: JobUpdate) => void) | undefined;
  push = (update: JobUpdate): void => {
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve(update);
    } else this.items.push(update);
  };
  next(): Promise<JobUpdate> {
    const item = this.items.shift();
    if (item) return Promise.resolve(item);
    return new Promise((resolve) => (this.waiter = resolve));
  }
}

function agentMessage(taskId: string, contextId: string, body: string): Message {
  return {
    role: Role.ROLE_AGENT,
    parts: [{ content: { $case: "text", value: body }, filename: "", mediaType: "text/markdown", metadata: {} }],
    messageId: crypto.randomUUID(),
    taskId,
    contextId,
    metadata: {},
    extensions: [],
    referenceTaskIds: [],
  } as Message;
}

export type ExecutorOptions = {
  classKey: string;
  jobs: JobManager;
  store: Store;
  jiraFetch?: typeof fetch;
  /** The AI agent (and any unit it asked for) behind a human-approved assignment. */
  viaAgentFor?: (tenantId: string, issueKey: string, approver: string | undefined) => AgentNote | undefined;
  /** Newest app token per site, so writes at the end of a long run still work. */
  appTokens?: AppTokens;
};

export function createMachineExecutor(options: ExecutorOptions): AgentExecutor {
  const { classKey, jobs, store } = options;
  const className = jobs.className(classKey);
  const contexts = new Map<string, string>(); // taskId -> contextId, for cancel

  const status = (state: TaskState, taskId: string, contextId: string, body: string): TaskStatus => ({
    state,
    message: agentMessage(taskId, contextId, body),
    timestamp: new Date().toISOString(),
  });

  const publishFirst = (bus: Bus, task: unknown, taskId: string, contextId: string, value: TaskStatus) =>
    bus.publish(
      AgentEvent.task(
        (task
          ? { ...(task as object), status: value }
          : { id: taskId, contextId, artifacts: [], history: [], metadata: {}, status: value }) as never,
      ),
    );
  const publishStatus = (bus: Bus, taskId: string, contextId: string, value: TaskStatus) =>
    bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: value, metadata: {} } as never));

  /** A machine's question, as the agent session shows it while the run waits. */
  const asking = (question: string, machine?: string) =>
    `${machine ?? "The machine"} is asking: ${question}\n\nAnswer it in the Legion panel, in the right-hand column of this work item.`;

  /** Publishes job updates until the task ends (a question keeps it working). */
  const stream = async (queue: UpdateQueue, bus: Bus, taskId: string, contextId: string, machine?: string) => {
    for (;;) {
      const update = await queue.next();
      const say = (state: TaskState, body: string) => publishStatus(bus, taskId, contextId, status(state, taskId, contextId, body));
      switch (update.kind) {
        case "queued":
          say(
            TaskState.TASK_STATE_WORKING,
            update.unit
              ? `${update.unit} is busy. You're number ${update.position} in the queue for it.`
              : `All ${update.busy} ${className} units are busy. You're number ${update.position} in the queue.`,
          );
          break;
        case "assigned":
          machine = update.unit.label;
          say(TaskState.TASK_STATE_WORKING, `Running on ${update.unit.label} (${update.unit.unitId}).`);
          break;
        case "progress":
          say(TaskState.TASK_STATE_WORKING, update.text);
          break;
        case "artifact":
          if (update.text !== undefined)
            bus.publish(
              AgentEvent.artifactUpdate({
                taskId,
                contextId,
                artifact: {
                  artifactId: crypto.randomUUID(),
                  name: update.name,
                  description: "",
                  parts: [{ content: { $case: "text", value: update.text }, filename: "", mediaType: update.mediaType, metadata: {} }],
                  metadata: {},
                  extensions: [],
                },
                append: false,
                lastChunk: true,
                metadata: {},
              } as never),
            );
          else say(TaskState.TASK_STATE_WORKING, `Attached ${update.name} to the work item.`);
          break;
        case "needs_help":
          say(
            TaskState.TASK_STATE_WORKING,
            `Needs help: ${update.step}\n\n` +
              (update.helpIssueKey
                ? `${update.assigneeName ? `Asked ${update.assigneeName}` : "Asked a person"} in ${update.helpIssueKey}, which blocks this work item. The machine carries on by itself when ${update.helpIssueKey} is Done.`
                : "The machine is waiting for a person to do this step."),
          );
          break;
        case "ask":
          // The task stays "working": Jira stops reading a task once it is
          // input-required, so an answer given in Legion's panel
          // would leave the agent session at "Needs input" (live, PLAT-33545).
          // While working, Jira re-reads it about once a minute and sees it end.
          say(TaskState.TASK_STATE_WORKING, asking(update.question, machine));
          break;
        case "done":
          say(TaskState.TASK_STATE_COMPLETED, `Done: ${update.summary}\n\nThe run record is on the work item.`);
          return;
        case "fault":
          say(
            TaskState.TASK_STATE_FAILED,
            `The machine reported a fault: ${update.reason}. It is now out of service` +
              (update.repairIssueKey ? `; repair ticket ${update.repairIssueKey} was raised and blocks this work item.` : "."),
          );
          return;
        case "failed":
          say(
            TaskState.TASK_STATE_FAILED,
            `The run failed: ${update.reason}${update.detail ? `

${update.detail}` : ""}

The machine is fine and stays in service. The run record is on the work item.`,
          );
          return;
        case "unavailable":
          say(TaskState.TASK_STATE_FAILED, update.message);
          return;
        case "canceled":
          say(TaskState.TASK_STATE_CANCELED, "Canceled.");
          return;
      }
    }
  };

  return {
    async execute(requestContext: RequestContextLike, bus: Bus) {
      const { taskId, contextId, task, userMessage } = requestContext;
      contexts.set(taskId, contextId);
      const creds = credentials(requestContext);
      const invocation = parseInvocation(userMessage.parts);
      if (!creds.tenantId) {
        publishFirst(bus, task, taskId, contextId, status(TaskState.TASK_STATE_FAILED, taskId, contextId, "Missing site identity."));
        return;
      }
      const tenantId = creds.tenantId;
      if (creds.apiBaseUrl) store.upsertTenant(tenantId, { apiBaseUrl: creds.apiBaseUrl });
      const writeToken = creds.systemToken
        ? (options.appTokens?.source(tenantId, creds.systemToken) ?? creds.systemToken)
        : creds.userToken;
      const jira = creds.apiBaseUrl && writeToken ? new JiraClient(creds.apiBaseUrl, writeToken, options.jiraFetch) : undefined;

      // A reply to a machine's question resumes the same run.
      const existing = store.runForTask(tenantId, taskId);
      if (existing) {
        const queue = new UpdateQueue();
        if (jobs.isWaiting(existing.id) && jobs.rebind(existing.id, queue.push)) {
          publishFirst(bus, task, taskId, contextId, status(TaskState.TASK_STATE_WORKING, taskId, contextId, "Got it, passing your answer to the machine."));
          jobs.answer(existing.id, invocation.text || "(empty reply)");
          await stream(queue, bus, taskId, contextId, existing.unitId ? store.unit(tenantId, existing.unitId)?.label : undefined);
        } else {
          publishFirst(bus, task, taskId, contextId, status(TaskState.TASK_STATE_WORKING, taskId, contextId, "This run is already in progress."));
        }
        return;
      }

      const issueKey = invocation.issueKey;
      if (!issueKey) {
        publishFirst(bus, task, taskId, contextId, status(TaskState.TASK_STATE_REJECTED, taskId, contextId, `${className} runs work items. Assign one to it, or start it from a work item's Agent sessions.`));
        return;
      }
      let summary = invocation.summary ?? issueKey;
      let description = "";
      let saved: ReturnType<typeof useSavedJob> = {};
      const readToken = creds.userToken ?? creds.systemToken;
      if (creds.apiBaseUrl && readToken) {
        try {
          const issue = await new JiraClient(creds.apiBaseUrl, readToken, options.jiraFetch).getIssue(issueKey);
          summary = issue.summary || summary;
          description = issue.description;
          saved = useSavedJob(issue.savedJob, classKey, (key) => jobs.className(key));
        } catch {
          // fall back to what the invocation carried
        }
      }
      const requestedBy = creds.principal ?? invocation.userAccountId ?? null;

      // Legion may already be running this work item (it started the run itself
      // because Jira was slow to invoke the agent): take that run over instead of
      // starting a second one.
      const active = jobs.activeRunForIssue(tenantId, issueKey);
      if (active) {
        const queue = new UpdateQueue();
        jobs.rebind(active.runId, queue.push, { taskId });
        const first = active.waiting
          ? asking(active.question ?? "What should I do next?", active.machine)
          : `${className} is already running this work item.`;
        publishFirst(bus, task, taskId, contextId, status(TaskState.TASK_STATE_WORKING, taskId, contextId, first));
        await stream(queue, bus, taskId, contextId, active.machine);
        return;
      }

      publishFirst(bus, task, taskId, contextId, status(TaskState.TASK_STATE_WORKING, taskId, contextId, `Received. Finding a free ${className}…`));
      const queue = new UpdateQueue();
      const note = options.viaAgentFor?.(tenantId, issueKey, requestedBy ?? undefined);
      const result = await jobs.start({
        tenantId,
        taskId,
        classKey,
        request: {
          issueKey,
          summary,
          description,
          ...("job" in saved && saved.job ? { job: saved.job, values: saved.values } : {}),
        },
        requestedBy,
        viaAgent: note?.agentName ?? null,
        actingFor: note?.actingFor ?? null,
        unitId: note?.unitId ?? ("unitId" in saved ? saved.unitId : null) ?? null,
        ...("mismatch" in saved ? { refusal: saved.mismatch } : {}),
        invocationType: invocation.invocationType ?? null,
        jira,
        sink: queue.push,
      });
      if (!result.ok) {
        publishStatus(
          bus,
          taskId,
          contextId,
          status(result.reason === "unavailable" ? TaskState.TASK_STATE_FAILED : TaskState.TASK_STATE_REJECTED, taskId, contextId, result.message),
        );
        return;
      }
      await stream(queue, bus, taskId, contextId);
    },

    async cancelTask(taskId: string, bus: Bus) {
      // Task ids are UUIDs, so looking the run up across tenants is safe.
      const run = store.runForTaskAnyTenant(taskId);
      if (run) jobs.cancel(run.id);
      const contextId = contexts.get(taskId) ?? "";
      publishStatus(bus, taskId, contextId, status(TaskState.TASK_STATE_CANCELED, taskId, contextId, "Canceled."));
    },
  } as unknown as AgentExecutor;
}
