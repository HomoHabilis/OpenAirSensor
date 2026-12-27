# AirSafe BLE protocol

Notes on how the AirSafe air sensor (Generali Jeniot AirSafe, made by Nuvap, model NVJE02, firmware family "ARYA") talks to its Android app over Bluetooth LE. Everything here comes from reading the decompiled AirSafe 6.9.4 app (versionCode 32, package `it.jeniot.app.airsafe`) for interoperability with a device we own. Items marked *unconfirmed* have not been seen on a real device yet.

## Discovery

The sensor advertises as `ARYA_<BLE MAC without colons>` and offers one custom service.

| UUID | Role |
| --- | --- |
| `65333333-a115-11e2-9e9a-0800200ca100` | Service |
| `65333333-a115-11e2-9e9a-0800200ca101` | Commands are written here in 20-byte chunks, with response. The app has code to enable its indications. On a real sensor, replies only arrived once 101 was subscribed as well |
| `65333333-a115-11e2-9e9a-0800200ca102` | Notifications (CCCD `01 00`); replies arrive here |
| `65333333-a115-11e2-9e9a-0800200ca103` | Indications (CCCD `02 00`); the app turns this on first and won't write until 102 and 103 are both on |

The app connects with `connectGatt(..., TRANSPORT_LE)`, waits for bonding if Android starts it, and discovers services. No PIN appears in the code, and the app never asks Android to pair (`createBond` is not called). Pairing the sensor in Android's Bluetooth settings is not needed.

## Framing

```
request:  STX|<command>|<len>|<json>|XTS
reply:    STX|<command>|<len>|<json>|XTS
```

- `len` is the character count of `<json>`. Getters send `0` and an empty JSON, so `get_config` is `STX|get_config|0||XTS`.
- Writes are split into 20-byte chunks and written to `...101` one after another.
- Reply chunks from `...101` or `...102` are appended to a buffer until it starts with `STX` and ends with `XTS`.
- The reply is split on `|` and field 3 is parsed as JSON, so JSON bodies never contain `|`.

## "Encryption"

The part between `STX|` and `|XTS` may be XOR'd character by character with the repeating 16-byte key `eLbOXcs2FKgb4caQ` (class `z7.n`). Replies are decrypted the same way.

The app always tries the XOR form first. If the device answers with one of these plain-text frames, the app resends in plain text and stops decrypting replies for the rest of the session:

```
STX||00040|{"status":false,"code":"Invalid Packet"}|XTS
STX||00041|{"status":false,"code":"Invalid Command"}|XTS
```

Which form a given firmware expects is *unconfirmed*; both clients in this repo handle either.

## Commands

| Command | Body sent | Reply body |
| --- | --- | --- |
| `get_config` | none | `{"system_parameters":{"is_configured":"true"/"false", ...}}` |
| `get_wifi` | none | networks the device can see (shape *unconfirmed*) |
| `set_config` | Wi-Fi and cloud settings (below) | `{"code":"Cfg Ok"}` or `{"code":"WiFi Password Error"}` |
| `set_live` | `{"live":true}` / `{"live":false}` | `{"code":"Ok"}` |
| `get_live` | none | `{"timestamp":"...","measures":[{"sensor":"pm2_5","value":"7.5"}, ...]}` |
| `status_lamp` | none | `{"lamp_status":true,"lamp_rgbw":"R-G-B-W"}` |
| `set_lamp` | `{"lamp":"R-G-B-W"}`, each 0–255; `0-0-0-0` is off | not parsed by the app |

### Sensor keys in `get_live`

| Key | Meaning | Unit |
| --- | --- | --- |
| `pm1`, `pm2_5`, `pm10` | Particulate matter | µg/m³ |
| `temp` | Temperature | °C |
| `hygro` | Relative humidity | % |
| `atm` | Air pressure | hPa |
| `co2` | CO₂ | ppm |
| `voc` | VOC | ppb |
| `co` | Carbon monoxide | ppm |
| `ch4` | Methane | ppm |

Values arrive as strings. An empty `{}` body means "repeat the measurement".

### Spot measurement

The app's on-demand screen (`j7.n`, "PunctualFragment"):

1. `set_live` `{"live":true}`, wait for `code: Ok`.
2. Wait 60 seconds.
3. `get_live`, parse `measures`.
4. `set_live` `{"live":false}`.

### Wi-Fi provisioning (not used by this repo yet)

`set_config` sends:

```json
{"is_configured":true,"language":"it","timestamp":"2026-12-14T18:00:00Z","cl_ssid":"<SSID>","cl_auth":"2","cl_key":"<password>","cl_base_url":"https://jeniotiot.nuvap.eu:55443/api/qbo/v1","device_id":"<id>","owner":"<id>"}
```

`cl_base_url` is the server the device uploads telemetry to. Pointing it at a local server might allow Wi-Fi logging without the vendor cloud; that is *unconfirmed* and may not be reversible without a reset.

## Seen on a real sensor (Dec 2026)

- XOR frames are accepted; plain text gets no answer. Commands are written to `...101`; replies come back as **indications on `...101`**, in pieces of 1–20 bytes, so `...101` must be subscribed.
- The reply length field is zero-padded to 5 digits, e.g. `set_live|00027|{"status":true,"code":"Ok"}`.
- `get_config`, `get_wifi` and `status_lamp` answer when the sensor isn't stuck.
- A second live measurement without a restart in between almost always hangs the sensor: `set_live` answers `Ok` but there is no beep, `get_live` gets no reply, and then nothing answers until a power cycle. Pause length, Wi-Fi mode and the number of `get_live` reads don't change this.
- Any valid `set_config` makes the sensor restart: it drops the connection about 6 s after `Cfg Ok`, beeps, and posts `/status` again. Its clock and Wi-Fi settings are kept. `{"volume":0}` is enough (volume itself is ignored). A new measurement then works without a power cycle (seen twice in a row).
- `get_live` answers about 15 s after the request with ~650 bytes. Values are numbers, not strings. Keys seen: `co2`, `temp2`, `hygro`, `atm`, `temp`, `hygro2`, `ch4`, `co`, `co2eq`, `voc`, `pm1`, `pm2_5`, `pm10`, a key starting `li` (probably light), `wifi`, `battery` (volts), followed by `"alarms":[]`. The body also has `device_id`, `owner`, `on_demand_tag` and a `timestamp` from an unset clock (`2000-01-01T…`).
- Long replies can lose a few bytes in transit. The frame still ends in `XTS`, but every byte after a gap decrypts with the wrong key offset. Every packet arrives full (20 bytes) with the gaps inside packets, and both captured replies were intact for the first ~500 bytes, so the bytes are most likely dropped inside the sensor (a ~512-byte buffer overflowing while the BLE link drains it). The vendor app requested high connection priority, which Web Bluetooth and macOS can't. Both clients recover the readings by decrypting with every key shift and keeping the intact `{"sensor":…,"value":…}` pairs, and they repeat `get_live` (up to 4 times, live mode stays on) while known readings are still missing, merging the results.
- `set_config` with `is_configured:false` and an empty SSID replies `WiFi Parameters Error` but takes effect: `get_config` then shows `false`. It does not survive a power cycle. At the next boot the sensor reports `is_configured:true` again and resumes uploads to the previously stored server.
- There are two more characteristics, `...201` and `...202` (indicate + write). `...202` streams events from the Bluetooth module, such as `@E,003E,W,C=04,H=0011,T=01,D=<hex>` for each write to `...102`.
- The sensor has a battery: unplugging it does not reset it. If it stops answering, switch it off with the button on the base and on again.
- On macOS (bleak) the link dropped during the 60 s warm-up and the sensor then stayed silent; Android Chrome kept the link.

## Alarm levels used by the app

The app colours readings with these thresholds: CO 10 / 29 ppm, CH₄ 500 / 8000 ppm, CO₂ 1500 / 1858 ppm, VOC 313 / 3130 ppb, PM10 250 / 500 µg/m³.
