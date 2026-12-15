// Legion's panel on a work item. It shows what the machine is doing now, and
// the job form: the machine type, the job and its values, each with the
// owner's limit, then one button to hand the work item to the machine.
import React, { useEffect, useRef, useState } from "react";
import ForgeReconciler, {
  Box,
  Button,
  ButtonGroup,
  ErrorMessage,
  Heading,
  HelperMessage,
  Inline,
  Label,
  Link,
  Lozenge,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Text,
  Textfield,
  User,
  useProductContext,
} from "@forge/react";
import { invoke } from "@forge/bridge";

const OUTCOME = {
  completed: { label: "Done", appearance: "success" },
  failed: { label: "Failed", appearance: "removed" },
  rejected: { label: "Not run", appearance: "moved" },
  canceled: { label: "Canceled", appearance: "default" },
};

/**
 * The run's state: Running, Needs help, Done, Failed… Out of service is a
 * machine's state, not a run's, so it never appears here (see RunCard).
 */
function runState(run) {
  if (run.live) {
    if (run.help) return { label: "Needs help", appearance: "moved" };
    if (run.question) return { label: "Waiting for an answer", appearance: "moved" };
    if (run.queued) return { label: "Queued", appearance: "default" };
    return { label: "Running", appearance: "inprogress" };
  }
  return OUTCOME[run.outcome] ?? { label: run.outcome, appearance: "default" };
}

/** In the person's own time zone: "08:24", or "12 Dec, 08:24" when not today. */
function time(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  const clock = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return date.toDateString() === new Date().toDateString()
    ? clock
    : `${date.toLocaleDateString([], { day: "numeric", month: "short" })}, ${clock}`;
}

/** "1–60 s, set by the owner. Default 10." */
function limitText(spec) {
  const unit = spec.unit ? ` ${spec.unit}` : "";
  const number = (value) => Number(value).toLocaleString("en-US", { maximumFractionDigits: 20 });
  let limit = "";
  if (spec.enum) limit = `One of: ${spec.enum.join(", ")}`;
  else if (spec.min !== undefined && spec.max !== undefined) limit = `${number(spec.min)}–${number(spec.max)}${unit}`;
  else if (spec.min !== undefined) limit = `At least ${number(spec.min)}${unit}`;
  else if (spec.max !== undefined) limit = `At most ${number(spec.max)}${unit}`;
  const parts = [];
  if (limit) parts.push(`${limit}, set by the owner.`);
  if (spec.default !== undefined) parts.push(`Default ${typeof spec.default === "number" ? number(spec.default) : String(spec.default)}.`);
  else if (spec.required) parts.push("Leave it empty and the machine asks when it runs.");
  return parts.join(" ");
}

/**
 * The machine's question, answered here by a person: an AI agent's suggestion
 * (approve it) or their own answer. "Agents propose. People approve."
 */
function Question({ run, busy, onAnswer }) {
  const [text, setText] = useState("");
  const suggestion = run.suggestion;
  return (
    <SectionMessage appearance="information" title="The machine is asking">
      <Text>{run.question}</Text>
      {suggestion && (
        <Stack space="space.050">
          <Text>
            <Strong>{suggestion.agentName} (AI agent) suggests: {suggestion.answer}</Strong>
          </Text>
          {suggestion.reason && <Text>Reason: {suggestion.reason}</Text>}
          <Inline>
            <Button appearance="primary" isDisabled={busy} onClick={() => onAnswer({ approveSuggestion: true })}>
              Approve answer {suggestion.answer.length <= 12 ? suggestion.answer : ""}
            </Button>
          </Inline>
        </Stack>
      )}
      <Box>
        <Label labelFor="legion-answer">{suggestion ? "Or your own answer" : "Your answer"}</Label>
        <Textfield id="legion-answer" defaultValue="" onChange={(event) => setText(event.target.value)} />
      </Box>
      <Inline>
        <Button isDisabled={busy || !text.trim()} onClick={() => onAnswer({ text })}>
          Send answer
        </Button>
      </Inline>
    </SectionMessage>
  );
}

/** An AI agent's proposed run, waiting for a person's Approve. */
function Proposal({ proposal, values, busy, onApprove, onDecline }) {
  return (
    <SectionMessage appearance="discovery" title={`${proposal.agentName} wants to run this`}>
      <Text>
        {proposal.agentName} (AI agent), acting for {proposal.actingForName ?? "a person"}, proposes: {proposal.sentence}
      </Text>
      {values && <Text>Values set: {values}</Text>}
      {proposal.reason && <Text>Reason: {proposal.reason}</Text>}
      <Text>Nothing runs until a person approves it.</Text>
      <ButtonGroup>
        <Button appearance="primary" isDisabled={busy} onClick={onApprove}>
          Approve and run
        </Button>
        <Button isDisabled={busy} onClick={onDecline}>
          Decline
        </Button>
      </ButtonGroup>
    </SectionMessage>
  );
}

/**
 * Who started the run, as its record says it: a person, an AI agent and the
 * person who approved it, or an automation rule. People show with their avatar.
 */
function ByLine({ by }) {
  if (!by) return null;
  const person = (accountId) => (accountId ? <User accountId={accountId} /> : <Text>someone</Text>);
  const line = (...parts) => (
    <Inline space="space.050" alignBlock="center" shouldWrap>
      {parts}
    </Inline>
  );
  switch (by.kind) {
    case "automation":
      return <Text>{`Assigned by ${by.name ?? "an automation rule"} (automation rule)`}</Text>;
    case "app":
      return <Text>{`Assigned by ${by.name ?? "another app"} (app)`}</Text>;
    case "proposed":
      return line(
        <Text key="a">{`Proposed by ${by.agentName} (AI agent), acting for`}</Text>,
        <Box key="b">{person(by.actingFor)}</Box>,
        <Text key="c">· approved by</Text>,
        <Box key="d">{person(by.accountId)}</Box>,
      );
    case "agent-for":
      return line(<Text key="a">{`Assigned by ${by.agentName} (AI agent), acting for`}</Text>, <Box key="b">{person(by.accountId)}</Box>);
    case "agent-approved":
      return line(
        <Text key="a">{`Assigned by ${by.agentName} (AI agent) · approved by`}</Text>,
        <Box key="b">{person(by.accountId)}</Box>,
      );
    default:
      return line(<Text key="a">Assigned by</Text>, <Box key="b">{person(by.accountId)}</Box>);
  }
}

/**
 * One card for the work item's latest run: its state, what it was asked to do,
 * who started it, what it needs now (an answer or a person), and its result.
 */
function RunCard({ run, busy, onAnswer }) {
  const state = runState(run);
  // The name people use, then the id once (for JQL and logs).
  const where = run.unit ? `${run.unit.label} · ${run.unit.unitId}` : run.className;
  return (
    <Stack space="space.100">
      <Inline space="space.100" alignBlock="center">
        <Lozenge appearance={state.appearance}>{state.label}</Lozenge>
        <Text>
          {where} · {run.live ? `started ${time(run.startedAt)}` : `ended ${time(run.endedAt)}`}
        </Text>
      </Inline>
      {run.job && (
        <Text>
          <Strong>Job:</Strong> {run.job}
        </Text>
      )}
      <ByLine by={run.by} />
      {run.help && (
        <SectionMessage appearance="warning" title="The machine needs a person">
          <Text>{run.help.step}</Text>
          {run.help.issueKey && (
            <Text>
              It's on <IssueLink issueKey={run.help.issueKey} />. The machine carries on when that is Done.
            </Text>
          )}
        </SectionMessage>
      )}
      {run.question && <Question run={run} busy={busy} onAnswer={onAnswer} />}
      {run.live && !run.help && !run.question && run.lastStep && <Text>{run.lastStep}</Text>}
      {!run.live && run.summary && <Text>{run.summary}</Text>}
      {run.files?.length > 0 && <Text>{`Results attached to this work item: ${run.files.join(", ")}`}</Text>}
      {run.saving && <Text>Attaching the results and the run record to this work item…</Text>}
      {run.repairIssueKey && run.unit?.state === "out-of-service" && (
        <SectionMessage appearance="warning" title={`${run.unit?.label ?? "The machine"} is out of service`}>
          <Text>
            It goes back into service after its self-check passes, once{" "}
            <IssueLink issueKey={run.repairIssueKey} /> (the repair) is resolved.
          </Text>
        </SectionMessage>
      )}
    </Stack>
  );
}

/**
 * A link to another work item. Absolute: a relative /browse/KEY inside the
 * app's frame sends Jira's router to a blank page (live, PLAT-33548).
 */
function IssueLink({ issueKey }) {
  const context = useProductContext();
  const base = (context?.siteUrl ?? "").replace(/\/$/, "");
  return <Link href={`${base}/browse/${issueKey}`}>{issueKey}</Link>;
}

function App() {
  const [panel, setPanel] = useState();
  const [error, setError] = useState();
  const [classKey, setClassKey] = useState();
  const [jobId, setJobId] = useState();
  const [unitId, setUnitId] = useState("");
  const [values, setValues] = useState({});
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState();
  const [notice, setNotice] = useState();
  // Set when this person just assigned it: the run appears a few seconds later.
  const [starting, setStarting] = useState();
  const timer = useRef();

  const load = () =>
    invoke("load")
      .then((value) => {
        setPanel(value);
        setError(undefined);
        return value;
      })
      .catch((reason) => setError(String(reason?.message ?? reason)));

  useEffect(() => {
    load().then((value) => {
      if (!value) return;
      const saved = value.savedJob;
      // Default to the machine this work item is saved for, assigned to, or last ran on.
      const known = (key) => value.classes.find((c) => c.key === key);
      const start = known(saved?.classKey) ?? known(value.assignee?.machineClass) ?? known(value.run?.classKey) ?? value.classes[0];
      setClassKey(start?.key);
      // A saved job the machine no longer offers falls back to its first job.
      const offered = start?.jobs.some((j) => j.id === saved?.job);
      setJobId(offered ? saved.job : start?.jobs[0]?.id);
      setUnitId(saved?.unitId ?? "");
      setValues(Object.fromEntries(Object.entries(saved?.values ?? {}).map(([key, v]) => [key, String(v)])));
    });
  }, []);

  // A new run has started once the latest run began after the assignment.
  const started = starting && panel?.run && Date.parse(panel.run.startedAt) >= starting - 5000;
  useEffect(() => {
    if (started) setNotice(undefined);
    if (started || (starting && Date.now() - starting > 60000)) setStarting(undefined);
  }, [started, panel]);

  // While a run is live, or one is about to start, keep the state fresh.
  // (Refreshing while idle reloaded Jira's whole page, live 15 Dec: don't.)
  useEffect(() => {
    clearInterval(timer.current);
    if (panel?.run?.live || starting) timer.current = setInterval(load, starting ? 2500 : 5000);
    return () => clearInterval(timer.current);
  }, [panel?.run?.live, starting]);

  if (error)
    return (
      <SectionMessage appearance="error" title="Legion isn't reachable right now">
        <Text>Try again in a minute. ({error})</Text>
      </SectionMessage>
    );
  if (!panel) return <Spinner label="Loading Legion" />;

  if (!panel.classes.length && !panel.run)
    return (
      <SectionMessage appearance="information" title="No machines connected yet">
        <Text>
          A Jira admin adds one on Legion's admin page (⚙ Settings → Marketplace apps → Legion machines): a practice machine
          that Legion hosts, with one click, or their own machine with a pairing code and one command on the computer next
          to it.
        </Text>
      </SectionMessage>
    );

  const machineClass = panel.classes.find((c) => c.key === classKey);
  const job = machineClass?.jobs.find((j) => j.id === jobId);
  const live = panel.run?.live || Boolean(starting);
  const saved = panel.savedJob;
  const showForm = !live && (editing || !saved);

  const save = async () => {
    setBusy(true);
    setResult(undefined);
    setNotice(undefined);
    try {
      const outcome = await invoke("saveJob", { classKey, job: jobId, unitId: unitId || null, values });
      setResult(outcome);
      if (outcome.ok) {
        setEditing(false);
        await load();
      }
    } catch (reason) {
      setResult({ ok: false, message: String(reason?.message ?? reason) });
    } finally {
      setBusy(false);
    }
  };

  const assign = async (key) => {
    setBusy(true);
    setNotice(undefined);
    try {
      const outcome = await invoke("assign", { classKey: key });
      setNotice(outcome);
      if (outcome.ok) setStarting(Date.now());
    } catch (reason) {
      setNotice({ ok: false, message: String(reason?.message ?? reason) });
    } finally {
      setBusy(false);
    }
  };

  // A person's decision on an AI agent's proposal or suggestion.
  const decide = async (call, payload, startsRun) => {
    setBusy(true);
    setNotice(undefined);
    try {
      const outcome = await invoke(call, payload);
      setNotice(outcome);
      if (outcome.ok && startsRun) setStarting(Date.now());
      await load();
    } catch (reason) {
      setNotice({ ok: false, message: String(reason?.message ?? reason) });
    } finally {
      setBusy(false);
    }
  };
  const proposal = !live && saved?.proposal?.status === "pending" ? saved.proposal : undefined;

  const savedClass = saved ? panel.classes.find((c) => c.key === saved.classKey) : undefined;
  const savedJob = savedClass?.jobs.find((j) => j.id === saved?.job);
  const savedValues = saved
    ? Object.entries(saved.values ?? {})
        .map(([key, value]) => {
          const spec = savedJob?.values[key];
          return `${spec?.label ?? key} ${Number.isFinite(value) ? Number(value).toLocaleString("en-US") : String(value)}${spec?.unit ? ` ${spec.unit}` : ""}`;
        })
        .join(", ")
    : "";

  return (
    <Stack space="space.200">
      {starting && !started && (
        <Inline space="space.100" alignBlock="center">
          <Spinner size="small" label="Starting" />
          <Text>Starting on the machine…</Text>
        </Inline>
      )}
      {proposal && (
        <Proposal
          proposal={proposal}
          values={savedValues}
          busy={busy}
          onApprove={() => decide("approveRun", {}, true)}
          onDecline={() => decide("declineRun", {}, false)}
        />
      )}
      {panel.run && (!starting || started) && <RunCard run={panel.run} busy={busy} onAnswer={(answer) => decide("answer", answer, false)} />}

      {notice && (
        <SectionMessage appearance={notice.ok ? "success" : "error"}>
          <Text>{notice.message}</Text>
        </SectionMessage>
      )}

      {saved && !showForm && (
        <Stack space="space.100">
          <Heading as="h4">Job</Heading>
          <Text>
            {savedJob?.label ?? saved.job} on {saved.unitId ?? `any free ${savedClass?.name ?? saved.classKey}`}
            {savedValues ? `: ${savedValues}` : ""}
          </Text>
          {result?.ok && <Text>{result.sentence}</Text>}
          {result?.ok && result.missing?.length > 0 && <Text>It will ask for: {result.missing.join(", ")}.</Text>}
          {!live && !proposal && (
            <ButtonGroup>
              <Button appearance="primary" isDisabled={busy || !savedClass || !savedJob} onClick={() => assign(saved.classKey)}>
                {panel.assignee?.machineClass === saved.classKey ? "Run again" : `Assign to ${savedClass?.name ?? "the machine"}`}
              </Button>
              <Button isDisabled={busy} onClick={() => setEditing(true)}>
                Change job
              </Button>
            </ButtonGroup>
          )}
          {!savedClass && <Text>No {saved.classKey} is connected right now, so this job can't run yet.</Text>}
          {savedClass && !savedJob && (
            <Text>
              The {savedClass.name} doesn't offer the saved job "{saved.job}" any more. Choose Change job to pick another.
            </Text>
          )}
        </Stack>
      )}

      {showForm && machineClass && (
        <Stack space="space.150">
          <Heading as="h4">Run this work item on a machine</Heading>
          <Box>
            <Label labelFor="legion-type">Machine type</Label>
            <Select
              inputId="legion-type"
              options={panel.classes.map((c) => ({
                label: `${c.name} (${c.units.filter((u) => u.state === "ready").length} of ${c.units.length} free)`,
                value: c.key,
              }))}
              value={{ label: machineClass.name, value: machineClass.key }}
              onChange={(option) => {
                const next = panel.classes.find((c) => c.key === option.value);
                setClassKey(option.value);
                setJobId(next?.jobs[0]?.id);
                setUnitId("");
                setValues({});
                setResult(undefined);
              }}
            />
          </Box>

          {machineClass.jobs.length > 0 && (
            <Box>
              <Label labelFor="legion-job">Job</Label>
              <Select
                inputId="legion-job"
                options={machineClass.jobs.map((j) => ({ label: j.label, value: j.id }))}
                value={job ? { label: job.label, value: job.id } : undefined}
                onChange={(option) => {
                  setJobId(option.value);
                  setValues({});
                  setResult(undefined);
                }}
              />
              {job?.description && <HelperMessage>{job.description}</HelperMessage>}
            </Box>
          )}

          {job &&
            Object.entries(job.values).map(([key, spec]) => (
              <Box key={key}>
                <Label labelFor={`legion-value-${key}`}>
                  {spec.label ?? key}
                  {spec.unit ? ` (${spec.unit})` : ""}
                </Label>
                {spec.enum || spec.type === "boolean" ? (
                  <Select
                    inputId={`legion-value-${key}`}
                    options={(spec.enum ?? ["yes", "no"]).map((option) => ({ label: String(option), value: String(option) }))}
                    value={values[key] ? { label: values[key], value: values[key] } : undefined}
                    onChange={(option) => setValues({ ...values, [key]: option.value })}
                  />
                ) : (
                  // Uncontrolled: a controlled field drops keystrokes when typing fast.
                  // The key remounts it (empty) when the machine type or job changes.
                  <Textfield
                    key={`${classKey}-${jobId}-${key}`}
                    id={`legion-value-${key}`}
                    type={spec.type === "integer" || spec.type === "number" ? "number" : "text"}
                    placeholder={spec.default !== undefined ? String(spec.default) : ""}
                    defaultValue={values[key] ?? ""}
                    onChange={(event) => {
                      const text = event.target.value;
                      setValues((current) => ({ ...current, [key]: text }));
                    }}
                  />
                )}
                <HelperMessage>{limitText(spec)}</HelperMessage>
              </Box>
            ))}

          {machineClass.units.length > 1 && (
            <Box>
              <Label labelFor="legion-unit">Which one</Label>
              <Select
                inputId="legion-unit"
                options={[
                  { label: `Any free ${machineClass.name}`, value: "" },
                  ...machineClass.units
                    .filter((u) => !job || u.jobs.includes(job.id))
                    .map((u) => ({ label: `${u.label} (${u.unitId}) · ${u.state}`, value: u.unitId })),
                ]}
                value={{ label: unitId || `Any free ${machineClass.name}`, value: unitId }}
                onChange={(option) => setUnitId(option.value)}
              />
            </Box>
          )}

          {result && !result.ok && <ErrorMessage>{result.message}</ErrorMessage>}

          <ButtonGroup>
            <Button appearance="primary" isDisabled={busy || !job} onClick={save}>
              Save job
            </Button>
            {saved && (
              <Button isDisabled={busy} onClick={() => setEditing(false)}>
                Cancel
              </Button>
            )}
          </ButtonGroup>
        </Stack>
      )}

      {showForm && !machineClass && panel.classes.length > 0 && <Text>Pick a machine type.</Text>}
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
