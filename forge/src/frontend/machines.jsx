// The Legion machines page (Jira's Apps menu): every machine on the site, for
// everyone. One row per machine: its type, its state, the work item it holds,
// who asked for that run, and who approved the machine for this site.
import React, { useEffect, useState } from "react";
import ForgeReconciler, {
  Button,
  DynamicTable,
  Heading,
  Inline,
  Link,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  User,
  useProductContext,
} from "@forge/react";
import { invoke } from "@forge/bridge";

// The four states people use for a shared machine.
const STATE = {
  free: { label: "Free", appearance: "success" },
  running: { label: "Running", appearance: "inprogress" },
  "needs-help": { label: "Needs help", appearance: "moved" },
  "out-of-service": { label: "Out of service", appearance: "removed" },
};

function IssueLink({ issueKey }) {
  const context = useProductContext();
  const base = (context?.siteUrl ?? "").replace(/\/$/, "");
  return <Link href={`${base}/browse/${issueKey}`}>{issueKey}</Link>;
}

function Person({ who }) {
  if (!who) return <Text>—</Text>;
  if (who.accountId)
    return (
      <Inline space="space.050" alignBlock="center">
        <User accountId={who.accountId} />
        {who.viaAgent && <Text>via {who.viaAgent}</Text>}
      </Inline>
    );
  return <Text>{who.name}</Text>;
}

function App() {
  const [machines, setMachines] = useState();
  const [error, setError] = useState();
  const [loading, setLoading] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const result = await invoke("board");
      setMachines(result?.machines ?? []);
      setError(undefined);
    } catch (e) {
      setError(String(e?.message ?? e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    load();
  }, []);

  if (error)
    return (
      <SectionMessage appearance="error" title="Couldn't load Legion's machines">
        <Text>{error}</Text>
      </SectionMessage>
    );
  if (!machines) return <Spinner label="Loading machines" />;

  const counts = Object.fromEntries(Object.keys(STATE).map((key) => [key, machines.filter((m) => m.state === key).length]));
  return (
    <Stack space="space.200">
      <Inline spread="space-between" alignBlock="center">
        <Heading as="h2">Legion machines</Heading>
        <Button onClick={load} isDisabled={loading}>
          {loading ? "Refreshing…" : "Refresh"}
        </Button>
      </Inline>
      <Text>
        Every machine your team can assign work to. Assign a work item to a machine type (Test Rig, Simulation Server, Computer) and
        Legion picks a free one.
      </Text>
      {machines.length === 0 ? (
        <SectionMessage appearance="information" title="No machines on this site yet">
          <Text>
            To see one take a work item, a Jira admin opens ⚙ Settings → Marketplace apps → Legion machines and clicks Try a sample: it adds
            Legion's practice machine, a Simulation Server that Legion hosts. To connect your own machine, they follow Connect a machine on the same
            page.
          </Text>
        </SectionMessage>
      ) : (
        <>
          <Inline space="space.100">
            {Object.entries(STATE).map(([key, state]) => (
              <Lozenge key={key} appearance={state.appearance}>
                {`${state.label} ${counts[key]}`}
              </Lozenge>
            ))}
          </Inline>
          <DynamicTable
            head={{
              cells: [
                { key: "machine", content: "Machine" },
                { key: "type", content: "Type" },
                { key: "state", content: "State" },
                { key: "work", content: "Work item" },
                { key: "asked", content: "Asked by" },
                { key: "owner", content: "Approved by" },
              ],
            }}
            rows={machines.map((machine) => {
              const state = STATE[machine.state] ?? STATE["out-of-service"];
              return {
                key: machine.unitId,
                cells: [
                  { key: "machine", content: machine.computer ? `${machine.label} · on ${machine.computer}` : machine.label },
                  { key: "type", content: machine.className },
                  {
                    key: "state",
                    content: (
                      <Inline space="space.050" alignBlock="center" shouldWrap>
                        <Lozenge appearance={state.appearance}>{state.label}</Lozenge>
                        {machine.reason && <Text>{machine.reason}</Text>}
                      </Inline>
                    ),
                  },
                  {
                    key: "work",
                    content: machine.issueKey ? (
                      <Inline space="space.050" shouldWrap>
                        <IssueLink issueKey={machine.issueKey} />
                        {machine.helpIssueKey && (
                          <>
                            <Text>waits on</Text>
                            <IssueLink issueKey={machine.helpIssueKey} />
                          </>
                        )}
                      </Inline>
                    ) : (
                      "—"
                    ),
                  },
                  { key: "asked", content: machine.issueKey ? <Person who={machine.askedBy} /> : "—" },
                  { key: "owner", content: <Person who={machine.owner} /> },
                ],
              };
            })}
          />
        </>
      )}
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
