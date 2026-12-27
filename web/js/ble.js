// Web Bluetooth client for the AirSafe sensor.
import {
  SERVICE_UUID, CHAR_CMD, CHAR_NOTIFY, CHAR_INDICATE, NAME_PREFIX,
  buildFrame, chunk, parseFrame, isRejection, FrameAssembler, parseLive, salvageLive, WARMUP_MS, hex,
} from './protocol.js';

const REPLY_TIMEOUT_MS = 10_000;
// get_live replies are long (hundreds of bytes in 20-byte notifications) and the sensor may take a while to build them.
const SLOW_REPLY_MS = { get_live: 45_000, get_wifi: 30_000, get_config: 30_000, set_config: 45_000 };
const MAX_READS = 4;
const IDLE_MS = 3_000;
// Any valid set_config makes the sensor restart. It ignores "volume", so this one changes no setting.
const RESTART_CONFIG = { volume: 0 };
const RESTART_DROP_MS = 40_000; // it drops the link about 6 s after "Cfg Ok"; Android can notice late
const RESTART_SETTLE_MS = 35_000; // from the drop to the next measurement; the first tests that worked waited this long
const RESTART_RECONNECT_MS = 120_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Every reading a real sensor sent in get_live (Dec 2026).
// Readings worth asking again for. Wi-Fi signal strength is left out: it is not an air reading, and on a sensor
// in Wi-Fi mode the same bytes around it are lost on every retry.
const EXPECTED_KEYS = ['co2', 'temp2', 'hygro', 'atm', 'temp', 'hygro2', 'ch4', 'co', 'co2eq', 'voc', 'pm1', 'pm2_5', 'pm10', 'light', 'battery'];
const PLAIN_KEY = 'airsafe.plain';

export class AirSafe extends EventTarget {
  constructor() {
    super();
    this.device = null;
    this.server = null;
    this.cmd = null;
    this.assembler = new FrameAssembler();
    this.pending = null; // {resolve, reject, timer}
    this.queue = Promise.resolve();
    // Remember whether this device wants plain text, so we skip the failed first try next time.
    this.encrypted = localStorage.getItem(PLAIN_KEY) !== '1';
    this.onData = this.onData.bind(this);
    this.onDisconnect = this.onDisconnect.bind(this);
  }

  static get supported() {
    return typeof navigator !== 'undefined' && !!navigator.bluetooth;
  }

  log(dir, text) {
    this.dispatchEvent(new CustomEvent('log', { detail: { dir, text, at: new Date() } }));
  }

  status(state, extra = {}) {
    this.dispatchEvent(new CustomEvent('status', { detail: { state, ...extra } }));
  }

  get connected() {
    return !!this.server?.connected;
  }

  /** Ask the user to pick the sensor (needs a user gesture). */
  async request() {
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: NAME_PREFIX }, { services: [SERVICE_UUID] }],
      optionalServices: [SERVICE_UUID],
    });
    return this.attach(device);
  }

  /** Reconnect to a sensor picked earlier, without the chooser (Chrome with getDevices). */
  async reconnectKnown() {
    if (!navigator.bluetooth.getDevices) return false;
    const devices = await navigator.bluetooth.getDevices();
    const device = devices.find((d) => d.name?.startsWith(NAME_PREFIX)) ?? devices[0];
    if (!device) return false;
    await this.attach(device);
    return true;
  }

  async attach(device) {
    if (this.device && this.device !== device) this.device.removeEventListener('gattserverdisconnected', this.onDisconnect);
    this.device = device;
    device.addEventListener('gattserverdisconnected', this.onDisconnect);
    await this.connect();
    return device;
  }

  async connect() {
    if (!this.device) throw new Error('No sensor chosen yet');
    this.status('connecting', { name: this.device.name });
    this.log('info', `Connecting to ${this.device.name ?? this.device.id}`);
    try {
      this.server = await this.device.gatt.connect();
    } catch (e) {
      this.log('info', `First connection attempt failed (${e.message}); retrying`);
      await new Promise((r) => setTimeout(r, 1500));
      this.server = await this.device.gatt.connect();
    }
    const service = await this.server.getPrimaryService(SERVICE_UUID);
    const [cmd, notify, indicate] = await Promise.all([
      service.getCharacteristic(CHAR_CMD),
      service.getCharacteristic(CHAR_NOTIFY),
      service.getCharacteristic(CHAR_INDICATE),
    ]);
    this.cmd = cmd;
    // 103 indications, then 102 notifications, as the vendor app does, then 101 indications.
    // Tested on a real sensor: replies only arrive once 101 is subscribed too.
    for (const c of [indicate, notify, cmd]) {
      try {
        c.addEventListener('characteristicvaluechanged', this.onData);
        await c.startNotifications();
      } catch (e) {
        this.log('info', `Could not subscribe to ${c.uuid.slice(-3)}: ${e.message}`);
      }
    }
    this.assembler.reset();
    this.status('connected', { name: this.device.name });
    this.log('info', 'Connected');
  }

  disconnect() {
    if (this.device?.gatt?.connected) this.device.gatt.disconnect();
  }

  onDisconnect() {
    this.server = null;
    this.cmd = null;
    if (this.pending) {
      this.pending.reject(new Error('Sensor disconnected'));
      this.pending = null;
    }
    this.status('disconnected');
    this.log('info', 'Disconnected');
  }

  onData(event) {
    const v = event.target.value;
    const bytes = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    this.log('raw', `${event.target.uuid?.slice(-3) ?? '?'} [${bytes.length}] ${hex(bytes)}`);
    const frame = this.assembler.push(bytes);
    if (!frame) {
      // The sensor sometimes loses the end of a long reply, "|XTS" included. Once packets stop
      // arriving, hand over what came so the readings in it can still be recovered.
      if (this.pending && this.assembler.buf.startsWith('STX')) {
        clearTimeout(this.pending.idle);
        this.pending.idle = setTimeout(() => this.flushPartial(), IDLE_MS);
      }
      return;
    }
    if (isRejection(frame) || !this.encrypted) this.log('rx', frame);
    else {
      const p = parseFrame(frame, true);
      this.log('rx', p.text + '  [xor]');
      if (!p.command) this.log('info', `Could not decode that frame; raw: ${JSON.stringify(frame)}`);
    }
    if (this.pending) {
      const { resolve, timer, idle } = this.pending;
      clearTimeout(timer);
      clearTimeout(idle);
      this.pending = null;
      resolve(frame);
    }
  }

  flushPartial() {
    if (!this.pending) return;
    const partial = this.assembler.buf;
    this.assembler.reset();
    const { resolve, timer } = this.pending;
    clearTimeout(timer);
    this.pending = null;
    this.log('info', `Reply stopped after ${partial.length} bytes without its end marker; using what arrived`);
    resolve(partial + '|XTS');
  }

  async writeFrame(frame, readable) {
    // Never show the Wi-Fi password in the log (people paste logs into chats and issues).
    this.log('tx', readable.replace(/("cl_key":")((?:[^"\\]|\\.)*)"/g, '$1•••"'));
    for (const part of chunk(frame)) {
      await this.cmd.writeValueWithResponse(part);
    }
  }

  waitReply(ms = REPLY_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.idle) clearTimeout(this.pending.idle);
        this.pending = null;
        const partial = this.assembler.buf;
        if (partial) this.log('info', `Incomplete reply (${partial.length} chars): ${JSON.stringify(partial)}`);
        reject(new Error('No reply from sensor'));
      }, ms);
      this.pending = { resolve, reject, timer };
    });
  }

  /** Send one command and resolve with its parsed reply. Commands are serialised. */
  send(command, body = null) {
    const run = async () => {
      if (!this.connected) await this.connect();
      const attempt = async (encrypted) => {
        this.assembler.reset();
        const reply = this.waitReply(SLOW_REPLY_MS[command]);
        await this.writeFrame(buildFrame(command, body, encrypted), buildFrame(command, body, false) + (encrypted ? '  [xor]' : ''));
        return reply;
      };
      let raw = await attempt(this.encrypted);
      if (isRejection(raw)) {
        if (!this.encrypted) throw new Error(`Sensor rejected ${command}`);
        this.log('info', 'Sensor wants plain text; switching');
        this.encrypted = false;
        localStorage.setItem(PLAIN_KEY, '1');
        raw = await attempt(false);
        if (isRejection(raw)) throw new Error(`Sensor rejected ${command}`);
      }
      if (command === 'get_live') {
        // Testing whether the sensor hangs after a fixed number of live replies per boot.
        this.liveReplies = (this.liveReplies ?? 0) + 1;
        this.log('info', `get_live replies since the app opened: ${this.liveReplies}`);
      }
      return parseFrame(raw, this.encrypted);
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  getConfig() { return this.send('get_config'); }
  getWifi() { return this.send('get_wifi'); }
  lampStatus() { return this.send('status_lamp'); }
  setLamp(r, g, b, w) { return this.send('set_lamp', { lamp: `${r}-${g}-${b}-${w}` }); }
  setLive(on) { return this.send('set_live', { live: !!on }); }
  /** Wi-Fi and upload settings, same fields and order as the vendor app (z7.k). */
  setConfig({ ssid, key, baseUrl, deviceId, owner, language = 'it', extra = {} }) {
    const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    return this.send('set_config', {
      is_configured: true, language, timestamp, cl_ssid: ssid, cl_auth: '2', cl_key: key,
      cl_base_url: baseUrl, device_id: deviceId, owner, ...extra,
    });
  }
  getLive() { return this.send('get_live'); }

  /**
   * Restart the sensor over Bluetooth and reconnect. It hangs on a second measurement without a restart in between.
   * @param {(phase:'restarting'|'reconnecting'|'settling', msLeft?:number)=>void} onPhase
   * @param {AbortSignal} [signal]
   */
  async restart(onPhase = () => {}, signal) {
    const check = () => { if (signal?.aborted) throw new DOMException('Measurement cancelled', 'AbortError'); };
    onPhase('restarting');
    try {
      const r = await this.send('set_config', RESTART_CONFIG);
      const code = r.json?.code;
      if (code && code !== 'Cfg Ok') throw new Error(`Sensor refused to restart: ${code}`);
    } catch (e) {
      if (e.message === 'No reply from sensor') throw new Error('Sensor did not answer the restart command; it may be stuck and need a power cycle');
      // The link dropping before the reply arrives is the restart itself.
      if (e.message !== 'Sensor disconnected') throw e;
    }
    const dropBy = Date.now() + RESTART_DROP_MS;
    while (this.connected) {
      check();
      if (Date.now() > dropBy) throw new Error('Sensor did not restart');
      await sleep(250);
    }
    const dropped = Date.now();
    this.log('info', 'Sensor is restarting');
    onPhase('reconnecting');
    // Give it time to start before knocking; a connect attempt can block while it isn't advertising.
    while (Date.now() < dropped + 10_000) { check(); await sleep(250); }
    const giveUp = dropped + RESTART_RECONNECT_MS;
    while (!this.connected || !this.cmd) {
      check();
      if (Date.now() > giveUp) throw new Error('Could not reconnect after the restart');
      await this.connectOrStop(giveUp, signal);
    }
    while (Date.now() < dropped + RESTART_SETTLE_MS) {
      check();
      onPhase('settling', dropped + RESTART_SETTLE_MS - Date.now());
      await sleep(250);
    }
  }

  /** One connect attempt that a cancel or the deadline can interrupt. Failures are logged, not thrown. */
  async connectOrStop(deadline, signal) {
    const watch = setInterval(() => {
      if (signal?.aborted || Date.now() > deadline) this.device.gatt.disconnect(); // makes a pending connect fail
    }, 250);
    try {
      await this.connect();
    } catch (e) {
      this.log('info', `Reconnect failed: ${e.message}`);
      if (!this.connected) this.status('disconnected');
      await sleep(2_000);
    } finally {
      clearInterval(watch);
    }
  }

  /**
   * Spot measurement, as in the vendor app: live mode on, wait for the sensors, read, live mode off.
   * @param {(msLeft:number)=>void} onTick progress callback
   * @param {AbortSignal} [signal]
   */
  async measure(onTick = () => {}, signal, maxReads = MAX_READS) {
    const on = await this.setLive(true);
    if (on.json?.code && on.json.code !== 'Ok') this.log('info', `set_live replied ${on.json.code}`);
    const end = Date.now() + WARMUP_MS;
    try {
      while (Date.now() < end) {
        if (signal?.aborted) throw new DOMException('Measurement cancelled', 'AbortError');
        onTick(end - Date.now());
        await new Promise((r) => setTimeout(r, 500));
      }
      // A long reply can lose bytes inside the sensor (see docs/PROTOCOL.md). Each get_live loses different
      // bytes, so ask again while readings are missing and merge what arrives intact.
      const values = {};
      let timestamp = null;
      for (let attempt = 1; attempt <= maxReads; attempt++) {
        if (signal?.aborted) throw new DOMException('Measurement cancelled', 'AbortError');
        onTick(0, attempt);
        let reply;
        try {
          reply = await this.getLive();
        } catch (e) {
          if (attempt === 1) throw e;
          this.log('info', `Retry ${attempt} failed (${e.message}); keeping what arrived before`);
          break;
        }
        const whole = parseLive(reply.json);
        const live = whole ?? salvageLive(reply.raw, this.encrypted);
        if (live) {
          for (const [k, v] of Object.entries(live.values)) if (!(k in values)) values[k] = v;
          timestamp ??= live.timestamp;
        }
        const missing = EXPECTED_KEYS.filter((k) => !(k in values));
        if (whole) break;
        this.log('info', `Reply ${attempt} was damaged in transit; ${missing.length ? `still missing ${missing.join(', ')}` : 'all readings recovered'}`);
        if (!missing.length) break;
      }
      const live = Object.keys(values).length ? { timestamp, values } : null;
      if (!live) throw new Error('Sensor sent no readings; try again');
      return live;
    } finally {
      this.setLive(false).catch((e) => this.log('info', `set_live false failed: ${e.message}`));
    }
  }
}
