# Smart Lamp test rig (a real Test Rig for Legion)

A physical example of "any machine": a **Test Rig** that tests a Bluetooth lamp. Assign a Jira work item to **Test Rig**, and the rig:

1. builds the lamp's firmware from this folder and flashes it over USB (optional);
2. toggles the lamp over Bluetooth, as many times as the work item asks, within the owner's limits (1–100 toggles, 150–2,000 ms apart);
3. checks every toggle with its own camera, which watches the lamp's LED;
4. attaches a camera snapshot and the toggle log to the work item, and ends **Done** (every toggle confirmed) or **Failed** ("froze on toggle 12 of 50").

If the lamp isn't there, the rig puts "Put the Smart Lamp in the rig's slot…" on a person's board and carries on when that task is Done. If the rig's own camera stops answering, it reports a fault, and Legion raises a repair ticket.

**The lamp's bug is planted on purpose**, so the demo is repeatable: Smart Lamp v2.3's usage log waits for a phone sync that can never arrive, so the lamp hangs on its 12th toggle. See `recordToggle()` in `firmware/SmartLamp/SmartLamp.ino`. It hangs the lamp's logic without crashing the board, so USB stays up and the rig reflashes it with no one touching it. Restore the bug with `git checkout -- firmware/`.

## Parts

| Part | Role |
|---|---|
| Arduino Nano 33 BLE or Nano 33 BLE Sense (Rev1, Rev2 or Lite) on the Tiny Machine Learning Shield | The lamp under test: its RGB LED is the lamp, and the shield's push button is its pairing button. The lamp takes toggles only after the button is pressed once since it started, so the rig asks a person to press it, then checks over Bluetooth that it was. |
| Sipeed MaixCAM (any model, with a microSD card holding MaixPy) | The rig's eyes, on USB networking. It runs only the camera script: MaixCAM's own launcher also uses the camera and stalls it. |
| A Windows, macOS or Linux computer with Bluetooth | Runs `legion-bridge`, `rig.py` (Python 3.10+, `pip install bleak`) and `arduino-cli` with the `arduino:mbed_nano` core and the `ArduinoBLE` library. |

## Files

| File | What it is |
|---|---|
| `firmware/SmartLamp/` | The lamp's firmware. `gatt.h` (its Bluetooth layout) is frozen. |
| `maixcam/main.py` | The camera script: serves `/state` (LED on or off) and `/snapshot.jpg` on port 8080, and a live view on port 8000. |
| `maixcam/install.sh`, `maixcam/S99lampeye` | Install the camera script so it starts at boot, in place of MaixCAM's launcher. |
| `rig/rig.py` | The connector's command: build and flash, toggle, check, report with `@legion` lines. `--self-check` checks the camera and Bluetooth. |
| `rig/connector.json` | The Test Rig's jobs and the owner's limits. |
| `rig/rig.config.json` | This rig's settings (the camera's address); copy `rig.config.example.json`. Not committed. |

## Set it up

1. Flash the lamp once: `arduino-cli compile --upload --fqbn arduino:mbed_nano:nano33ble --port <port> firmware/SmartLamp`.
2. Install the camera script on the MaixCAM: `sh maixcam/install.sh root@<maixcam address>`. Open the live view, focus the lens, switch the lamp on, and open `/find-led` so the camera watches the LED.
3. Copy `rig/rig.config.example.json` to `rig/rig.config.json` and set the camera's address. Check the rig: `python rig/rig.py --self-check`.
4. Add the rig to the computer's Bridge and restart it: `npx legion-bridge add ./rig/connector.json`. A Jira admin approves **Lamp rig 1** on Legion's admin page.
