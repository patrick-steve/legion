"""The Smart Lamp Test Rig: a Legion connector's command.

Toggles the lamp over Bluetooth (bleak) and checks each toggle with the rig's
camera (a MaixCAM running maixcam/main.py). Optionally builds and flashes the
lamp's firmware first (arduino-cli), which also brings a frozen lamp back.

It talks to Legion with lines on standard output (see bridge/README.md):
  @legion progress | help | attach | done | failed | fault
Settings that belong to this rig (camera address, paths) are in rig.config.json
next to this file. Run `python rig.py --self-check` to check the rig itself.
"""

import asyncio
import csv
import hashlib
import json
import os
import queue
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
LAMP_TOGGLE_UUID = "6e1a0002-5d1c-4b8e-9a4f-1a2b3c4d5e6f"
LAMP_STATE_UUID = "6e1a0003-5d1c-4b8e-9a4f-1a2b3c4d5e6f"
LAMP_VERSION_UUID = "6e1a0005-5d1c-4b8e-9a4f-1a2b3c4d5e6f"
NANO_VID = "0x2341"
NANO_PIDS = {"0x805a", "0x005a", "0x815a", "0x015a"}  # app and bootloader, Rev1 and Rev2
PLACE_LAMP = "Put the Smart Lamp in the rig's slot, under the camera, and plug its USB cable into the rig's computer."
PRESS_PAIR = "Press the Smart Lamp's pairing button once. It's the small button at the end of the lamp's board, next to the green connector. The rig sees the press and marks this task Done itself."


def say(kind, text):
    print(f"@legion {kind} {text}", flush=True)


def load_config():
    config = {
        "camera": "http://10.131.167.1:8080",
        "lamp_name": "Smart Lamp",
        "arduino_cli": shutil.which("arduino-cli") or r"C:\Program Files\Arduino CLI\arduino-cli.exe",
        "fqbn": "arduino:mbed_nano:nano33ble",
        "firmware": str(HERE.parent / "firmware" / "SmartLamp"),
        "build_path": str(Path.home() / ".legion-bridge" / "smart-lamp-build"),
    }
    path = HERE / "rig.config.json"
    if path.exists():
        config.update(json.loads(path.read_text()))
    return config


CONFIG = load_config()


# --- the camera ----------------------------------------------------------------
def camera(path, timeout=3.0):
    with urllib.request.urlopen(CONFIG["camera"].rstrip("/") + path, timeout=timeout) as response:
        return response.read()


def camera_state():
    return json.loads(camera("/state"))


def led_after(expected, since_frame, wait_s):
    """The LED as the camera sees it once it matches `expected`, or when time runs out."""
    deadline = time.monotonic() + wait_s
    state = camera_state()
    while time.monotonic() < deadline:
        state = camera_state()
        if state["frame"] > since_frame and state["on"] == expected:
            return state
        time.sleep(0.03)
    return state


# --- flashing ------------------------------------------------------------------
def lamp_port():
    out = subprocess.run([CONFIG["arduino_cli"], "board", "list", "--format", "json"], capture_output=True, text=True, timeout=30)
    try:
        ports = json.loads(out.stdout or "{}")
    except json.JSONDecodeError:
        return None
    for entry in ports.get("detected_ports", []):
        props = entry.get("port", {}).get("properties", {})
        if props.get("vid", "").lower() == NANO_VID and props.get("pid", "").lower() in NANO_PIDS:
            return entry["port"]["address"]
    return None


ASKED = {"place_lamp": False}


STDIN = None


def stdin_lines():
    """The Bridge's lines on stdin ("done" when a help request is Done), read by a thread so the rig can watch meanwhile."""
    global STDIN
    if STDIN is None:
        STDIN = queue.Queue()

        def feed():
            for line in sys.stdin:
                STDIN.put(line.strip())
            STDIN.put(None)  # the Bridge stopped waiting
        threading.Thread(target=feed, daemon=True).start()
    return STDIN


def wait_for_person(step):
    if step == PLACE_LAMP:
        ASKED["place_lamp"] = True
    say("help", step)
    while True:
        line = stdin_lines().get()
        if line is None:
            raise SystemExit(0)  # the Bridge stopped waiting
        if line == "done":
            return


async def wait_for_press(client, step):
    """
    Asks for the pairing button and watches the lamp meanwhile. When the lamp
    reports the press, the rig says so ("helped"), Legion closes the task for
    the person, and "done" comes on stdin as for a person's Done.
    """
    say("help", step)
    watching = True
    while True:
        try:
            line = stdin_lines().get_nowait()
        except queue.Empty:
            line = ""
        if line is None:
            raise SystemExit(0)
        if line == "done":
            return
        if watching:
            try:
                read = asyncio.ensure_future(client.read_gatt_char(LAMP_STATE_UUID))
                finished, _ = await asyncio.wait({read}, timeout=3.0)
                state = read.result() if finished and read.exception() is None else b""
                if len(state) >= 4 and state[3]:
                    say("helped", "the Smart Lamp reported its pairing button was pressed")
                    watching = False
            except Exception:  # noqa: BLE001 (link dropped: the person's Done still works)
                watching = False
        await asyncio.sleep(0.5)


def firmware_hash():
    digest = hashlib.sha256()
    for path in sorted(Path(CONFIG["firmware"]).rglob("*")):
        if path.is_file():
            digest.update(path.name.encode())
            digest.update(path.read_bytes())
    return digest.hexdigest()


def flash(work):
    # The same source builds the same firmware: skip the build when nothing changed.
    stamp = Path(CONFIG["build_path"]) / "legion-source.sha256"
    source = firmware_hash()
    built = any(Path(CONFIG["build_path"]).glob("*.bin"))
    if built and stamp.exists() and stamp.read_text().strip() == source:
        say("progress", "The lamp's firmware is unchanged since its last build")
    else:
        build_firmware(work)
        stamp.write_text(source)
    upload_firmware(work)


def build_firmware(work):
    say("progress", "Building the lamp's firmware")
    started = time.monotonic()
    build = subprocess.run(
        [CONFIG["arduino_cli"], "compile", "--fqbn", CONFIG["fqbn"], "--build-path", CONFIG["build_path"], CONFIG["firmware"]],
        capture_output=True, text=True, timeout=900,
    )
    log = work / "build-log.txt"
    log.write_text(build.stdout + build.stderr)
    if build.returncode != 0:
        say("attach", str(log))
        first_error = next((line for line in (build.stdout + build.stderr).splitlines() if "error" in line.lower()), "see build-log.txt")
        say("failed", f"The lamp's firmware doesn't build: {first_error.strip()[:200]}")
        raise SystemExit(0)
    say("progress", f"Built in {time.monotonic() - started:.0f} s")


def upload_firmware(work):
    port = lamp_port()
    if not port:
        wait_for_person(PLACE_LAMP)
        port = lamp_port()
        if not port:
            say("failed", "The rig still can't find the Smart Lamp on USB after the help request. Nothing was flashed.")
            raise SystemExit(0)
    for _ in (1, 2):
        say("progress", f"Flashing the lamp on {port}")
        upload = subprocess.run(
            [CONFIG["arduino_cli"], "upload", "--fqbn", CONFIG["fqbn"], "--input-dir", CONFIG["build_path"], "--port", port],
            capture_output=True, text=True, timeout=180,
        )
        if upload.returncode == 0:
            return
        port = lamp_port() or port
    (work / "upload-log.txt").write_text(upload.stdout + upload.stderr)
    say("attach", str(work / "upload-log.txt"))
    say("fault", "The rig couldn't flash the Smart Lamp over USB twice in a row (the lamp may need a reset by hand). Upload log attached.")
    raise SystemExit(0)


# --- the test ------------------------------------------------------------------
async def find_lamp(timeout):
    from bleak import BleakScanner

    return await BleakScanner.find_device_by_name(CONFIG["lamp_name"], timeout=timeout)


async def connect():
    from bleak import BleakClient

    say("progress", "Looking for the Smart Lamp over Bluetooth")
    device = await find_lamp(15)
    if not device and not ASKED["place_lamp"]:
        wait_for_person(PLACE_LAMP)
        device = await find_lamp(20)
    if not device:
        say("failed", "The Smart Lamp isn't advertising over Bluetooth, so nothing was toggled.")
        raise SystemExit(0)
    last = None
    for attempt in range(3):
        try:
            client = BleakClient(device, timeout=15)
            await client.connect()
            return client
        except Exception as error:  # noqa: BLE001 (any connect error: retry)
            last = error
            await asyncio.sleep(2 * (attempt + 1))
    say("failed", f"Found the Smart Lamp but couldn't connect over Bluetooth: {last}")
    raise SystemExit(0)


async def toggle_test(work, toggles, interval_s):
    client = await connect()
    rows = []
    try:
        version = (await client.read_gatt_char(LAMP_VERSION_UUID)).decode(errors="replace").strip("\x00")
        state = await client.read_gatt_char(LAMP_STATE_UUID)
        if len(state) >= 4 and not state[3]:
            client = await pair(client)
            state = await client.read_gatt_char(LAMP_STATE_UUID)
        lamp_on = bool(state[0])
        seen = camera_state()
        say("progress", f"Smart Lamp v{version} connected. Toggling it {toggles} times, every {interval_s * 1000:.0f} ms")
        if seen["on"] != lamp_on:
            say("fault", f"The rig's camera sees the LED {'on' if seen['on'] else 'off'} but the lamp says {'on' if lamp_on else 'off'}: the camera can't read the lamp (check its aim and focus).")
            raise SystemExit(0)

        for n in range(1, toggles + 1):
            expected = not lamp_on
            since = camera_state()["frame"]
            sent = time.time()
            # asyncio.wait, not wait_for: on Windows a write to a frozen lamp
            # can't be cancelled for ~30 s, so it is left behind, not awaited.
            write = asyncio.ensure_future(client.write_gatt_char(LAMP_TOGGLE_UUID, b"\x01", response=True))
            finished, _ = await asyncio.wait({write}, timeout=2.0)
            acked = bool(finished) and write.exception() is None
            seen = led_after(expected, since, max(1.0, interval_s))
            ok = acked and seen["on"] == expected
            rows.append({"toggle": n, "sent_at": f"{sent:.3f}", "bluetooth_ack": acked, "led_expected": "on" if expected else "off",
                         "led_seen": "on" if seen["on"] else "off", "lit_pixels": seen["pixels"], "ok": ok})
            if not ok:
                time.sleep(2)  # a slow lamp gets a second look before it's called frozen
                still = camera_state()
                if still["on"] != expected:
                    if (n - 1) % 5:
                        say("progress", f"Toggle {n - 1} of {toggles}: all OK")
                    return finish(work, rows, n, toggles, version, frozen=True, acked=acked)
            lamp_on = expected
            if n % 5 == 0 or n == toggles:
                say("progress", f"Toggle {n} of {toggles}: all OK")
            await asyncio.sleep(max(0.0, interval_s - (time.time() - sent)))
        return finish(work, rows, toggles, toggles, version, frozen=False, acked=True)
    finally:
        # A frozen lamp can hold the disconnect for ~30 s too: give it 3.
        try:
            await asyncio.wait({asyncio.ensure_future(client.disconnect())}, timeout=3.0)
        except Exception:  # noqa: BLE001
            pass


async def pair(client):
    """The lamp takes toggles only once its pairing button is pressed: ask a person, then check."""
    for attempt in range(3):
        await wait_for_press(client, PRESS_PAIR if attempt == 0 else
                             "The Smart Lamp says its pairing button still hasn't been pressed. " + PRESS_PAIR)
        if not client.is_connected:  # a long wait for a person can drop the link
            client = await connect()
        state = await client.read_gatt_char(LAMP_STATE_UUID)
        if state[3]:
            say("progress", "Checked: the Smart Lamp's pairing button was pressed.")
            return client
    say("failed", "The Smart Lamp's pairing button wasn't pressed after 3 requests, so nothing was toggled.")
    raise SystemExit(0)


def finish(work, rows, n, toggles, version, frozen, acked):
    log = work / "toggle-log.csv"
    with log.open("w", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
        writer.writeheader()
        writer.writerows(rows)
    snapshot = work / ("frozen-lamp.jpg" if frozen else "lamp.jpg")
    try:
        snapshot.write_bytes(camera("/snapshot.jpg"))
        say("attach", str(snapshot))
    except Exception:  # noqa: BLE001 (the log still proves it)
        pass
    say("attach", str(log))
    if frozen:
        silent = "and it stopped answering over Bluetooth" if not acked else "though it still answered over Bluetooth"
        say("failed", f"Smart Lamp v{version} froze on toggle {n} of {toggles}: its LED stayed {rows[-1]['led_seen']} {silent}. "
                      f"{n - 1} toggles passed. Camera snapshot and toggle log attached.")
    else:
        say("done", f"Smart Lamp v{version}: {toggles} of {toggles} toggles OK, each confirmed by the camera. Snapshot and toggle log attached.")
    # The result is reported and its proof attached: exit now. Windows can hold
    # a frozen lamp's Bluetooth link (and the whole event loop) for ~30 s.
    sys.stdout.flush()
    os._exit(0)


def self_check():
    try:
        seen = camera_state()
    except Exception as error:  # noqa: BLE001
        print(f"The rig's camera isn't answering at {CONFIG['camera']} ({type(error).__name__}).")
        return 1
    try:
        asyncio.run(find_lamp(3))  # proves the Bluetooth adapter works; the lamp may be away
    except Exception as error:  # noqa: BLE001
        print(f"The rig's Bluetooth isn't working: {error}")
        return 1
    print(f"Camera answering (frame {seen['frame']}), Bluetooth working.")
    return 0


def main():
    if "--self-check" in sys.argv:
        return self_check()
    values = json.loads(Path(os.environ["LEGION_VALUES_FILE"]).read_text())
    work = Path(os.environ.get("LEGION_WORK_DIR", "."))
    say("progress", "Checking the rig's camera")
    try:
        camera_state()
    except Exception:  # noqa: BLE001
        say("fault", f"The rig's camera isn't answering at {CONFIG['camera']}. Nothing was toggled.")
        return 0
    if values.get("flash", True):
        flash(work)
    # Not asyncio.run: on exit it waits for every task, including a write left
    # behind on a frozen lamp.
    loop = asyncio.new_event_loop()
    try:
        loop.run_until_complete(toggle_test(work, int(values.get("toggles", 50)), int(values.get("interval", 400)) / 1000))
    except SystemExit:
        pass
    sys.stdout.flush()
    os._exit(0)  # don't wait for a write left behind on a frozen lamp


if __name__ == "__main__":
    sys.exit(main())
