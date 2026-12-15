// Logic behind the Rovo "Dispatcher" agent's actions and the admin page.
// Every function takes plain inputs plus injected `jira(method, path, body?)`
// and `cloud(path, body)` clients, so it is tested without Forge (test/).

// Must match the rovo:agentConnector names in manifest.yml and MACHINE_CLASSES
// in cloud/src/server.ts. The display name is the Jira assignee name.
export const MACHINE_CLASSES = [
  { key: "test-rig", name: "Test Rig" },
  { key: "simulation-server", name: "Simulation Server" },
  { key: "computer", name: "Computer" },
];
export const DISPATCHER_NAME = "Legion Dispatcher"; // the Rovo agent

const ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,49}-[1-9][0-9]{0,9}$/;
const q = encodeURIComponent;

export function issueKeyFrom(payload) {
  const raw = payload?.issueKey ?? payload?.context?.jira?.issueKey;
  const key = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  return ISSUE_KEY.test(key) ? key : undefined;
}

/** Matches what the model typed ("sim server", "Test rig", "test-rig") to a class. */
export function machineClassFrom(text) {
  const wanted = String(text ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (!wanted) return undefined;
  return (
    MACHINE_CLASSES.find((c) => c.key.replace(/-/g, " ") === wanted || c.name.toLowerCase() === wanted) ??
    MACHINE_CLASSES.find((c) => wanted.includes(c.name.toLowerCase()) || c.name.toLowerCase().includes(wanted)) ??
    MACHINE_CLASSES.find((c) => c.name.toLowerCase().split(" ").some((word) => wanted.split(" ").includes(word)))
  );
}

/**
 * Finds the Jira account of a machine-class agent.
 * Live findings (8 Dec 2026): the assignable/user/picker searches never return
 * agentConnector accounts; GET /users/search lists them with accountType "app".
 * A reinstall creates new agent accounts and deactivates the old ones, so
 * inactive accounts are skipped.
 */
export async function findAgentAccount(className, jira) {
  const wanted = className.toLowerCase();
  const matches = [];
  for (let startAt = 0; startAt < 10_000; startAt += 1000) {
    const response = await jira("GET", `/rest/api/3/users/search?startAt=${startAt}&maxResults=1000`);
    if (response.status >= 400) throw new Error(`Jira user list failed (${response.status})`);
    const page = Array.isArray(response.body) ? response.body : [];
    for (const user of page)
      if (user?.accountType === "app" && user?.active !== false && String(user?.displayName ?? "").toLowerCase() === wanted)
        matches.push({ accountId: user.accountId, displayName: user.displayName });
    if (page.length < 1000) break;
  }
  return matches[0];
}

/** Same wording as Legion Cloud's (jobs.ts notConnected): Jira lists every machine type as an assignee. */
export const HOW_TO_CONNECT =
  "To connect one, a Jira admin opens ⚙ Settings → Marketplace apps → Legion machines and follows Connect a machine. To try Legion first, they can add the practice machine there with one click: a Simulation Server that Legion hosts.";
export const notConnected = (name) => `No ${name} is connected on this site yet. ${HOW_TO_CONNECT}`;

/** Only types with at least one approved machine are listed. */
export async function listMachines(cloud) {
  const overview = await cloud("/forge/machines", {});
  const lines = overview.classes
    .filter((c) => c.units.length)
    .map((c) => {
      const units = c.units.map((u) => `${u.label}${u.unitId ? ` [${u.unitId}]` : ""} (${u.state}${u.reason ? `: ${u.reason}` : ""})`).join(", ");
      return `- ${c.name}: ${c.free} free of ${c.units.length}${c.restricted ? " · operators only" : ""} — ${units}`;
    });
  if (!lines.length) return `No machines are connected on this site yet. ${HOW_TO_CONNECT}`;
  return `Machines on this site:\n${lines.join("\n")}`;
}

/**
 * Assigns a work item to a machine class on behalf of the person chatting with
 * the Rovo agent. Runs asUser, so Jira invokes the machine (Jira only invokes
 * agents for human assignments) and the changelog names the person. Before
 * assigning, it tells Legion Cloud that the Dispatcher made this assignment so
 * the run record reads "Assigned by <agent> (AI agent) · approved by <person>".
 * The target account comes from the class name, never from model input.
 */
export async function assignToMachine(payload, { jira, cloud, accountId }) {
  const issueKey = issueKeyFrom(payload);
  if (!issueKey) return { ok: false, message: "Give a work item key such as PLAT-12." };
  const machineClass = machineClassFrom(payload?.machine);
  if (!machineClass)
    return { ok: false, message: `Pick one of: ${MACHINE_CLASSES.map((c) => c.name).join(", ")}.` };
  const overview = await cloud("/forge/machines", {});
  if (!overview.classes?.find((c) => c.key === machineClass.key)?.units.length)
    return { ok: false, message: `${notConnected(machineClass.name)} ${issueKey} was not assigned.` };
  const unit = typeof payload?.unit === "string" ? payload.unit.trim().slice(0, 60) : "";
  const agent = await findAgentAccount(machineClass.name, jira);
  if (!agent)
    return { ok: false, message: `The ${machineClass.name} agent is not set up on this site yet. Ask an admin to check the app installation.` };

  const current = await jira("GET", `/rest/api/3/issue/${q(issueKey)}?fields=assignee,summary`);
  if (current.status === 404) return { ok: false, message: `${issueKey} does not exist or you can't see it.` };
  if (current.body?.fields?.assignee?.accountId === agent.accountId)
    return { ok: true, message: `${issueKey} is already assigned to the ${machineClass.name}.` };

  if (unit && !accountId) return { ok: false, message: "I couldn't tell who is asking, so I can't reserve a specific unit. Try again without one." };
  if (accountId) {
    const note = { issueKey, agentName: DISPATCHER_NAME, approverAccountId: accountId };
    try {
      await cloud("/forge/agent-assignment", unit ? { ...note, classKey: machineClass.key, unit } : note);
    } catch (error) {
      // Attribution alone is best effort, but a unit the person asked for must be honoured.
      if (unit) return { ok: false, message: unitRefusal(error, unit) };
    }
  }
  const put = await jira("PUT", `/rest/api/3/issue/${q(issueKey)}/assignee`, { accountId: agent.accountId });
  if (put.status !== 204)
    return { ok: false, message: `Jira refused the assignment (${put.status}). You may not have permission to assign ${issueKey}.` };
  if (unit)
    return {
      ok: true,
      message: `Assigned ${issueKey} to the ${machineClass.name}, to run on ${unit}. If that unit is busy the job waits for it; progress appears in the work item's agent panel and the run record is added as a comment when it finishes.`,
    };
  return {
    ok: true,
    message: `Assigned ${issueKey} to the ${machineClass.name}. It will pick a free unit and post progress in the work item's agent panel; the run record is added as a comment when it finishes.`,
  };
}

function unitRefusal(error, unit) {
  if (error?.status === 422) {
    try {
      return `${JSON.parse(error.body).error} Nothing was assigned.`;
    } catch {
      // fall through
    }
  }
  return `I couldn't reserve ${unit} just now, so nothing was assigned. Try again, or assign without a specific unit.`;
}
