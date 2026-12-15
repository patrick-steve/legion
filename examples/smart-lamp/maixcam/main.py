# The Test Rig's eyes: a Sipeed MaixCAM watching the Smart Lamp's LED.
# Runs on the MaixCAM (MaixPy). Copy it over and start it:
#   scp main.py root@<maixcam>:/root/lamp_eye.py && ssh root@<maixcam> python3 /root/lamp_eye.py
#
# HTTP on port 8080:
#   GET /state                -> {"on": bool, "pixels": n, "frame": n, "at": seconds}
#   GET /snapshot.jpg         -> the latest frame, with the watched box drawn on it
#   GET /find-led             -> with the lamp ON, finds the brightest spot and watches it from now on
#   GET /config?l_min=..&min_pixels=..&exposure=..&gain=..&roi=x,y,w,h   -> changes settings (saved)
# Live view for setup and filming: http://<maixcam>:8000 (MaixPy JpegStreamer).
#
# MaixPy APIs used: camera.Camera, Image.find_blobs/draw_rect/to_format/to_bytes,
# http.JpegStreamer. Check them on day 1 against the board's MaixPy version.

import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from maix import app, camera, http, image

CONFIG_FILE = "/root/lamp_eye.json"
DEFAULTS = {
    "roi": [140, 100, 40, 40],  # x, y, w, h of the box around the lamp's LED
    "l_min": 85,                 # LAB lightness a pixel needs to count as lit
    "min_pixels": 20,            # lit pixels in the box for "on"
    "exposure": 2000,            # microseconds: short, so only the LED is bright
    "gain": 1,
}


def load_config():
    config = dict(DEFAULTS)
    if os.path.exists(CONFIG_FILE):
        with open(CONFIG_FILE) as f:
            config.update(json.load(f))
    return config


def save_config(config):
    with open(CONFIG_FILE, "w") as f:
        json.dump(config, f)


config = load_config()
lock = threading.Lock()
latest = {"on": False, "pixels": 0, "frame": 0, "at": 0.0}
latest_jpeg = b""
find_led_request = threading.Event()

cam = camera.Camera(320, 240)


def apply_exposure():
    cam.exposure(int(config["exposure"]))
    cam.gain(int(config["gain"]))


apply_exposure()
cam.skip_frames(30)
streamer = http.JpegStreamer()
streamer.start()


def lit_pixels(img, roi):
    blobs = img.find_blobs([[config["l_min"], 100, -128, 127, -128, 127]], roi=roi, pixels_threshold=1, area_threshold=1, merge=True)
    return sum(b.pixels() for b in blobs), blobs


def find_led(img):
    # The brightest blob in the whole frame becomes the watched box.
    blobs = img.find_blobs([[config["l_min"], 100, -128, 127, -128, 127]], pixels_threshold=4, area_threshold=4, merge=True)
    if not blobs:
        return None
    best = max(blobs, key=lambda b: b.pixels())
    pad = 10
    x, y, w, h = best.x() - pad, best.y() - pad, best.w() + 2 * pad, best.h() + 2 * pad
    x, y = max(0, x), max(0, y)
    return [x, y, min(w, 320 - x), min(h, 240 - y)]


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, code, body, kind="application/json"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/state":
            with lock:
                self.reply(200, dict(latest))
        elif url.path == "/snapshot.jpg":
            with lock:
                data = latest_jpeg
            self.reply(200 if data else 503, data or b"no frame yet", "image/jpeg" if data else "text/plain")
        elif url.path == "/find-led":
            find_led_request.clear()
            find_led_request.set()
            deadline = time.time() + 3
            while find_led_request.is_set() and time.time() < deadline:
                time.sleep(0.05)
            if find_led_request.is_set():
                find_led_request.clear()
                self.reply(404, {"error": "no bright spot found: is the lamp on and in view?"})
            else:
                self.reply(200, {"roi": config["roi"]})
        elif url.path == "/config":
            query = parse_qs(url.query)
            for key in ("l_min", "min_pixels", "exposure", "gain"):
                if key in query:
                    config[key] = int(query[key][0])
            if "roi" in query:
                config["roi"] = [int(v) for v in query["roi"][0].split(",")][:4]
            save_config(config)
            apply_exposure()
            self.reply(200, config)
        else:
            self.reply(404, {"error": "unknown path"})


server = ThreadingHTTPServer(("0.0.0.0", 8080), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()

frame = 0
misses = 0
while not app.need_exit():
    # A missed frame is retried, not fatal: the rig asks /state every toggle.
    try:
        img = cam.read()
    except RuntimeError as error:
        misses += 1
        print("camera read failed (%d in a row): %s" % (misses, error))
        if misses >= 20:
            raise
        time.sleep(0.1)
        continue
    misses = 0
    frame += 1
    if find_led_request.is_set():
        roi = find_led(img)
        if roi:
            config["roi"] = roi
            save_config(config)
            find_led_request.clear()
    roi = config["roi"]
    pixels, blobs = lit_pixels(img, roi)
    on = pixels >= config["min_pixels"]
    img.draw_rect(roi[0], roi[1], roi[2], roi[3], image.COLOR_GREEN if on else image.COLOR_RED, 2)
    img.draw_string(4, 4, "LED ON" if on else "LED OFF", image.COLOR_GREEN if on else image.COLOR_RED)
    # One JPEG encode per frame, shared by the live view and the snapshot: two
    # encodes at once made the camera's encoder fail ("convert format failed").
    # A failed encode skips this frame's picture; the LED reading still counts.
    try:
        jpeg_image = img.to_format(image.Format.FMT_JPEG)
        streamer.write(jpeg_image)
        jpeg = jpeg_image.to_bytes() if frame % 6 == 0 else None
    except RuntimeError as error:
        print("JPEG encode failed: %s" % error)
        jpeg = None
    with lock:
        latest.update(on=on, pixels=pixels, frame=frame, at=time.time())
        if jpeg is not None:
            latest_jpeg = jpeg
