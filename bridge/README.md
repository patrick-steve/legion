# legion-bridge

Make the machines next to this computer **Jira assignees**, with Legion for Atlassian Jira.

Assign a work item to a machine, and it runs the job. It reports progress and asks when it needs a value. When it needs a person for a step (plug something in, unplug it, load a sample), it puts a task on their Jira board and carries on when that task is Done. The result files and a run record land on the work item.

`legion-bridge` is the small program that runs on the computer next to the machine. It dials **out** to Legion, so nothing on your network accepts connections and no ports need opening.

## Try it with your own computer (no hardware needed)

You need Node.js 22.4 or later ([nodejs.org](https://nodejs.org)), and Legion installed on your Jira site.

1. In Jira, open **Legion → Connect a machine** and get a pairing code. It works once and lasts 10 minutes.
2. On your computer:

   ```sh
   npx legion-bridge add benchmark
   npx legion-bridge --code K7Q-4MX
   ```

   It prints `Online: pc-01 as Computer. Assign Computer a work item in Jira.`
3. A Jira admin approves the new machine on Legion's admin page (**PC 1 wants to join → Approve**). Until then it takes no work.
4. In Jira, assign a work item to **Computer**. Keep the terminal open while it runs.

The built-in `benchmark` connector offers two jobs:

- **Processor benchmark:** SHA-256 hashing on 1–16 threads for 1–60 s. It attaches the speed for each second (`results.csv`) and a chart.
- **Mains vs battery comparison** (laptops): it runs on mains power, then asks a person to unplug the computer. It **checks for itself** that the computer really is on battery before running again, and asks again if it isn't. Then it reports the difference.

## Commands

```text
legion-bridge [--code <code>] [--name <computer name>]
    Pair this computer (first time only), then keep its machines online.
legion-bridge add <connector> [--name <machine name>] [--type <machine type>] [--label <name in Jira>]
    Put a machine on this computer. <connector> is a built-in name or a connector file.
legion-bridge list
    Show what this computer is connected to, its machines and the jobs each offers.
legion-bridge remove <machine name>
```

Machine types: `computer`, `test-rig`, `simulation-server`. Everything is remembered in `~/.legion-bridge` (or the folder named by `LEGION_HOME`). The credential file is saved readable by your user account only, where the system supports it.

## The owner sets the limits; the machine enforces them

A connector is a JSON file on this computer. It lists the jobs a machine can do, the values each job takes, and the **hard limits** on those values. Legion sends a job name plus values, never commands. This program checks every value against the connector before anything runs. A request beyond the limits is refused in Jira with the limit quoted, for example:

> Refused: Duration 600 s is over pc-01's limit (1–60 s), set by its owner. Nothing ran. Only the owner can raise it.

Only someone with access to this computer can change those limits. Nothing sent from Legion or Jira can raise them. A Jira admin can narrow them further for their site when approving the machine, never widen them.

## Write a connector for your own machine

Any command-line tool can be a machine. A minimal connector:

```json
{
  "id": "press-tester",
  "label": "Press tester",
  "kind": "command",
  "machineType": "test-rig",
  "jobs": [
    {
      "id": "press",
      "label": "Press test",
      "values": { "presses": { "type": "integer", "label": "Presses", "unit": "presses", "min": 1, "max": 200, "default": 50 } },
      "run": { "command": ["python3", "${CONNECTOR_DIR}/press.py"] }
    }
  ],
  "selfCheck": { "command": ["python3", "${CONNECTOR_DIR}/press.py", "--self-check"] }
}
```

Add it with `legion-bridge add ./press-tester/connector.json`.

The command runs once per job in a fresh folder. It gets the work item and the checked values in its environment: `LEGION_ISSUE_KEY`, `LEGION_SUMMARY`, `LEGION_JOB`, `LEGION_VALUE_<NAME>`, `LEGION_VALUES_FILE` (all values as JSON), `LEGION_WORK_DIR`, `LEGION_UNIT`. `${NODE}` in a command is the Node.js running this program.

It talks back with lines on standard output:

| Line | Meaning |
|---|---|
| `@legion progress <text>` | Shown live in Jira |
| `@legion ask <question>` | Asks the person who assigned it; the reply arrives as one line on standard input |
| `@legion help <step>` | Puts one step on a person's Jira board; `done` arrives on standard input when they mark it Done |
| `@legion helped <what it saw>` | The machine saw the step done itself (a button pressed, a cable unplugged): Legion moves the task to Done for the person, then `done` arrives as usual. A person's Done still works, so check afterwards as you would anyway |
| `@legion attach <file>` | Attaches a result file to the work item |
| `@legion done <summary>` | Finished |
| `@legion failed <reason>` | The job couldn't be done; the machine is fine |
| `@legion fault <reason>` | The machine is broken: Legion takes it out of service and raises a repair ticket. It returns to service once the repair ticket is resolved and its self-check passes. |

## License

MIT
