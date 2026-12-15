// Forge function handlers: Rovo actions and the admin page resolver.
import { asApp, asUser, assumeTrustedRoute, invokeRemote } from "@forge/api";
import ResolverModule from "@forge/resolver";
import { assignToMachine, describeRun, listMachines } from "./machines.js";
import { getMachineHistoryTool, getRunResultTool, listMachinesTool, runOnMachineTool, suggestAnswerTool } from "./mcp.js";
import { answerQuestion, approveRun, assignMachine, clearJob, declineRun, loadPanel, saveJob } from "./panel.js";
import { sampleProjects, trySample } from "./sample.js";
import { onAssigned, onCommented, onUpdated } from "./triggers.js";

// @forge/resolver is CommonJS; under "type": "module" the default import is the
// whole module object, so take its .default when present.
const Resolver = ResolverModule.default ?? ResolverModule;

const REMOTE = "legion-cloud";

function jiraClient(actAsUser) {
  const client = actAsUser ? asUser() : asApp();
  return async (method, path, body) => {
    // Paths are built from validated keys only (see machines.js).
    const response = await client.requestJira(assumeTrustedRoute(path), {
      method,
      headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = text.slice(0, 500);
    }
    return { status: response.status, body: parsed };
  };
}

async function cloud(path, body) {
  const response = await invokeRemote(REMOTE, {
    path,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const text = await response.text();
  if (!response.ok) {
    const error = new Error(`Legion Cloud ${path} -> ${response.status}: ${text.slice(0, 300)}`);
    error.status = response.status;
    error.body = text;
    throw error;
  }
  return text ? JSON.parse(text) : undefined;
}

// --- Rovo actions ------------------------------------------------------------
export async function listMachinesAction() {
  try {
    return await listMachines(cloud);
  } catch (error) {
    console.error(String(error));
    return "Legion Cloud is not reachable right now.";
  }
}

export async function describeRunAction(payload) {
  try {
    return (await describeRun(payload, { jira: jiraClient(true), cloud })).message;
  } catch (error) {
    console.error(String(error));
    return "Legion Cloud is not reachable right now.";
  }
}

export async function assignToMachineAction(payload) {
  const result = await assignToMachine(payload, {
    jira: jiraClient(true),
    cloud,
    accountId: payload?.context?.accountId,
  });
  return result.message;
}

// --- MCP tools (rovo:mcp): any coding agent, as the person who connected it ----
const jiraText = async (path) => {
  const response = await asUser().requestJira(assumeTrustedRoute(path), { headers: { Accept: "*/*" } });
  if (!response.ok) throw new Error(`Jira ${response.status}`);
  return response.text();
};
const accountOf = (payload, context) => payload?.context?.accountId ?? context?.principal?.accountId ?? context?.accountId;
const tool = (name, run) => async (payload, context) => {
  try {
    return await run(payload, context);
  } catch (error) {
    console.error(`[legion] ${name} failed`, String(error));
    return { ok: false, message: "Legion couldn't reach its service just now. Try again in a minute." };
  }
};
export const listMachinesTool_ = tool("list_machines", () => listMachinesTool({ cloud }));
export const runOnMachineTool_ = tool("run_on_machine", (payload, context) =>
  runOnMachineTool(payload, { jira: jiraClient(true), appJira: jiraClient(false), cloud, accountId: accountOf(payload, context) }),
);
export const suggestAnswerTool_ = tool("suggest_answer", (payload, context) =>
  suggestAnswerTool(payload, { jira: jiraClient(true), appJira: jiraClient(false), cloud, accountId: accountOf(payload, context) }),
);
export const getMachineHistoryTool_ = tool("get_machine_history", (payload) => getMachineHistoryTool(payload, { jira: jiraClient(true), cloud }));
export const getRunResultTool_ = tool("get_run_result", (payload) => getRunResultTool(payload, { jira: jiraClient(true), jiraText, cloud }));

// --- Jira event triggers -------------------------------------------------------
// Errors are logged, never thrown: a failed trigger must not retry-storm Jira.
const trigger = (handler, name) => async (event) => {
  try {
    const result = await handler(event, { jira: jiraClient(false), cloud });
    console.log(`[legion] ${name}`, JSON.stringify(result));
  } catch (error) {
    console.error(`[legion] ${name} failed`, String(error));
  }
};
export const assignedTrigger = trigger(onAssigned, "assigned");
export const updatedTrigger = trigger(onUpdated, "updated");
export const commentedTrigger = trigger(onCommented, "commented");

// --- admin page --------------------------------------------------------------
const resolver = new Resolver();
resolver.define("overview", () => cloud("/forge/admin/overview", {}));
resolver.define("pairingCode", ({ payload }) => cloud("/forge/admin/pairing-code", { label: payload?.label }));
resolver.define("saveSettings", ({ payload }) => cloud("/forge/admin/settings", payload ?? {}));
resolver.define("selfCheck", ({ payload }) => cloud("/forge/self-check", { unitId: payload?.unitId }));
// Approving a new machine (type, name, allowed jobs, narrower limits) or turning it away.
// Legion Cloud's refusals are plain sentences for the admin, so they come back as { ok: false, message }.
const adminCall = (path) => async ({ payload }) => {
  try {
    return { ok: true, ...(await cloud(path, payload ?? {})) };
  } catch (error) {
    if (!error.status || error.status >= 500) throw error;
    let message = "Legion couldn't do that just now.";
    try {
      message = JSON.parse(error.body).error ?? message;
    } catch {}
    return { ok: false, message };
  }
};
resolver.define("approveMachine", adminCall("/forge/admin/approve"));
resolver.define("declineMachine", adminCall("/forge/admin/decline"));
resolver.define("removeMachine", adminCall("/forge/admin/remove"));
// "Add a practice machine": Legion hosts a Simulation Server for this site (no hardware, no terminal).
resolver.define("practice", async ({ payload }) => {
  try {
    return { ok: true, ...(await cloud("/forge/admin/practice", { enabled: payload?.enabled !== false })) };
  } catch (error) {
    if (error.status !== 409 && error.status !== 503) throw error;
    let message = "Legion couldn't change the practice machine just now.";
    try {
      message = JSON.parse(error.body).error ?? message;
    } catch {}
    return { ok: false, message };
  }
});
// "Try a sample": the practice machine, a sample work item and its run, as the person.
resolver.define("sampleProjects", () => sampleProjects({ jira: jiraClient(true) }));
resolver.define("trySample", ({ payload, context }) =>
  trySample(payload?.projectKey, { jira: jiraClient(true), cloud, accountId: context?.accountId }),
);
export const adminResolver = resolver.getDefinitions();

// --- the Legion machines page (everyone) ------------------------------------------
const machinesPage = new Resolver();
machinesPage.define("board", () => cloud("/forge/board", {}));
export const machinesResolver = machinesPage.getDefinitions();

// --- Legion's panel on a work item ---------------------------------------------
// The work item comes from Jira's context, never from the page, and every Jira
// call runs as the person, so the panel can do only what they can already do.
const panel = new Resolver();
const issueOf = (context) => context?.extension?.issue?.key;
panel.define("load", ({ context }) => loadPanel(issueOf(context), { jira: jiraClient(true), cloud }));
panel.define("saveJob", ({ payload, context }) =>
  saveJob(issueOf(context), payload ?? {}, { jira: jiraClient(true), cloud, accountId: context?.accountId }),
);
panel.define("clearJob", ({ context }) => clearJob(issueOf(context), { jira: jiraClient(true) }));
panel.define("assign", ({ payload, context }) => assignMachine(issueOf(context), payload?.classKey, { jira: jiraClient(true) }));
// An AI agent's proposed run, and its suggested answers, wait for a person here.
panel.define("approveRun", ({ context }) => approveRun(issueOf(context), { jira: jiraClient(true), cloud, accountId: context?.accountId }));
panel.define("declineRun", ({ context }) =>
  declineRun(issueOf(context), { jira: jiraClient(true), appJira: jiraClient(false), accountId: context?.accountId }),
);
panel.define("answer", ({ payload, context }) =>
  answerQuestion(issueOf(context), payload ?? {}, { jira: jiraClient(true), cloud, accountId: context?.accountId }),
);
export const panelResolver = panel.getDefinitions();
