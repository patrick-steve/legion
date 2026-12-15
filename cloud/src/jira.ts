// Minimal Jira Cloud REST client for Legion Cloud.
//
// Tokens come from the Forge invocation (x-forge-oauth-system = the app,
// x-forge-oauth-user = the invoking user). Writes that make up Legion's record
// (comments, repair tickets) use the app token so they appear as the app.

import { parseSavedJob, SAVED_JOB_PROPERTY, type SavedJob } from "./savedjob.ts";

export type Adf = { type: "doc"; version: 1; content: unknown[] };

export type JiraIssue = {
  key: string;
  summary: string;
  description: string; // plain text
  projectKey: string;
  assigneeId: string | null;
  /** The job saved by Legion's panel, if any (untrusted: checked again before it runs). */
  savedJob?: SavedJob;
};

export class JiraError extends Error {
  status: number;
  body: unknown;
  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export type IssueTypeMeta = { id: string; name: string; untranslatedName?: string; subtask?: boolean; hierarchyLevel?: number };

/**
 * The work type for a help request or repair ticket: the preferred name, then
 * Task, then any other standard-level type (Story, Bug...). Never an epic or
 * anything above (hierarchyLevel > 0), never a subtask. Live finding (15 Dec
 * 2026): the first non-subtask type in PLAT was Epic, and a help request came
 * out as one.
 */
export function chooseIssueType(types: IssueTypeMeta[], preferredType: string): IssueTypeMeta | undefined {
  const standard = types.filter((type) => !type.subtask && (type.hierarchyLevel ?? 0) === 0);
  const named = (name: string) =>
    standard.find((type) => [type.name, type.untranslatedName].some((n) => n?.toLowerCase() === name.toLowerCase()));
  const type = named(preferredType) ?? named("Task") ?? standard[0];
  if (!type || type !== named(preferredType))
    console.log("[jira] work type", JSON.stringify({ wanted: preferredType, chose: type?.name ?? null, offered: types.map((t) => `${t.name}/${t.hierarchyLevel ?? "?"}`) }));
  return type;
}

export class JiraClient {
  private base: string;
  /** A fixed token, or a source asked on every request (see tokens.ts). */
  private token: string | (() => string);
  private fetchImpl: typeof fetch;

  constructor(apiBaseUrl: string, token: string | (() => string), fetchImpl: typeof fetch = fetch) {
    this.base = apiBaseUrl.replace(/\/+$/, "");
    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  /** Every Jira call goes through here, so a long run always sends the newest token. */
  private bearer(): string {
    return `Bearer ${typeof this.token === "function" ? this.token() : this.token}`;
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const response = await this.fetchImpl(`${this.base}${path}`, {
      method,
      headers: {
        Authorization: this.bearer(),
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      // keep text
    }
    if (!response.ok)
      throw new JiraError(`${method} ${path} -> ${response.status}`, response.status, parsed);
    return parsed;
  }

  async getIssue(key: string): Promise<JiraIssue> {
    const body = (await this.request(
      "GET",
      `/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,description,project,assignee&properties=${SAVED_JOB_PROPERTY}`,
    )) as { key: string; fields: Record<string, unknown>; properties?: Record<string, unknown> };
    const savedJob = parseSavedJob(body.properties?.[SAVED_JOB_PROPERTY]);
    const project = (body.fields.project ?? {}) as { key?: string };
    return {
      key: body.key,
      summary: String(body.fields.summary ?? ""),
      description: adfToText(body.fields.description),
      projectKey: String(project.key ?? key.split("-")[0]),
      assigneeId: ((body.fields.assignee ?? null) as { accountId?: string } | null)?.accountId ?? null,
      ...(savedJob ? { savedJob } : {}),
    };
  }

  /** Sets (or clears, with null) the assignee. */
  async assign(issueKey: string, accountId: string | null): Promise<void> {
    await this.request("PUT", `/rest/api/3/issue/${encodeURIComponent(issueKey)}/assignee`, { accountId });
  }

  /** Moves an issue to its workflow's Done status (prefers one named "Done"). */
  async transitionToDone(issueKey: string): Promise<void> {
    const result = await this.moveToCategory(issueKey, "done", { skipIfThere: false });
    if (!result.moved) throw new Error(`${issueKey}: ${result.reason}`);
  }

  /**
   * Moves a work item to a status in a status category ("indeterminate" is In
   * Progress, "done" is Done) through its workflow's own transitions, matched by
   * category, not by name, so it works on any project's workflow. Never throws:
   * it says why it didn't move.
   */
  async moveToCategory(
    issueKey: string,
    category: "indeterminate" | "done",
    options: { skipIfThere?: boolean } = {},
  ): Promise<{ moved: true; to: string } | { moved: false; from: string | null; reason: string }> {
    const wanted = category === "done" ? /^done$/i : /^in progress$/i;
    let from: string | null = null;
    try {
      if (options.skipIfThere !== false) {
        const issue = (await this.request("GET", `/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=status`)) as {
          fields?: { status?: { name?: string; statusCategory?: { key?: string } } };
        };
        from = issue.fields?.status?.name ?? null;
        if (issue.fields?.status?.statusCategory?.key === category) return { moved: false, from, reason: "already there" };
      }
      const path = `/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`;
      const body = (await this.request("GET", path)) as {
        transitions?: { id: string; name?: string; to?: { name?: string; statusCategory?: { key?: string } } }[];
      };
      const matching = (body.transitions ?? []).filter((transition) => transition.to?.statusCategory?.key === category);
      const chosen = matching.find((transition) => wanted.test(transition.to?.name ?? transition.name ?? "")) ?? matching[0];
      if (!chosen) return { moved: false, from, reason: `its workflow has no transition to ${category === "done" ? "a Done" : "an In Progress"} status from here` };
      await this.request("POST", path, { transition: { id: chosen.id } });
      // Jira names statuses in the app account's own language (live, 16 Dec 2026: Chinese), so name the category.
      return { moved: true, to: category === "done" ? "Done" : "In Progress" };
    } catch (error) {
      const status = error instanceof JiraError ? error.status : 0;
      return {
        moved: false,
        from,
        reason:
          status === 403 || status === 401
            ? "Legion isn't allowed to change its status"
            : status === 400
              ? "its workflow asks for something Legion doesn't fill in (a resolution or another required field), so a person moves it"
              : `Jira didn't accept the change (${status || String(error).slice(0, 80)})`,
      };
    }
  }

  async displayName(accountId: string): Promise<string | undefined> {
    try {
      const body = (await this.request(
        "GET",
        `/rest/api/3/user?accountId=${encodeURIComponent(accountId)}`,
      )) as { displayName?: string };
      return body.displayName;
    } catch {
      return undefined;
    }
  }

  async isAdmin(): Promise<boolean> {
    try {
      const body = (await this.request("GET", "/rest/api/3/mypermissions?permissions=ADMINISTER")) as {
        permissions?: { ADMINISTER?: { havePermission?: boolean } };
      };
      return body.permissions?.ADMINISTER?.havePermission === true;
    } catch {
      return false;
    }
  }

  /** Sets an issue property (an app's data on the work item; indexed for JQL when the app declares it). */
  async setProperty(issueKey: string, propertyKey: string, value: unknown): Promise<void> {
    await this.request("PUT", `/rest/api/3/issue/${encodeURIComponent(issueKey)}/properties/${encodeURIComponent(propertyKey)}`, value);
  }

  async getProperty(issueKey: string, propertyKey: string): Promise<unknown> {
    try {
      const body = (await this.request("GET", `/rest/api/3/issue/${encodeURIComponent(issueKey)}/properties/${encodeURIComponent(propertyKey)}`)) as {
        value?: unknown;
      };
      return body.value;
    } catch (error) {
      if (error instanceof JiraError && error.status === 404) return undefined;
      throw error;
    }
  }

  async addComment(issueKey: string, body: Adf): Promise<string> {
    const result = (await this.request(
      "POST",
      `/rest/api/3/issue/${encodeURIComponent(issueKey)}/comment`,
      { body },
    )) as { id: string };
    return result.id;
  }

  /** Creates an issue, using the first non-subtask type if `preferredType` is missing. */
  async createIssue(input: {
    projectKey: string;
    summary: string;
    description: Adf;
    preferredType?: string;
    labels?: string[];
  }): Promise<string> {
    const types = (await this.request(
      "GET",
      `/rest/api/3/issue/createmeta/${encodeURIComponent(input.projectKey)}/issuetypes`,
    )) as { issueTypes?: IssueTypeMeta[] };
    const type = chooseIssueType(types.issueTypes ?? [], input.preferredType ?? "Task");
    if (!type) throw new JiraError(`No issue type in ${input.projectKey}`, 400, types);
    const created = (await this.request("POST", "/rest/api/3/issue", {
      fields: {
        project: { key: input.projectKey },
        issuetype: { id: type.id },
        summary: input.summary.slice(0, 250),
        description: input.description,
        ...(input.labels ? { labels: input.labels } : {}),
      },
    })) as { key: string };
    return created.key;
  }

  /** `blockerKey` blocks `blockedKey` (Jira's standard "Blocks" link type). */
  async linkBlocks(blockerKey: string, blockedKey: string): Promise<void> {
    await this.request("POST", "/rest/api/3/issueLink", {
      type: { name: "Blocks" },
      outwardIssue: { key: blockedKey },
      inwardIssue: { key: blockerKey },
    });
  }

  async attach(issueKey: string, filename: string, mediaType: string, data: Uint8Array<ArrayBuffer> | Uint8Array): Promise<void> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(data)], { type: mediaType }), filename);
    const response = await this.fetchImpl(
      `${this.base}/rest/api/3/issue/${encodeURIComponent(issueKey)}/attachments`,
      {
        method: "POST",
        headers: {
          Authorization: this.bearer(),
          Accept: "application/json",
          "X-Atlassian-Token": "no-check",
        },
        body: form,
      },
    );
    if (!response.ok)
      throw new JiraError(`attach ${issueKey} -> ${response.status}`, response.status, await response.text());
  }
}

/** Flattens Atlassian Document Format to plain text (good enough for job input). */
export function adfToText(node: unknown): string {
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object") return "";
  const value = node as { type?: string; text?: string; content?: unknown[] };
  if (value.type === "text") return value.text ?? "";
  if (value.type === "hardBreak") return "\n";
  const inner = (value.content ?? []).map(adfToText).join("");
  const block = ["paragraph", "heading", "listItem", "codeBlock", "blockquote"];
  return value.type && block.includes(value.type) ? `${inner}\n` : inner;
}
