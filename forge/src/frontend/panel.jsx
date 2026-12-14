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
  Text,
  Textfield,
} from "@forge/react";
import { invoke } from "@forge/bridge";

const OUTCOME = {
  completed: { label: "Done", appearance: "success" },
  failed: { label: "Failed", appearance: "removed" },
  rejected: { label: "Not run", appearance: "moved" },
  canceled: { label: "Canceled", appearance: "default" },
};

/** The one state word for a run, the same everywhere: Running, Needs help, Out of service… */
function runState(run) {
  if (run.live) {
    if (run.help) return { label: "Needs help", appearance: "moved" };
    if (run.question) return { label: "Waiting for an answer", appearance: "moved" };
    if (run.queued) return { label: "Queued", appearance: "default" };
    return { label: "Running", appearance: "inprogress" };
  }
  if (run.repairIssueKey) return { label: "Out of service", appearance: "removed" };
  return OUTCOME[run.outcome] ?? { label: run.outcome, appearance: "default" };
}

const time = (iso) => (iso ? iso.slice(11, 16) : "");

/** "1–60 s, set by the owner. Default 10." */
function limitText(spec) {
  const unit = spec.unit ? ` ${spec.unit}` : "";
  const number = (value) => Number(value).toLocaleString("en-US");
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

function RunCard({ run }) {
  const state = runState(run);
  const where = run.unit ? `${run.unit.label} (${run.unit.unitId})` : run.className;
  return (
    <Stack space="space.100">
      <Inline space="space.100" alignBlock="center">
        <Lozenge appearance={state.appearance}>{state.label}</Lozenge>
        <Text>
          {where} · {run.live ? `started ${time(run.startedAt)} UTC` : `ended ${time(run.endedAt)} UTC`}
        </Text>
      </Inline>
      {run.help && (
        <SectionMessage appearance="warning" title="The machine needs a person">
          <Text>{run.help.step}</Text>
          {run.help.issueKey && (
            <Text>
              It's on <Link href={`/browse/${run.help.issueKey}`}>{run.help.issueKey}</Link>. The machine carries on when that is Done.
            </Text>
          )}
        </SectionMessage>
      )}
      {run.question && (
        <SectionMessage appearance="information" title="The machine is asking">
          <Text>{run.question}</Text>
          <Text>Answer in the work item's agent panel, or in a comment.</Text>
        </SectionMessage>
      )}
      {run.live && !run.help && !run.question && run.lastStep && <Text>{run.lastStep}</Text>}
      {!run.live && run.summary && <Text>{run.summary}</Text>}
      {run.repairIssueKey && (
        <Text>
          Repair ticket: <Link href={`/browse/${run.repairIssueKey}`}>{run.repairIssueKey}</Link>
        </Text>
      )}
    </Stack>
  );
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
      const first = value.classes[0];
      setClassKey(saved?.classKey ?? first?.key);
      setJobId(saved?.job ?? first?.jobs[0]?.id);
      setUnitId(saved?.unitId ?? "");
      setValues(Object.fromEntries(Object.entries(saved?.values ?? {}).map(([key, v]) => [key, String(v)])));
    });
  }, []);

  // While a run is live, keep the state fresh.
  useEffect(() => {
    clearInterval(timer.current);
    if (panel?.run?.live) timer.current = setInterval(load, 5000);
    return () => clearInterval(timer.current);
  }, [panel?.run?.live]);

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
          A Jira admin connects one in Jira settings → Apps → Legion machines: it gives a pairing code and one command to run
          on the computer next to the machine.
        </Text>
        <Text>To try it with no hardware, any laptop can join with the built-in benchmark: npx legion-bridge add benchmark</Text>
      </SectionMessage>
    );

  const machineClass = panel.classes.find((c) => c.key === classKey);
  const job = machineClass?.jobs.find((j) => j.id === jobId);
  const live = panel.run?.live;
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
      setTimeout(load, 3000);
    } catch (reason) {
      setNotice({ ok: false, message: String(reason?.message ?? reason) });
    } finally {
      setBusy(false);
    }
  };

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
      {panel.run && <RunCard run={panel.run} />}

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
          {!live && (
            <ButtonGroup>
              <Button appearance="primary" isDisabled={busy || !savedClass} onClick={() => assign(saved.classKey)}>
                {panel.assignee?.machineClass === saved.classKey ? "Run again" : `Assign to ${savedClass?.name ?? "the machine"}`}
              </Button>
              <Button isDisabled={busy} onClick={() => setEditing(true)}>
                Change job
              </Button>
            </ButtonGroup>
          )}
          {!savedClass && <Text>No {saved.classKey} is connected right now, so this job can't run yet.</Text>}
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
                  <Textfield
                    id={`legion-value-${key}`}
                    type={spec.type === "integer" || spec.type === "number" ? "number" : "text"}
                    placeholder={spec.default !== undefined ? String(spec.default) : ""}
                    value={values[key] ?? ""}
                    onChange={(event) => setValues({ ...values, [key]: event.target.value })}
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
