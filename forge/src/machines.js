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

/**
 * No agent account for a machine type. Live finding (15 Dec 2026, a fresh free
 * developer site): Jira only creates rovo:agentConnector accounts on sites with
 * Rovo, and an app installed before Rovo was turned on needs reinstalling.
 */
export const noAgent = (name) =>
  `Jira has no ${name} assignee on this site. Legion's machines join Jira as Rovo agents, so the site needs Rovo (Atlassian's demo sites and Teamwork Collection plans have it). If Rovo was turned on after Legion was installed, reinstall Legion.`;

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
  const unit = typeof payload?.unit === "string" ? payload.unit.trim().slice(0, 60) : "";
  const plan = await describeRun({ issueKey, machine: machineClass.name, unit }, { jira, cloud });
  if (!plan.ok) return { ok: false, message: `${plan.message.replace(/ Nothing ran\.$/, "")} ${issueKey} was not assigned.` };
  // The person confirmed the card showing `plan`: its values must be what will really run.
  if (typeof payload?.plan === "string" && payload.plan.trim() && same(payload.plan) !== same(plan.message))
    return { ok: false, message: `What the machine will do is: ${plan.message} That isn't what you were shown, so ${issueKey} was not assigned. Ask again to confirm it.` };
  const agent = await findAgentAccount(machineClass.name, jira);
  if (!agent)
    return { ok: false, message: `${noAgent(machineClass.name)} ${issueKey} was not assigned.` };

  const current = await jira("GET", `/rest/api/3/issue/${q(issueKey)}?fields=assignee,summary`);
  if (current.status === 404) return { ok: false, message: `${issueKey} does not exist or you can't see it.` };
  // Already on this machine: run it again, as the panel's Run again does (Jira
  // only starts the agent when the assignee changes), unless a run is going.
  const again = current.body?.fields?.assignee?.accountId === agent.accountId;
  if (again) {
    const panel = await cloud("/forge/panel", { issueKey });
    if (panel?.run?.live) return { ok: true, message: `The ${machineClass.name} is already running ${issueKey}. Progress is in Legion's panel on the work item.` };
  }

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
  if (again) {
    const clear = await jira("PUT", `/rest/api/3/issue/${q(issueKey)}/assignee`, { accountId: null });
    if (clear.status !== 204)
      return { ok: false, message: `Jira refused the assignment (${clear.status}). You may not have permission to assign ${issueKey}.` };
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
    message: `${again ? "Running" : "Assigned"} ${issueKey} ${again ? "again on" : "to"} the ${machineClass.name}. It will pick a free unit and post progress in the work item's agent panel; the run record is added as a comment when it finishes.`,
  };
}

const SAVED_JOB_PROPERTY = "legion-job"; // as in panel.js
/** The numbers a description states, in order: an agent may reword the sentence, never the values. */
const same = (text) => (text.replace(/(\d),(\d{3})/g, "$1$2").match(/\d+(?:\.\d+)?/g) ?? []).map(Number).join(" ");

/**
 * What the machine will do if this work item is assigned to it, in the same
 * words as Legion's panel ("A free Simulation Server will run ..."), from the
 * job saved on the work item or, with none, the machine type's only job at its
 * defaults. Refuses, as the panel does, past the owner's limits or when no
 * machine of the type is connected. Reads only; the Dispatcher shows it before
 * asking to assign (assign-to-machine, which Rovo confirms).
 */
export async function describeRun(payload, { jira, cloud }) {
  const issueKey = issueKeyFrom(payload);
  if (!issueKey) return { ok: false, message: "Give a work item key such as PLAT-12." };
  const overview = await cloud("/forge/machines", {});
  const connected = (overview.classes ?? []).filter((c) => c.units.length);
  const machineClass = machineClassFrom(payload?.machine);
  if (!machineClass)
    return {
      ok: false,
      message: connected.length ? `Pick one of: ${connected.map((c) => c.name).join(", ")}.` : `No machines are connected on this site yet. ${HOW_TO_CONNECT}`,
    };
  const info = connected.find((c) => c.key === machineClass.key);
  if (!info) return { ok: false, message: `${notConnected(machineClass.name)} Nothing ran.` };

  const issue = await jira("GET", `/rest/api/3/issue/${q(issueKey)}?fields=summary&properties=${SAVED_JOB_PROPERTY}`);
  if (issue.status === 404) return { ok: false, message: `${issueKey} does not exist or you can't see it.` };
  const raw = issue.body?.properties?.[SAVED_JOB_PROPERTY];
  const saved = raw && typeof raw === "object" && raw.classKey === machineClass.key && typeof raw.job === "string" ? raw : undefined;
  const jobs = info.jobs ?? [];
  const job = saved?.job ?? (jobs.length === 1 ? jobs[0].id : undefined);
  if (!job)
    return {
      ok: true,
      message: `No job is saved on ${issueKey} for the ${machineClass.name}, and it offers several: ${jobs.map((j) => j.label ?? j.id).join(", ")}. Choose one in the Legion panel on the work item first, or assign it anyway and the machine will ask which.`,
    };
  const wantedUnit = typeof payload?.unit === "string" ? payload.unit.trim().toLowerCase() : "";
  const unitId = wantedUnit
    ? info.units.find((u) => u.unitId.toLowerCase() === wantedUnit || u.label.toLowerCase() === wantedUnit)?.unitId ?? payload.unit.trim()
    : (saved?.unitId ?? null);
  const values = Object.fromEntries(Object.entries(saved?.values ?? {}).map(([key, value]) => [key, String(value)]));
  const check = await cloud("/forge/job-check", { classKey: machineClass.key, job, values, ...(unitId ? { unitId } : {}) });
  if (!check?.ok) return { ok: false, message: check?.message ?? "Legion couldn't check this job just now. Nothing ran." };
  const asks = check.missing?.length ? ` It will ask for: ${check.missing.join(", ")}.` : "";
  return { ok: true, message: `${check.sentence}${asks}` };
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
