// Admin page: connect machines (pair a Bridge), see every machine's state and
// recent runs, choose who may run each machine class, and return a repaired
// machine to service via its self-check.
import React, { useEffect, useState } from "react";
import ForgeReconciler, {
  Box,
  Button,
  Checkbox,
  Code,
  DynamicTable,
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
  UserPicker,
  useProductContext,
} from "@forge/react";
import { invoke } from "@forge/bridge";

const STATE = {
  ready: { label: "Ready", appearance: "success" },
  busy: { label: "Busy", appearance: "inprogress" },
  "out-of-service": { label: "Out of service", appearance: "removed" },
  offline: { label: "Offline", appearance: "default" },
};

// The same words as the run card and the run record.
const OUTCOME = { completed: "Done", failed: "Failed", rejected: "Not run", canceled: "Canceled", running: "Running", "waiting-for-input": "Waiting for an answer", "needs-help": "Needs help" };

const number = (value) => value.toLocaleString("en-US", { maximumFractionDigits: 20 });

/** The owner's limits for a value, e.g. "5–200 cells per side". */
function ownerRange(spec) {
  const unit = spec.unit ? ` ${spec.unit}` : "";
  if (spec.min !== undefined && spec.max !== undefined) return `${number(spec.min)}–${number(spec.max)}${unit}`;
  if (spec.min !== undefined) return `at least ${number(spec.min)}${unit}`;
  if (spec.max !== undefined) return `at most ${number(spec.max)}${unit}`;
  return "no limit";
}

const isNumeric = (spec) => spec.type === "number" || spec.type === "integer";

/**
 * A new machine waiting for approval: an admin chooses its type and name, the
 * jobs it may run here, and (optionally) narrower limits than its owner's.
 */
function PendingMachine({ machine, classes, onDone }) {
  const [classKey, setClassKey] = useState(machine.classKey ?? classes[0]?.key);
  const [label, setLabel] = useState(machine.label);
  const [allowed, setAllowed] = useState(() => Object.fromEntries(machine.jobs.map((job) => [job.id, true])));
  const [limits, setLimits] = useState({});
  const [message, setMessage] = useState();
  const [busy, setBusy] = useState(false);
  const chosenClass = classes.find((entry) => entry.key === classKey);

  const setLimit = (jobId, key, edge, text) =>
    setLimits((previous) => ({
      ...previous,
      [jobId]: { ...previous[jobId], [key]: { ...previous[jobId]?.[key], [edge]: text } },
    }));

  const decide = async (approve) => {
    setBusy(true);
    setMessage(undefined);
    try {
      let result;
      if (approve) {
        const jobs = {};
        for (const job of machine.jobs) {
          if (!allowed[job.id]) continue;
          const narrowed = {};
          for (const [key, edges] of Object.entries(limits[job.id] ?? {})) {
            const entry = {};
            for (const edge of ["min", "max"]) {
              const text = String(edges?.[edge] ?? "").trim().replace(/,/g, "");
              if (!text) continue;
              const value = Number(text);
              entry[edge] = Number.isFinite(value) ? value : text; // Legion Cloud explains a bad number
            }
            if (Object.keys(entry).length) narrowed[key] = entry;
          }
          jobs[job.id] = narrowed;
        }
        result = await invoke("approveMachine", { unitId: machine.unitId, classKey, label, jobs });
      } else {
        result = await invoke("declineMachine", { unitId: machine.unitId });
      }
      if (!result?.ok) setMessage(result?.message ?? "Legion couldn't do that just now.");
      else
        onDone(
          approve
            ? `${label} is approved as a ${chosenClass?.name ?? "machine"}. Assign a work item to ${chosenClass?.name ?? "it"} to use it.`
            : `${machine.label} was turned away. If its computer connects again, it will wait here again.`,
        );
    } catch (reason) {
      setMessage(String(reason?.message ?? reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SectionMessage appearance="discovery" title={`${machine.label} (${machine.unitId}) wants to join`}>
      <Stack space="space.150">
        <Text>
          {`Connected from ${machine.computer ?? "a paired computer"}${machine.connector ? `, with the ${machine.connector} connector` : ""}. ${
            machine.online ? "Online now." : "Offline right now."
          } It takes no work until you approve it.`}
        </Text>
        <Box>
          <Label labelFor={`type-${machine.unitId}`}>Machine type</Label>
          <Select
            inputId={`type-${machine.unitId}`}
            options={classes.map((entry) => ({ label: entry.name, value: entry.key }))}
            value={chosenClass ? { label: chosenClass.name, value: chosenClass.key } : undefined}
            onChange={(option) => setClassKey(option.value)}
          />
          <HelperMessage>Who can run it is set per machine type, further down this page.</HelperMessage>
        </Box>
        <Box>
          <Label labelFor={`name-${machine.unitId}`}>Name people will know it by</Label>
          <Textfield id={`name-${machine.unitId}`} defaultValue={machine.label} onChange={(event) => setLabel(event.target.value)} />
        </Box>
        <Heading as="h5">Jobs it may run here</Heading>
        {machine.jobs.map((job) => (
          <Stack space="space.075" key={job.id}>
            <Checkbox
              value={job.id}
              label={job.label}
              isChecked={allowed[job.id]}
              onChange={(event) => setAllowed((previous) => ({ ...previous, [job.id]: event.target.checked }))}
            />
            {allowed[job.id] &&
              Object.entries(job.values)
                .filter(([, spec]) => isNumeric(spec))
                .map(([key, spec]) => (
                  <Inline space="space.100" alignBlock="end" key={key}>
                    <Box>
                      <Label labelFor={`${machine.unitId}-${job.id}-${key}-min`}>{`${spec.label ?? key}: lowest`}</Label>
                      <Textfield
                        id={`${machine.unitId}-${job.id}-${key}-min`}
                        placeholder={spec.min !== undefined ? number(spec.min) : "no limit"}
                        onChange={(event) => setLimit(job.id, key, "min", event.target.value)}
                      />
                    </Box>
                    <Box>
                      <Label labelFor={`${machine.unitId}-${job.id}-${key}-max`}>highest</Label>
                      <Textfield
                        id={`${machine.unitId}-${job.id}-${key}-max`}
                        placeholder={spec.max !== undefined ? number(spec.max) : "no limit"}
                        onChange={(event) => setLimit(job.id, key, "max", event.target.value)}
                      />
                    </Box>
                    <Text>{`Owner allows ${ownerRange(spec)}`}</Text>
                  </Inline>
                ))}
          </Stack>
        ))}
        <HelperMessage>
          Leave a limit empty to keep the owner's. You can narrow the owner's limits, never widen them.
        </HelperMessage>
        {message && (
          <SectionMessage appearance="warning">
            <Text>{message}</Text>
          </SectionMessage>
        )}
        <Inline space="space.100">
          <Button appearance="primary" isDisabled={busy} onClick={() => decide(true)}>
            Approve
          </Button>
          <Button isDisabled={busy} onClick={() => decide(false)}>
            Turn away
          </Button>
        </Inline>
      </Stack>
    </SectionMessage>
  );
}

/**
 * "Try a sample": the practice machine, a sample work item in a project the
 * person picks, and its run, in one click. The quickest way to see Legion work.
 */
function TrySample({ onDone }) {
  const context = useProductContext();
  const base = (context?.siteUrl ?? "").replace(/\/$/, "");
  const [projects, setProjects] = useState();
  const [projectKey, setProjectKey] = useState();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState();

  useEffect(() => {
    invoke("sampleProjects")
      .then((list) => {
        setProjects(list ?? []);
        setProjectKey(list?.[0]?.key);
      })
      .catch(() => setProjects([]));
  }, []);

  const go = async () => {
    setBusy(true);
    setResult(undefined);
    try {
      setResult(await invoke("trySample", { projectKey }));
    } catch (reason) {
      setResult({ ok: false, message: String(reason?.message ?? reason) });
    } finally {
      setBusy(false);
      onDone();
    }
  };

  const options = (projects ?? []).map((p) => ({ label: `${p.name} (${p.key})`, value: p.key }));
  return (
    <Stack space="space.100">
      <Heading as="h2">Try a sample</Heading>
      <Text>
        See a machine take a work item, with nothing to connect: Legion adds its practice machine (a Simulation Server it
        hosts), creates a sample work item in the project you pick and assigns it to Simulation Server. The run takes
        under a minute; its progress and record appear on the work item.
      </Text>
      {projects && !options.length ? (
        <SectionMessage appearance="warning">
          <Text>There's no software or business project on this site you can create work items in, so there's nowhere to put the sample. Legion's panel shows in those two kinds of project.</Text>
        </SectionMessage>
      ) : (
        <Stack space="space.100">
          <Label labelFor="sample-project">Project</Label>
          <Select
            inputId="sample-project"
            isLoading={!projects}
            options={options}
            value={options.find((o) => o.value === projectKey)}
            onChange={(option) => setProjectKey(option?.value)}
          />
          <Inline>
            <Button appearance="primary" isDisabled={busy || !projectKey} onClick={go}>
              {busy ? "Starting the sample…" : "Try a sample"}
            </Button>
          </Inline>
        </Stack>
      )}
      {result?.ok && (
        <SectionMessage appearance="success" title={`${result.issueKey} is running on the Practice Server`}>
          <Text>
            {result.sentence.replace(/\.*$/, ".")} <Link href={`${base}/browse/${result.issueKey}`}>Open {result.issueKey}</Link> to
            watch it: Legion's panel is in the right-hand column.
          </Text>
        </SectionMessage>
      )}
      {result && !result.ok && (
        <SectionMessage appearance="warning">
          <Text>
            {result.message}
            {result.issueKey ? " " : ""}
            {result.issueKey && <Link href={`${base}/browse/${result.issueKey}`}>Open {result.issueKey}</Link>}
          </Text>
        </SectionMessage>
      )}
    </Stack>
  );
}

function App() {
  const [overview, setOverview] = useState();
  const [error, setError] = useState();
  const [bridgeLabel, setBridgeLabel] = useState("");
  const [pairing, setPairing] = useState();
  const [busy, setBusy] = useState(false);
  const [checkResult, setCheckResult] = useState();
  const [practiceNote, setPracticeNote] = useState();
  const [decided, setDecided] = useState();
  // Removing a machine takes two clicks: Remove, then "Yes, remove".
  const [removing, setRemoving] = useState();
  const [removeNote, setRemoveNote] = useState();

  // quiet: a background check that fails leaves the page as it is.
  const load = (quiet = false) =>
    invoke("overview")
      .then((value) => {
        setOverview(value);
        setError(undefined);
      })
      .catch((reason) => {
        if (!quiet) setError(String(reason?.message ?? reason));
      });

  useEffect(() => {
    load();
  }, []);

  // While a pairing code is on screen, look for the new machine every few seconds,
  // so "wants to join" appears without reloading the page (for up to 15 minutes).
  const waitingForMachine = Boolean(pairing) && !(overview?.pending?.length > 0);
  useEffect(() => {
    if (!waitingForMachine) return undefined;
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started > 15 * 60_000) clearInterval(timer);
      else load(true);
    }, 4000);
    return () => clearInterval(timer);
  }, [waitingForMachine]);

  const pair = async () => {
    setBusy(true);
    try {
      const result = await invoke("pairingCode", { label: bridgeLabel || "Bridge" });
      setPairing(result);
    } catch (reason) {
      setError(String(reason?.message ?? reason));
    } finally {
      setBusy(false);
    }
  };

  const setOperators = async (classKey, users) => {
    const operators = (users ?? []).map((user) => user.id);
    await invoke("saveSettings", { classKey, operators });
    load();
  };

  const setPractice = async (enabled) => {
    setBusy(true);
    setPracticeNote(undefined);
    try {
      const result = await invoke("practice", { enabled });
      if (!result?.ok) setPracticeNote(result?.message);
      // The practice machine connects within a second or two.
      setTimeout(load, enabled ? 2000 : 0);
    } catch (reason) {
      setError(String(reason?.message ?? reason));
    } finally {
      setBusy(false);
    }
  };

  const removeMachine = async (unitId) => {
    setBusy(true);
    try {
      const result = await invoke("removeMachine", { unitId });
      setRemoveNote({ ok: result?.ok !== false, text: result?.message ?? "" });
      setRemoving(undefined);
      // Drop the row at once; the reload that follows confirms it.
      if (result?.ok !== false)
        setOverview((current) =>
          current && {
            ...current,
            classes: current.classes.map((machineClass) => ({ ...machineClass, units: machineClass.units.filter((unit) => unit.unitId !== unitId) })),
          },
        );
      setTimeout(load, 500);
    } catch (reason) {
      setError(String(reason?.message ?? reason));
    } finally {
      setBusy(false);
    }
  };

  const selfCheck = async (unitId) => {
    setCheckResult({ unitId, pending: true });
    const result = await invoke("selfCheck", { unitId });
    setCheckResult({ unitId, ...result });
    load();
  };

  if (error)
    return (
      <SectionMessage appearance="error" title="Legion Cloud is not reachable">
        <Text>{error}</Text>
      </SectionMessage>
    );
  if (!overview) return <Spinner label="Loading machines" />;

  return (
    <Stack space="space.300">
      <TrySample onDone={() => load(true)} />

      <Heading as="h2">Machines</Heading>
      <Text>
        Each machine class is a Jira assignee. Assign a work item to it, and Legion picks a free unit, runs the job, asks
        for input when it needs it, and writes a run record on the work item.
      </Text>

      {overview.pending?.length > 0 && (
        <Stack space="space.150">
          <Heading as="h3">Waiting for approval</Heading>
          <Text>
            These machines connected from a paired computer. Approve each one before anyone can assign it work: choose its
            type and name, the jobs it may run, and narrower limits if you want them.
          </Text>
          {overview.pending.map((machine) => (
            <PendingMachine
              key={machine.unitId}
              machine={machine}
              classes={overview.classes}
              onDone={(text) => {
                setDecided(text);
                load();
              }}
            />
          ))}
        </Stack>
      )}
      {decided && (
        <SectionMessage appearance="success">
          <Text>{decided}</Text>
        </SectionMessage>
      )}

      {removeNote && (
        <SectionMessage appearance={removeNote.ok ? "success" : "warning"}>
          <Text>{removeNote.text}</Text>
        </SectionMessage>
      )}

      {checkResult && !checkResult.pending && (
        <SectionMessage appearance={checkResult.passed ? "success" : "warning"} title={`Self-check ${checkResult.unitId}`}>
          <Text>{checkResult.detail}</Text>
        </SectionMessage>
      )}

      {overview.classes.map((machineClass) => (
        <Stack space="space.100" key={machineClass.key}>
          <Heading as="h3">{machineClass.name}</Heading>
          <DynamicTable
            head={{
              cells: [
                { key: "unit", content: "Unit" },
                { key: "state", content: "State" },
                { key: "last", content: "Last run" },
                { key: "action", content: "" },
              ],
            }}
            rows={machineClass.units.map((unit) => {
              const last = unit.recentRuns?.[0];
              const state = STATE[unit.state] ?? STATE.offline;
              return {
                key: unit.unitId,
                cells: [
                  { key: "unit", content: `${unit.label} (${unit.unitId})` },
                  {
                    key: "state",
                    content: (
                      <Inline space="space.050">
                        <Lozenge appearance={state.appearance}>{state.label}</Lozenge>
                        {unit.reason && <Text>{unit.reason}</Text>}
                      </Inline>
                    ),
                  },
                  { key: "last", content: last ? `${last.issueKey} · ${OUTCOME[last.outcome] ?? last.outcome}` : "—" },
                  {
                    key: "action",
                    content:
                      removing === unit.unitId ? (
                        <Inline space="space.050" shouldWrap>
                          <Text>Remove {unit.label}? Its past runs stay on their work items.</Text>
                          <Button appearance="danger" isDisabled={busy} onClick={() => removeMachine(unit.unitId)}>
                            Yes, remove
                          </Button>
                          <Button appearance="subtle" onClick={() => setRemoving(undefined)}>
                            Keep it
                          </Button>
                        </Inline>
                      ) : (
                        <Inline space="space.050" shouldWrap>
                          {unit.state === "out-of-service" && (
                            <Button isDisabled={checkResult?.pending} onClick={() => selfCheck(unit.unitId)}>
                              Run self-check
                            </Button>
                          )}
                          {!(overview.practice?.enabled && unit.unitId === overview.practice.unitId) && (
                            <Button
                              appearance="subtle"
                              onClick={() => {
                                setRemoveNote(undefined);
                                setRemoving(unit.unitId);
                              }}
                            >
                              Remove
                            </Button>
                          )}
                        </Inline>
                      ),
                  },
                ],
              };
            })}
            emptyView="No machines connected yet. Connect one below."
          />
          <Label labelFor={`operators-${machineClass.key}`}>Who can run it (leave empty for everyone)</Label>
          <UserPicker
            id={`operators-${machineClass.key}`}
            name={`operators-${machineClass.key}`}
            isMulti
            defaultValue={machineClass.operators}
            onChange={(users) => setOperators(machineClass.key, users)}
          />
        </Stack>
      ))}

      <Heading as="h2">Practice machine</Heading>
      {overview.practice?.enabled ? (
        <Stack space="space.100">
          <Text>
            {overview.practice.label} is on this site. It is a Simulation Server that Legion hosts: it runs real OpenFOAM
            (the lid-driven cavity flow) on Legion's own server. Assign a work item to Simulation Server to try it.
          </Text>
          <Inline>
            <Button isDisabled={busy} onClick={() => setPractice(false)}>
              Remove the practice machine
            </Button>
          </Inline>
        </Stack>
      ) : (
        <Stack space="space.100">
          <Text>
            No machine to hand? Legion can host one for this site: a Simulation Server that runs real OpenFOAM (the
            lid-driven cavity flow) on Legion's own server. Sites share that server, so its runs are kept small: up to 40
            × 40 cells and 2 s of simulated time. Nothing to install, and you can remove it at any time.
          </Text>
          <Inline>
            <Button appearance="primary" isDisabled={busy} onClick={() => setPractice(true)}>
              Add a practice machine
            </Button>
          </Inline>
        </Stack>
      )}
      {practiceNote && (
        <SectionMessage appearance="warning">
          <Text>{practiceNote}</Text>
        </SectionMessage>
      )}

      <Heading as="h2">Connect a machine</Heading>
      <Text>
        Legion Bridge runs on the computer next to the machine and uses the software the machine already has. It connects
        out to Legion, so no firewall changes are needed, and you never copy a password.
      </Text>
      <Inline space="space.100" alignBlock="end">
        <Box>
          <Label labelFor="bridge-label">Name of that computer</Label>
          <Textfield id="bridge-label" placeholder="Lab PC" onChange={(event) => setBridgeLabel(event.target.value)} />
        </Box>
        <Button appearance="primary" isDisabled={busy} onClick={pair}>
          Get a pairing code
        </Button>
      </Inline>
      {pairing && (
        <SectionMessage appearance="information" title={`Your pairing code: ${pairing.code}`}>
          <Stack space="space.100">
            <Text>On the computer next to the machine, run:</Text>
            <Code>{`npx legion-bridge --code ${pairing.code}`}</Code>
            <Text>
              The code works once and lasts {pairing.minutes} minutes. The machine then appears on this page, waiting for
              your approval.
            </Text>
            <Text>Needs Node.js 22 or later on that computer (nodejs.org).</Text>
          </Stack>
        </SectionMessage>
      )}
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
