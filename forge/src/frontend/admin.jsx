// Admin page: connect machines (pair a Bridge), see every machine's state and
// recent runs, choose who may run each machine class, and return a repaired
// machine to service via its self-check.
import React, { useEffect, useState } from "react";
import ForgeReconciler, {
  Box,
  Button,
  Code,
  DynamicTable,
  Heading,
  Inline,
  Label,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  Textfield,
  UserPicker,
} from "@forge/react";
import { invoke } from "@forge/bridge";

const STATE = {
  ready: { label: "Ready", appearance: "success" },
  busy: { label: "Busy", appearance: "inprogress" },
  "out-of-service": { label: "Out of service", appearance: "removed" },
  offline: { label: "Offline", appearance: "default" },
};

function App() {
  const [overview, setOverview] = useState();
  const [error, setError] = useState();
  const [bridgeLabel, setBridgeLabel] = useState("");
  const [pairing, setPairing] = useState();
  const [busy, setBusy] = useState(false);
  const [checkResult, setCheckResult] = useState();
  const [practiceNote, setPracticeNote] = useState();

  const load = () =>
    invoke("overview")
      .then((value) => {
        setOverview(value);
        setError(undefined);
      })
      .catch((reason) => setError(String(reason?.message ?? reason)));

  useEffect(() => {
    load();
  }, []);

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
      <Heading as="h2">Machines</Heading>
      <Text>
        Each machine class is a Jira assignee. Assign a work item to it, and Legion picks a free unit, runs the job, asks
        for input when it needs it, and writes a run record on the work item.
      </Text>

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
                  { key: "last", content: last ? `${last.issueKey} · ${last.outcome}` : "—" },
                  {
                    key: "action",
                    content:
                      unit.state === "out-of-service" ? (
                        <Button
                          isDisabled={checkResult?.pending}
                          onClick={() => selfCheck(unit.unitId)}
                        >
                          Run self-check
                        </Button>
                      ) : (
                        ""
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
              The code works once and lasts {pairing.minutes} minutes. The machine then appears on this page.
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
