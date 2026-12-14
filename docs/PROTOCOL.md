# AirSafe BLE protocol

Notes on how the AirSafe air sensor (Generali Jeniot AirSafe, made by Nuvap, model NVJE02, firmware family "ARYA") talks to its Android app over Bluetooth LE. Everything here comes from reading the decompiled AirSafe 6.9.4 app (versionCode 32, package `it.jeniot.app.airsafe`) for interoperability with a device we own. Items marked *unconfirmed* have not been seen on a real device yet.

## Discovery

The sensor advertises as `ARYA_<BLE MAC without colons>` and offers one custom service.

| UUID | Role |
| --- | --- |
| `65333333-a115-11e2-9e9a-0800200ca100` | Service |
| `65333333-a115-11e2-9e9a-0800200ca101` | Commands are written here in 20-byte chunks, with response. The app has code to enable its indications but never calls it in the normal flow; it does accept incoming values as reply data |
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

## Alarm levels used by the app

The app colours readings with these thresholds: CO 10 / 29 ppm, CH₄ 500 / 8000 ppm, CO₂ 1500 / 1858 ppm, VOC 313 / 3130 ppb, PM10 250 / 500 µg/m³.
