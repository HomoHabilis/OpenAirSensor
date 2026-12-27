# OpenAirSensor

Read a Generali Jeniot **AirSafe** air sensor (Nuvap NVJE02, advertised as `ARYA_…`) locally over Bluetooth LE, now that its cloud service no longer works.

- **PWA** (`web/`): a web app that connects to the sensor with Web Bluetooth, takes spot readings, keeps a history on your device and exports CSV. Installable, works offline.
- **Python script** (`tools/airsafe_poll.py`): the same protocol from a computer, for testing and for periodic polling to CSV or JSON.
- **Protocol notes** (`docs/PROTOCOL.md`): what we know about the sensor's BLE protocol.

Readings: PM1, PM2.5, PM10, humidity, temperature, pressure, CO₂, VOC, CO and methane.

> This is not a certified CO or gas alarm. With the vendor cloud gone, the AirSafe's alarms no longer notify anyone; keep a standalone CO detector near gas appliances.

## Use the PWA

Open the published page (GitHub Pages: `https://homohabilis.github.io/OpenAirSensor/`) in a browser with Web Bluetooth:

| Platform | Works in |
| --- | --- |
| Android | Chrome, Edge, Samsung Internet |
| macOS, Windows, ChromeOS, Linux | Chrome, Edge (Linux may need `chrome://flags/#enable-experimental-web-platform-features`) |
| iPhone / iPad | Not in Safari or Chrome; only Web Bluetooth browsers such as Bluefy |

1. Close the vendor app on your phone, since the sensor accepts one connection at a time.
2. Press **Connect** and pick `ARYA_…`.
3. Press **Measure now**. The sensor needs about 60 seconds of warm-up before it reports.
4. To install, use the browser's *Install app* / *Add to Home screen*.

"Repeat every" takes a reading on a timer while the page stays open (it keeps the screen awake). The **Device and debug** panel logs every frame, decrypted; copy it when something misbehaves.

### macOS notes

Chrome asks for Bluetooth permission the first time (System Settings → Privacy & Security → Bluetooth).

## Use the Python script

```sh
python3 -m venv .venv && . .venv/bin/activate
pip install bleak
python tools/airsafe_poll.py scan
python tools/airsafe_poll.py info -v
python tools/airsafe_poll.py measure -v
python tools/airsafe_poll.py poll --every 10 --restart --csv readings.csv
```

On macOS, the terminal app needs Bluetooth permission. Run `info -v` first: it shows whether the sensor wants XOR or plain-text frames and prints the raw replies.

## Wi-Fi with a local server (experimental)

Instead of the defunct Nuvap cloud, the sensor can be told to upload to a computer on your network:

1. On that computer: `python3 tools/local_server.py` (prints the address to use, logs every request to `airsafe-requests.jsonl`).
2. In the PWA: **Wi-Fi and local server** → *Read current config and networks*, pick your 2.4 GHz network, enter the password and the printed address, *Send to sensor*.
3. Watch the server output. If nothing arrives over plain HTTP, try `--tls --port 8443` with an `https://` address.

To undo, hold the reset button under the base for 5 seconds (blue light, three beeps).

## Develop

No build step. Serve `web/` over `localhost` (Web Bluetooth allows `http://localhost`):

```sh
npm run serve        # http://localhost:8080
npm test             # protocol tests (Node 20+)
python3 -m unittest discover -s test
```

Pushes to `main` that touch `web/` are deployed to GitHub Pages by `.github/workflows/pages.yml`. Bump `VERSION` in `web/sw.js` when shipping changes so installed copies refresh their cache.

## Roadmap

- Confirm the protocol on a real sensor (XOR or plain, full `get_live` key list).
- Always-on bridge: Home Assistant on a Raspberry Pi reading the sensor over BLE, exposed to Google Home through a Matter bridge.
