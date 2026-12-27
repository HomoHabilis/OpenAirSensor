// AirSafe (Nuvap "ARYA" firmware) BLE text protocol.
//
// Frames look like  STX|<command>|<len>|<json>|XTS
// The part between "STX|" and "|XTS" may be XOR'd with a fixed 16-byte key.
// The device rejects a frame it can't parse with a fixed plain-text error,
// after which the vendor app switches to plain text for good.
// See docs/PROTOCOL.md for where each detail comes from.

export const SERVICE_UUID = '65333333-a115-11e2-9e9a-0800200ca100';
export const CHAR_CMD = '65333333-a115-11e2-9e9a-0800200ca101'; // write (with response) + indicate
export const CHAR_NOTIFY = '65333333-a115-11e2-9e9a-0800200ca102'; // notify: replies
export const CHAR_INDICATE = '65333333-a115-11e2-9e9a-0800200ca103'; // indicate: must be on before writes
export const NAME_PREFIX = 'ARYA_';

export const XOR_KEY = 'eLbOXcs2FKgb4caQ';
export const CHUNK_SIZE = 20;
export const WARMUP_MS = 60_000;

const ERR_INVALID_PACKET = 'STX||00040|{"status":false,"code":"Invalid Packet"}|XTS';
const ERR_INVALID_COMMAND = 'STX||00041|{"status":false,"code":"Invalid Command"}|XTS';

export function xor(str, key = XOR_KEY) {
  let out = '';
  for (let i = 0; i < str.length; i++) {
    out += String.fromCharCode(str.charCodeAt(i) ^ key.charCodeAt(i % key.length));
  }
  return out;
}

/**
 * Build a request frame.
 * Getters (no body) are sent as "cmd|0|" encrypted, or "STX|cmd|0||XTS" in plain text,
 * exactly as the vendor app does.
 * @param {string} command
 * @param {object|string|null} body
 * @param {boolean} encrypted
 */
export function buildFrame(command, body = null, encrypted = true) {
  const json = body == null ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const payload = `${command}|${json.length}|${json}`;
  return `STX|${encrypted ? xor(payload) : payload}|XTS`;
}

/** Split a frame into the chunks written to the command characteristic. */
export function chunk(frame, size = CHUNK_SIZE) {
  const bytes = new TextEncoder().encode(frame);
  const chunks = [];
  for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.slice(i, i + size));
  return chunks;
}

/** True once a buffered reply is a whole frame (trailing NUL, CR or LF tolerated). */
export function isComplete(text) {
  return text.startsWith('STX') && text.replace(/[\0\r\n\s]+$/, '').endsWith('XTS');
}

/** Bytes as hex, for the debug log. */
export function hex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');
}

/** True if the device rejected the frame (the cue to fall back to plain text). */
export function isRejection(text) {
  return text.includes(ERR_INVALID_PACKET) || text.includes(ERR_INVALID_COMMAND);
}

/**
 * Parse a complete reply frame.
 * @returns {{command: string, length: string, json: any, raw: string, text: string}}
 */
export function parseFrame(raw, encrypted) {
  let text = raw;
  if (encrypted && !isRejection(raw)) {
    text = 'STX|' + xor(raw.slice(4, raw.length - 4)) + '|XTS';
  }
  const parts = text.split('|');
  const command = parts[1] ?? '';
  const length = parts[2] ?? '';
  const body = parts[3] ?? '';
  let json = null;
  if (body) {
    try {
      json = JSON.parse(body);
    } catch {
      json = null;
    }
  }
  return { command, length, json, raw, text };
}

/** Reassembles notification chunks into complete frames. */
export class FrameAssembler {
  constructor() {
    this.buf = '';
    this.decoder = new TextDecoder('latin1');
  }
  /** @returns {string|null} a complete frame, or null while more chunks are needed */
  push(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes.buffer ?? bytes, bytes.byteOffset ?? 0, bytes.byteLength);
    this.buf += this.decoder.decode(u8);
    // Drop leading junk before a frame start.
    const start = this.buf.indexOf('STX');
    if (start > 0) this.buf = this.buf.slice(start);
    if (isComplete(this.buf)) {
      const frame = this.buf.replace(/[\0\r\n\s]+$/, '');
      this.buf = '';
      return frame;
    }
    return null;
  }
  reset() {
    this.buf = '';
  }
}

/**
 * Sensors reported by get_live, keyed as the device names them.
 * Units and labels come from the vendor app's punctual-measurement screen.
 */
export const SENSORS = {
  pm1: { label: 'PM1', unit: 'µg/m³', group: 'Particulate', digits: 0 },
  pm2_5: { label: 'PM2.5', unit: 'µg/m³', group: 'Particulate', digits: 0 },
  pm10: { label: 'PM10', unit: 'µg/m³', group: 'Particulate', digits: 0 },
  hygro: { label: 'Humidity', unit: '%', group: 'Climate', digits: 0 },
  temp: { label: 'Temperature', unit: '°C', group: 'Climate', digits: 1 },
  atm: { label: 'Pressure', unit: 'hPa', group: 'Climate', digits: 0 },
  co2: { label: 'CO₂', unit: 'ppm', group: 'Gases', digits: 0 },
  voc: { label: 'VOC', unit: 'ppb', group: 'Gases', digits: 0 },
  co: { label: 'CO', unit: 'ppm', group: 'Gases', digits: 1 },
  ch4: { label: 'Methane', unit: 'ppm', group: 'Gases', digits: 0 },
  co2eq: { label: 'eCO₂ (from VOC)', unit: 'ppm', group: 'Gases', digits: 0 },
  light: { label: 'Light', unit: '', group: 'Climate', digits: 0 },
  temp2: { label: 'Internal temp.', unit: '°C', group: 'Device', digits: 1 },
  hygro2: { label: 'Internal humidity', unit: '%', group: 'Device', digits: 0 },
  battery: { label: 'Battery', unit: 'V', group: 'Device', digits: 2 },
  wifi: { label: 'Wi-Fi', unit: '', group: 'Device', digits: 0 },
};

/**
 * Turn a get_live reply body into {timestamp, values: {key: number}}.
 * Body shape: {"timestamp":"...","measures":[{"sensor":"pm10","value":"12.3"}, ...]}
 */
export function parseLive(json) {
  if (!json || !Array.isArray(json.measures)) return null;
  const values = {};
  for (const m of json.measures) {
    if (!m || m.sensor == null) continue;
    const v = parseFloat(m.value);
    if (Number.isFinite(v)) values[String(m.sensor)] = v;
  }
  return { timestamp: json.timestamp ?? null, values };
}

/**
 * Recover readings from a get_live reply that lost bytes in transit.
 * The sensor's Bluetooth bridge sometimes drops a few bytes of a long reply, which shifts the XOR key
 * for everything after the gap and breaks the JSON. Decrypting with every key shift and keeping the
 * {"sensor":..,"value":..} pairs that come out intact recovers the readings on both sides of the gap.
 * @param {string} raw the whole frame, STX|...|XTS, as a latin1 string
 * @param {boolean} encrypted
 * @returns {{timestamp: string|null, values: object, salvaged: true}|null}
 */
export function salvageLive(raw, encrypted = true) {
  const mid = raw.slice(4, raw.length - 4);
  // No leading "{" required: a lost byte just before a pair must not cost the reading. The closing "}"
  // is required so a value cut short is never taken.
  const re = /"sensor":"([a-z0-9_]{1,16})","value":"?(-?\d+(?:\.\d+)?)"?\}/g;
  const values = {};
  let timestamp = null;
  const shifts = encrypted ? [...Array(XOR_KEY.length).keys()] : [0];
  for (const shift of shifts) {
    let text = mid;
    if (encrypted) {
      text = '';
      for (let i = 0; i < mid.length; i++) text += String.fromCharCode(mid.charCodeAt(i) ^ XOR_KEY.charCodeAt((i + shift) % XOR_KEY.length));
    }
    for (const m of text.matchAll(re)) if (!(m[1] in values)) values[m[1]] = parseFloat(m[2]);
    timestamp ??= text.match(/"timestamp":"([0-9T:Z-]{10,25})"/)?.[1] ?? null;
  }
  return Object.keys(values).length ? { timestamp, values, salvaged: true } : null;
}

/**
 * Readable pieces of a damaged reply, in order: decrypts with every key shift and keeps runs of
 * at least `min` printable characters. Meant for showing long replies (get_config, get_wifi) in the log.
 * @returns {string[]}
 */
export function readableRuns(raw, encrypted = true, min = 12) {
  const mid = raw.slice(4, raw.length - 4);
  const runs = [];
  for (const shift of encrypted ? [...Array(XOR_KEY.length).keys()] : [0]) {
    let text = '';
    for (let i = 0; i < mid.length; i++) {
      const c = encrypted ? mid.charCodeAt(i) ^ XOR_KEY.charCodeAt((i + shift) % XOR_KEY.length) : mid.charCodeAt(i);
      text += c >= 32 && c < 127 ? String.fromCharCode(c) : '\0';
    }
    for (const m of text.matchAll(new RegExp(`[^\\0]{${min},}`, 'g'))) {
      // Short runs of random bytes can look printable; keep those that look like JSON text.
      if (/"[a-z_0-9]+":/.test(m[0])) runs.push({ at: m.index, text: m[0] });
    }
  }
  runs.sort((a, b) => a.at - b.at);
  return runs.map((r) => r.text);
}

/**
 * A rough band for a reading: 'good' | 'fair' | 'poor' | null.
 * PM thresholds follow the WHO 2021 24-hour guidelines (PM2.5 15, PM10 45 µg/m³);
 * humidity targets 40–50 % for dust-mite control; gas bands follow the vendor app's alarm levels.
 */
export function band(key, v) {
  if (!Number.isFinite(v)) return null;
  switch (key) {
    case 'pm1':
    case 'pm2_5':
      return v <= 15 ? 'good' : v <= 35 ? 'fair' : 'poor';
    case 'pm10':
      return v <= 45 ? 'good' : v <= 100 ? 'fair' : 'poor';
    case 'hygro':
      return v >= 35 && v <= 50 ? 'good' : v >= 30 && v <= 60 ? 'fair' : 'poor';
    case 'co2':
      return v <= 1000 ? 'good' : v <= 1500 ? 'fair' : 'poor';
    case 'voc':
      return v < 313 ? 'good' : v < 3130 ? 'fair' : 'poor';
    case 'co':
      return v < 10 ? 'good' : v < 29 ? 'fair' : 'poor';
    case 'ch4':
      return v < 500 ? 'good' : v < 8000 ? 'fair' : 'poor';
    default:
      return null;
  }
}
