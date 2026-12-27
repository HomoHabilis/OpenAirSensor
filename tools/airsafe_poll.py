#!/usr/bin/env python3
"""Read an AirSafe air sensor over Bluetooth LE, with no cloud.

Setup (macOS, Linux or Windows):
    python3 -m venv .venv && . .venv/bin/activate
    pip install bleak

Usage:
    python tools/airsafe_poll.py scan                 # list nearby AirSafe sensors
    python tools/airsafe_poll.py info                 # connect, print config and lamp status
    python tools/airsafe_poll.py measure              # one spot reading (about 60 s)
    python tools/airsafe_poll.py poll --every 10 --csv readings.csv   # a reading every 10 minutes

On macOS the first run asks for Bluetooth permission for your terminal app.
macOS hides BLE MAC addresses, so the script finds the sensor by name (ARYA_...).
Use --name ARYA_XXXXXXXXXXXX to pick one sensor when several are in range.
The sensor hangs on a second measurement unless it restarts first. With --restart, poll
restarts it over Bluetooth after each reading (it beeps), so no power cycle is needed.
Add -v to print every frame sent and received.
"""
from __future__ import annotations

import argparse
import asyncio
import csv
import json
import os
import sys
from datetime import datetime, timezone

SERVICE_UUID = "65333333-a115-11e2-9e9a-0800200ca100"
CHAR_CMD = "65333333-a115-11e2-9e9a-0800200ca101"
CHAR_NOTIFY = "65333333-a115-11e2-9e9a-0800200ca102"
CHAR_INDICATE = "65333333-a115-11e2-9e9a-0800200ca103"
NAME_PREFIX = "ARYA_"
XOR_KEY = "eLbOXcs2FKgb4caQ"
CHUNK = 20
WARMUP_S = 60
REPLY_TIMEOUT_S = 10
MAX_READS = 4
# The sensor restarts to apply any valid set_config. It ignores "volume", so this changes no setting.
RESTART_CONFIG = {"volume": 0}
RESTART_WAIT_S = 30
EXPECTED_KEYS = ["co2", "temp2", "hygro", "atm", "temp", "hygro2", "ch4", "co", "co2eq", "voc", "pm1", "pm2_5", "pm10", "light", "battery"]  # wifi RSSI not retried for
SLOW_REPLY_S = {"get_live": 25, "get_wifi": 30}  # long replies take a while
REJECTIONS = (
    'STX||00040|{"status":false,"code":"Invalid Packet"}|XTS',
    'STX||00041|{"status":false,"code":"Invalid Command"}|XTS',
)
SENSORS = {  # key: (label, unit)
    "pm1": ("PM1", "µg/m³"), "pm2_5": ("PM2.5", "µg/m³"), "pm10": ("PM10", "µg/m³"),
    "hygro": ("Humidity", "%"), "temp": ("Temperature", "°C"), "atm": ("Pressure", "hPa"),
    "co2": ("CO2", "ppm"), "voc": ("VOC", "ppb"), "co": ("CO", "ppm"), "ch4": ("Methane", "ppm"),
    "co2eq": ("eCO2 (VOC)", "ppm"), "temp2": ("Internal temp", "°C"), "hygro2": ("Internal RH", "%"),
    "battery": ("Battery", "V"), "wifi": ("Wi-Fi", ""), "light": ("Light", ""),
}


# ---------- protocol (mirrors web/js/protocol.js) ----------
def xor(s: str) -> str:
    return "".join(chr(ord(c) ^ ord(XOR_KEY[i % len(XOR_KEY)])) for i, c in enumerate(s))


def build_frame(command: str, body=None, encrypted=True) -> str:
    js = "" if body is None else (body if isinstance(body, str) else json.dumps(body, separators=(",", ":")))
    payload = f"{command}|{len(js)}|{js}"
    return f"STX|{xor(payload) if encrypted else payload}|XTS"


def parse_frame(raw: str, encrypted: bool) -> dict:
    text = raw
    if encrypted and raw not in REJECTIONS:
        text = "STX|" + xor(raw[4:-4]) + "|XTS"
    parts = text.split("|")
    body = parts[3] if len(parts) > 3 else ""
    try:
        js = json.loads(body) if body else None
    except ValueError:
        js = None
    return {"command": parts[1] if len(parts) > 1 else "", "json": js, "text": text}


def parse_live(js) -> dict[str, float]:
    out = {}
    for m in (js or {}).get("measures", []) or []:
        try:
            out[str(m["sensor"])] = float(m["value"])
        except (KeyError, TypeError, ValueError):
            pass
    return out


def salvage_live(raw: str, encrypted: bool):
    """Recover readings from a get_live reply that lost bytes in transit (see web/js/protocol.js)."""
    import re

    mid = raw[4:-4]
    pat = re.compile(r'"sensor":"([a-z0-9_]{1,16})","value":"?(-?\d+(?:\.\d+)?)"?\}')
    values: dict[str, float] = {}
    ts = None
    for shift in range(len(XOR_KEY)) if encrypted else [0]:
        text = "".join(chr(ord(c) ^ ord(XOR_KEY[(i + shift) % len(XOR_KEY)])) for i, c in enumerate(mid)) if encrypted else mid
        for k, v in pat.findall(text):
            values.setdefault(k, float(v))
        if ts is None:
            m = re.search(r'"timestamp":"([0-9T:Z-]{10,25})"', text)
            ts = m.group(1) if m else None
    return ts, values


# ---------- BLE client ----------
class AirSafe:
    def __init__(self, verbose=False):
        self.verbose = verbose
        self.client = None
        self.buf = ""
        self.reply: asyncio.Future | None = None
        self.encrypted = True
        self.live_replies = 0

    def _log(self, arrow, text):
        if self.verbose:
            print(f"{datetime.now():%H:%M:%S} {arrow} {text}", file=sys.stderr)

    def _on_data(self, char, data: bytearray):
        self._log("⋯", f"{str(getattr(char, 'uuid', char))[-3:]} [{len(data)}] {data.hex(' ')}")
        self.buf += data.decode("latin-1")
        start = self.buf.find("STX")
        if start > 0:
            self.buf = self.buf[start:]
        if self.buf.startswith("STX") and self.buf.rstrip("\0\r\n ").endswith("XTS"):
            frame, self.buf = self.buf.rstrip("\0\r\n "), ""
            if self.reply and not self.reply.done():
                self.reply.set_result(frame)

    async def connect(self, name: str | None, timeout=20.0):
        from bleak import BleakClient, BleakScanner

        print("Looking for the sensor…", file=sys.stderr)
        dev = await BleakScanner.find_device_by_filter(
            lambda d, ad: (d.name or ad.local_name or "").startswith(name or NAME_PREFIX)
            or SERVICE_UUID in [u.lower() for u in ad.service_uuids],
            timeout=timeout,
        )
        if not dev:
            raise SystemExit("No AirSafe sensor found. Is it powered and within range? Close the vendor app on your phone.")
        print(f"Connecting to {dev.name} ({dev.address})", file=sys.stderr)
        self.client = BleakClient(dev)
        await self.client.connect()
        # 103 indications, then 102 notifications (vendor app order), then 101 indications.
        # Tested on a real sensor: replies only arrive once 101 is subscribed too.
        for uuid in (CHAR_INDICATE, CHAR_NOTIFY, CHAR_CMD):
            try:
                await self.client.start_notify(uuid, self._on_data)
            except Exception as e:  # noqa: BLE001
                self._log("·", f"could not subscribe to {uuid[-3:]}: {e}")
        return dev

    async def close(self):
        if self.client and self.client.is_connected:
            await self.client.disconnect()

    async def _attempt(self, command, body, encrypted) -> str:
        self.buf = ""
        self.reply = asyncio.get_running_loop().create_future()
        frame = build_frame(command, body, encrypted)
        self._log("→", build_frame(command, body, False) + ("  [xor]" if encrypted else ""))
        data = frame.encode("latin-1")
        for i in range(0, len(data), CHUNK):
            await self.client.write_gatt_char(CHAR_CMD, data[i : i + CHUNK], response=True)
        try:
            return await asyncio.wait_for(self.reply, SLOW_REPLY_S.get(command, REPLY_TIMEOUT_S))
        except asyncio.TimeoutError:
            if self.buf.startswith("STX"):
                # The sensor sometimes loses the end of a long reply; use what arrived.
                self._log("·", f"reply stopped after {len(self.buf)} bytes without its end marker")
                partial, self.buf = self.buf, ""
                return partial + "|XTS"
            raise RuntimeError(f"no reply to {command}") from None

    async def send(self, command, body=None) -> dict:
        raw = await self._attempt(command, body, self.encrypted)
        if raw in REJECTIONS and self.encrypted:
            self._log("←", raw)
            self._log("·", "sensor wants plain text; switching")
            self.encrypted = False
            raw = await self._attempt(command, body, False)
        if raw in REJECTIONS:
            raise RuntimeError(f"sensor rejected {command}: {raw}")
        r = parse_frame(raw, self.encrypted)
        r["raw"] = raw
        self._log("←", r["text"] + ("  [xor]" if self.encrypted else ""))
        return r

    async def restart(self):
        """Make the sensor restart by itself: it drops the connection a few seconds after "Cfg Ok"."""
        r = await self.send("set_config", RESTART_CONFIG)
        code = (r["json"] or {}).get("code")
        if code != "Cfg Ok":
            raise RuntimeError(f"restart refused: {code or 'unreadable reply'}")
        for _ in range(RESTART_WAIT_S):
            if not self.client.is_connected:
                return
            await asyncio.sleep(1)
        raise RuntimeError(f"sensor still connected {RESTART_WAIT_S} s after the restart command")

    async def measure(self, max_reads: int = MAX_READS) -> tuple[str | None, dict[str, float]]:
        r = await self.send("set_live", {"live": True})
        if (r["json"] or {}).get("code") not in (None, "Ok"):
            print(f"set_live replied {r['json']}", file=sys.stderr)
        try:
            for left in range(WARMUP_S, 0, -5):
                print(f"\rWarming up sensors… {left:2d} s ", end="", file=sys.stderr, flush=True)
                await asyncio.sleep(5)
            print("\rReading…                 ", file=sys.stderr)
            # Long replies can lose bytes inside the sensor; each get_live loses different bytes,
            # so ask again while readings are missing and merge what arrives intact.
            values: dict[str, float] = {}
            ts = None
            for attempt in range(1, max_reads + 1):
                try:
                    r = await self.send("get_live")
                except Exception as e:  # noqa: BLE001
                    if attempt == 1:
                        raise
                    print(f"Retry {attempt} failed ({e}); keeping earlier readings", file=sys.stderr)
                    break
                self.live_replies += 1
                print(f"{datetime.now():%H:%M:%S} get_live replies since start: {self.live_replies}", file=sys.stderr)
                whole = parse_live(r["json"])
                if whole:
                    got_ts, got = (r["json"] or {}).get("timestamp"), whole
                else:
                    got_ts, got = salvage_live(r["raw"], self.encrypted)
                for k, v in got.items():
                    values.setdefault(k, v)
                ts = ts or got_ts
                missing = [k for k in EXPECTED_KEYS if k not in values]
                if whole:
                    break
                print(f"Reply {attempt} damaged in transit; missing: {', '.join(missing) or 'nothing'}", file=sys.stderr)
                if not missing:
                    break
        finally:
            try:
                await self.send("set_live", {"live": False})
            except Exception as e:  # noqa: BLE001
                print(f"set_live false failed: {e}", file=sys.stderr)
        if not values:
            raise RuntimeError("no readings in reply")
        return ts, values


def uptime_s(device_ts: str | None) -> int | None:
    """The sensor's clock restarts at 2000-01-01 on every power cycle, so its time is its uptime."""
    if not device_ts or not device_ts.startswith("2000-01-01T"):
        return None
    h, m, sec = (int(x) for x in device_ts[11:19].split(":"))
    return h * 3600 + m * 60 + sec


def record_attempt(path, boot, started, ok, err, device_ts, replies, restart=None):
    up = uptime_s(device_ts)
    if up is not None and boot["last_uptime"] is not None and up < boot["last_uptime"]:
        boot["replies"] = boot["sessions"] = 0
        print("Sensor rebooted (its clock went back); counters reset", file=sys.stderr)
    if up is not None:
        boot["last_uptime"] = up
    boot["sessions"] += 1
    boot["replies"] += replies
    row = {
        "time": started.strftime("%Y-%m-%d %H:%M:%S"), "ok": ok, "error": err, "device_time": device_ts,
        "uptime_min": round(up / 60, 1) if up is not None else None,
        "session_since_boot": boot["sessions"], "replies_this_session": replies, "replies_since_boot": boot["replies"],
        "restart": restart,
    }
    with open(path, "a") as f:
        f.write(json.dumps(row) + "\n")
    print(f"{row['time']} {'OK' if ok else 'FAILED'}: session {boot['sessions']} since boot, "
          f"{boot['replies']} get_live replies since boot", file=sys.stderr)


def print_values(values: dict[str, float]):
    for key in list(SENSORS) + [k for k in values if k not in SENSORS]:
        if key in values:
            label, unit = SENSORS.get(key, (key, ""))
            print(f"  {label:<12} {values[key]:>8g} {unit}")


def append_csv(path, device_ts, values):
    keys = list(SENSORS)
    new = not os.path.exists(path)
    with open(path, "a", newline="") as f:
        w = csv.writer(f)
        if new:
            w.writerow(["time", "device_time", *keys])
        w.writerow([datetime.now(timezone.utc).isoformat(timespec="seconds"), device_ts or "", *[values.get(k, "") for k in keys]])


async def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("action", choices=["scan", "info", "measure", "poll"])
    ap.add_argument("--name", help="advertised name, e.g. ARYA_XXXXXXXXXXXX")
    ap.add_argument("--every", type=float, default=10, help="minutes between readings for poll (default 10)")
    ap.add_argument("--csv", help="append readings to this CSV file")
    ap.add_argument("--reads", type=int, default=MAX_READS, help=f"get_live reads per measurement, 1 = no retries (default {MAX_READS})")
    ap.add_argument("--log", help="poll: append every attempt (ok or failed) as a JSON line, for reliability tests")
    ap.add_argument("--restart", action="store_true", help="poll: restart the sensor over Bluetooth after each attempt")
    ap.add_argument("--json", action="store_true", help="print readings as JSON lines")
    ap.add_argument("-v", "--verbose", action="store_true", help="print every frame")
    a = ap.parse_args()

    if a.action == "scan":
        from bleak import BleakScanner

        found = await BleakScanner.discover(timeout=10, return_adv=True)
        hits = [(d, ad) for d, ad in found.values() if (d.name or ad.local_name or "").startswith(NAME_PREFIX)]
        for d, ad in hits:
            print(f"{d.name or ad.local_name}  address={d.address}  rssi={ad.rssi}")
        if not hits:
            print("No AirSafe sensor seen in 10 s.")
        return

    s = AirSafe(verbose=a.verbose)
    await s.connect(a.name)
    try:
        if a.action == "info":
            for cmd in ("get_config", "status_lamp"):
                r = await s.send(cmd)
                print(f"{cmd}: {json.dumps(r['json'], indent=2)}")
            print(f"Encryption: {'XOR' if s.encrypted else 'plain text'}")
            return
        boot = {"last_uptime": None, "replies": 0, "sessions": 0}
        while True:
            replies_before = s.live_replies
            started = datetime.now()
            ok, err, ts = False, None, None
            try:
                if not s.client or not s.client.is_connected:
                    await s.connect(a.name)
                ts, values = await s.measure(a.reads)
                ok = True
                now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
                if a.json:
                    print(json.dumps({"time": now, "device_time": ts, **values}), flush=True)
                else:
                    print(f"{now} (device time {ts})")
                    print_values(values)
                if a.csv:
                    append_csv(a.csv, ts, values)
            except (Exception, SystemExit) as e:  # connect() exits when no sensor is found; keep polling
                if a.action == "measure":
                    raise
                err = str(e) or type(e).__name__
                print(f"{datetime.now():%H:%M:%S} Reading failed: {err} (replies so far: {s.live_replies})", file=sys.stderr)
            if a.action == "measure":
                return
            restart = None
            if a.restart:
                # Also after a failure, to learn whether a restart can free a stuck sensor.
                try:
                    await s.restart()
                    restart = "ok"
                except Exception as e:  # noqa: BLE001
                    restart = str(e) or type(e).__name__
                print(f"{datetime.now():%H:%M:%S} Sensor restart: {restart}", file=sys.stderr)
            if a.log:
                record_attempt(a.log, boot, started, ok, err, ts, s.live_replies - replies_before, restart)
            if a.restart or (a.log and not ok):
                # Drop the link so the next try starts clean.
                try:
                    await s.close()
                except Exception:  # noqa: BLE001
                    pass
            elapsed = (datetime.now() - started).total_seconds()
            await asyncio.sleep(max(0.0, a.every * 60 - elapsed))
    finally:
        await s.close()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
