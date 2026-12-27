import { AirSafe } from './ble.js';
import { SENSORS, band, WARMUP_MS, parseLive, salvageLive, readableRuns } from './protocol.js';
import { addReading, allReadings, clearReadings, toCsv } from './store.js';
import { renderChart } from './chart.js';

const APP_VERSION = '0.26';
const $ = (id) => document.getElementById(id);
const sensor = new AirSafe();
let history = [];
let measuring = null; // AbortController
let restarting = false; // the sensor drops the link on purpose while it restarts
let autoTimer = null;

const BAND_TEXT = { good: 'Good', fair: 'Moderate', poor: 'High' };
const ORDER = ['pm2_5', 'pm10', 'pm1', 'hygro', 'temp', 'co2', 'voc', 'atm', 'co', 'ch4', 'co2eq', 'light', 'temp2', 'hygro2', 'battery', 'wifi'];

// ---------- UI helpers ----------
function setStatus(state, name) {
  const el = $('status');
  el.dataset.state = state;
  el.textContent = { connecting: 'Connecting…', connected: name ? `Connected · ${name}` : 'Connected', disconnected: 'Not connected' }[state] ?? state;
  const on = state === 'connected';
  $('connect').textContent = on ? 'Reconnect' : 'Connect';
  for (const id of ['measure', 'auto', 'interval', 'lampSet', 'lampOff', 'lampStatus', 'disconnect', 'wifiScan', 'wifiSend', 'extraSend', 'wifiOff']) $(id).disabled = !on || (id === 'measure' && !!measuring);
  $('restartMeasure').disabled = !on || !!measuring;
  document.querySelectorAll('.cmd').forEach((b) => (b.disabled = !on));
  if (!on && measuring && !restarting) measuring.abort();
  if (typeof renderCooldown === 'function' && $('cooldown')) renderCooldown();
}

function log(dir, text) {
  const el = $('log');
  if (dir === 'raw' && !$('rawLog').checked) return;
  const arrow = { tx: '→', rx: '←', info: '·', raw: '  ⋯' }[dir] ?? dir;
  const line = `${new Date().toLocaleTimeString()} ${arrow} ${text}\n`;
  el.textContent = (el.textContent + line).split('\n').slice(-400).join('\n');
  el.scrollTop = el.scrollHeight;
}

function fmt(key, v) {
  const d = SENSORS[key]?.digits ?? 1;
  return v.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
}

function renderReadings(rec) {
  const grid = $('readings');
  grid.innerHTML = '';
  if (!rec) return;
  const keys = [...ORDER.filter((k) => k in rec.values), ...Object.keys(rec.values).filter((k) => !ORDER.includes(k))];
  for (const key of keys) {
    const v = rec.values[key];
    const meta = SENSORS[key] ?? { label: key, unit: '' };
    const node = $('tile').content.firstElementChild.cloneNode(true);
    const b = band(key, v);
    node.dataset.band = b ?? 'none';
    if (key === 'pm2_5' || key === 'hygro') node.classList.add('key');
    node.querySelector('.label').textContent = meta.label;
    node.querySelector('.num').textContent = fmt(key, v);
    node.querySelector('.unit').textContent = meta.unit;
    node.querySelector('.band').textContent = b ? BAND_TEXT[b] : '';
    grid.append(node);
  }
  const when = new Date(rec.t);
  $('lastTime').textContent = `Last reading ${when.toLocaleString()}`;
  const pm = rec.values.pm2_5;
  const rh = rec.values.hygro;
  const parts = [];
  if (Number.isFinite(pm)) parts.push(`PM2.5 ${fmt('pm2_5', pm)} µg/m³`);
  if (Number.isFinite(rh)) parts.push(`humidity ${fmt('hygro', rh)} %`);
  $('headline').textContent = parts.length ? parts.join(' · ') : 'Reading received';
}

function renderHistory() {
  const sel = $('chartKey');
  const keys = [...new Set(history.flatMap((r) => Object.keys(r.values)))].sort((a, b) => (ORDER.indexOf(a) + 99 * (ORDER.indexOf(a) < 0)) - (ORDER.indexOf(b) + 99 * (ORDER.indexOf(b) < 0)));
  const current = sel.value || 'pm2_5';
  sel.innerHTML = keys.map((k) => `<option value="${k}">${SENSORS[k]?.label ?? k}</option>`).join('');
  if (keys.includes(current)) sel.value = current;
  const key = sel.value;
  sel.hidden = !keys.length;
  $('historyCount').textContent = history.length ? `${history.length} reading${history.length === 1 ? '' : 's'} stored on this device` : '';
  renderChart($('chart'), history, key, SENSORS[key]);
}

// ---------- actions ----------
async function connect() {
  try {
    await sensor.request();
  } catch (e) {
    if (e.name !== 'NotFoundError') log('info', `Connect failed: ${e.message}`);
    setStatus(sensor.connected ? 'connected' : 'disconnected');
  }
}

// The sensor can hang when a new measurement starts soon after the previous one (seen at ~1 min), so
// measurements are spaced. The end time is kept across reloads: the sensor doesn't care about the page.
const COOLDOWN_KEY = 'airsafe.lastMeasureEnd';
const cooldownMs = () => Number($('cooldown').value) * 60_000;
const cooldownLeft = () => Math.max(0, Number(localStorage.getItem(COOLDOWN_KEY) || 0) + cooldownMs() - Date.now());
function renderCooldown() {
  const left = cooldownLeft();
  const btn = $('measure');
  if (measuring) return;
  if (left > 0) {
    const s = Math.ceil(left / 1000);
    btn.textContent = `Wait ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    btn.disabled = true;
  } else {
    btn.textContent = 'Measure now';
    btn.disabled = !sensor.connected;
  }
}

const PHASE_TEXT = {
  restarting: () => 'Restarting the sensor… (it beeps)',
  reconnecting: () => 'Waiting for the sensor to come back…',
  settling: (ms) => `Letting the sensor start up… ${Math.ceil(ms / 1000)} s`,
};

/** @param {boolean} restart restart the sensor first, which makes the pause between measurements unnecessary */
async function measure(restart = false) {
  if (measuring) return;
  const left = cooldownLeft();
  if (left > 0 && !restart) {
    log('info', `Measurement skipped: pausing ${Math.ceil(left / 1000)} s more since the last one, to keep the sensor from hanging`);
    return;
  }
  const last = Number(localStorage.getItem(COOLDOWN_KEY) || 0);
  if (last) log('info', `Last measurement ended ${((Date.now() - last) / 60_000).toFixed(1)} min ago`);
  log('info', `Reads per measurement: ${$('maxReads').value}`);
  measuring = new AbortController();
  $('measure').disabled = $('restartMeasure').disabled = true;
  $('cancel').hidden = false;
  $('progress').hidden = false;
  // Android pauses the page (timers and Bluetooth events) when the screen locks,
  // which stalls a reading for minutes. Keep the screen on while measuring.
  let measureLock = null;
  try { measureLock = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }
  try {
    if (restart) {
      $('progressFill').style.width = '0%';
      restarting = true;
      try {
        await sensor.restart((phase, ms) => { $('progressText').textContent = PHASE_TEXT[phase](ms); }, measuring.signal);
      } finally {
        restarting = false;
      }
    }
    const live = await sensor.measure((left, attempt = 1) => {
      const pct = 100 * (1 - left / WARMUP_MS);
      $('progressFill').style.width = `${pct}%`;
      $('progressText').textContent = left > 0 ? `Warming up sensors… ${Math.ceil(left / 1000)} s` : attempt > 1 ? `Reading again for missing values (${attempt})…` : 'Reading… (about 15 s)';
    }, measuring.signal, Number($('maxReads').value));
    const rec = { t: Date.now(), deviceTs: live.timestamp, values: live.values };
    await addReading(rec);
    history.push(rec);
    renderReadings(rec);
    renderHistory();
  } catch (e) {
    log('info', `Measurement failed: ${e.message}`);
    $('progressText').textContent = e.name === 'AbortError' ? 'Cancelled' : `Failed: ${e.message}`;
    await new Promise((r) => setTimeout(r, 2500));
  } finally {
    measureLock?.release().catch(() => {});
    measuring = null;
    localStorage.setItem(COOLDOWN_KEY, String(Date.now()));
    $('progress').hidden = true;
    $('cancel').hidden = true;
    $('restartMeasure').disabled = !sensor.connected;
    renderCooldown();
  }
}

let wakeLock = null;
document.addEventListener('visibilitychange', () => {
  log('info', document.hidden ? 'App went to the background (phone may pause Bluetooth)' : 'App back in the foreground');
});
async function setAuto(on) {
  clearInterval(autoTimer);
  autoTimer = null;
  if (on) {
    const mins = Number($('interval').value);
    autoTimer = setInterval(async () => {
      if (!sensor.connected) {
        try { await sensor.connect(); } catch (e) { log('info', `Reconnect failed: ${e.message}`); return; }
      }
      measure(true);
    }, mins * 60_000);
    measure(true);
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }
  } else {
    wakeLock?.release().catch(() => {});
    wakeLock = null;
  }
}

async function runCmd(name) {
  try {
    const r = name === 'set_live_on' ? await sensor.setLive(true)
      : name === 'set_live_off' ? await sensor.setLive(false)
      : await sensor.send(name);
    if (name === 'get_live') {
      const live = parseLive(r.json) ?? salvageLive(r.raw, sensor.encrypted);
      log('info', live ? `get_live readings: ${JSON.stringify(live.values)}` : 'get_live: no readings (empty reply)');
      return;
    }
    if (r.json) log('info', `${name}: ${JSON.stringify(r.json, null, 1)}`);
    else {
      const runs = readableRuns(r.raw, sensor.encrypted);
      log('info', `${name} (damaged in transit, readable parts; "…" marks gaps):\n${runs.join('\n…')}`);
    }
  } catch (e) {
    log('info', `${name} failed: ${e.message}`);
  }
}

// ---------- Wi-Fi setup ----------
function findAll(r, re) {
  const texts = r.json ? [JSON.stringify(r.json)] : readableRuns(r.raw, sensor.encrypted);
  return texts.flatMap((t) => [...t.matchAll(re)].map((m) => m[1]));
}

// Every Wi-Fi panel message goes to the panel (prominent, scrolled into view) and to the log.
function wifiSay(text, kind = 'info') {
  const out = $('wifiResult');
  out.textContent = text;
  out.dataset.kind = kind;
  out.hidden = false;
  out.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  log('info', `Wi-Fi: ${text}`);
}
let wifiBusy = false;
async function wifiTask(btn, label, fn) {
  if (wifiBusy) { wifiSay('Still busy with the previous step, please wait.', 'warn'); return; }
  wifiBusy = true;
  const old = btn.textContent;
  btn.textContent = label;
  $('wifiScan').disabled = $('wifiSend').disabled = $('extraSend').disabled = $('wifiOff').disabled = true;
  try { await fn(); } catch (e) { wifiSay(`Failed: ${e.message}`, 'error'); }
  finally {
    wifiBusy = false;
    btn.textContent = old;
    const on = sensor.connected;
    $('wifiScan').disabled = $('wifiSend').disabled = $('extraSend').disabled = $('wifiOff').disabled = !on;
  }
}

function wifiScan() {
  return wifiTask($('wifiScan'), 'Reading…', async () => {
    wifiSay('Reading config…');
    const cfg = await sensor.send('get_config');
    const dev = findAll(cfg, /"device_id":"([^"]*)"/g)[0];
    const own = findAll(cfg, /"owner":"([^"]*)"/g)[0];
    const url = findAll(cfg, /"cl_base_url":"([^"]*)"/g)[0];
    const ssid = findAll(cfg, /"cl_ssid":"([^"]*)"/g)[0];
    if (dev && !$('wifiDevice').value) $('wifiDevice').value = dev;
    if (own && !$('wifiOwner').value) $('wifiOwner').value = own;
    wifiSay('Scanning networks…');
    const wifi = await sensor.send('get_wifi');
    const nets = [...new Set(findAll(wifi, /"ssid":"([^"]+)"/g))];
    $('ssidList').innerHTML = nets.map((n) => `<option value="${n.replace(/"/g, '&quot;')}">`).join('');
    wifiSay(`Done. Device id: ${dev ?? 'not decoded'} · owner id: ${own ?? 'not decoded'} · upload address: ${url ?? 'not decoded'}${ssid ? ` · current network: ${ssid}` : ''} · networks seen: ${nets.join(', ') || 'none decoded'}`, 'ok');
  });
}

function readExtra() {
  const t = $('wifiExtra').value.trim();
  if (!t) return {};
  let v;
  try { v = JSON.parse(t); } catch { throw new Error('Extra settings are not valid JSON, e.g. {"volume":0}'); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Extra settings must be a JSON object, e.g. {"volume":0}');
  if (JSON.stringify(v).includes('|')) throw new Error('Extra settings can\'t contain "|"');
  return v;
}

let extraArmed = 0;
function extraSend() {
  let extra;
  try { extra = readExtra(); } catch (e) { wifiSay(e.message, 'error'); return; }
  if (!Object.keys(extra).length) { wifiSay('Type the extra settings first, e.g. {"volume":0}', 'error'); return; }
  const btn = $('extraSend');
  if (Date.now() - extraArmed > 8000) {
    extraArmed = Date.now();
    btn.textContent = 'Tap again to confirm';
    wifiSay(`Ready to send only ${JSON.stringify(extra)} as set_config. Experimental: the sensor might drop its Wi-Fi settings, in which case send the full Wi-Fi form again. Tap again within 8 s.`, 'warn');
    setTimeout(() => { if (!wifiBusy && Date.now() - extraArmed >= 8000) btn.textContent = 'Send only extra settings'; }, 8100);
    return;
  }
  extraArmed = 0;
  btn.textContent = 'Send only extra settings';
  return wifiTask(btn, 'Sending…', async () => {
    wifiSay(`Sending ${JSON.stringify(extra)}…`);
    const r = await sensor.send('set_config', extra);
    const code = r.json?.code ?? findAll(r, /"code":"([^"]*)"/g)[0] ?? '(no code)';
    log('info', `set_config reply: ${r.json ? JSON.stringify(r.json) : readableRuns(r.raw, sensor.encrypted).join(' … ')}`);
    wifiSay(`Sensor replied: ${code}`, code === 'Cfg Ok' ? 'ok' : 'warn');
  });
}

// Back to Bluetooth-only: mark the sensor unconfigured and clear its network, keeping its ids and setting the clock.
let offArmed = 0;
function wifiOff() {
  const deviceId = $('wifiDevice').value.trim();
  const owner = $('wifiOwner').value.trim();
  if (!deviceId || !owner) { wifiSay('Press "Read current config and networks" first to fill the device and owner ids.', 'error'); return; }
  const btn = $('wifiOff');
  if (Date.now() - offArmed > 8000) {
    offArmed = Date.now();
    btn.textContent = 'Tap again to confirm';
    wifiSay('Ready to switch Wi-Fi off (is_configured false, network cleared). The sensor answers "WiFi Parameters Error" and beeps 3 times, but still applies it. A power cycle turns Wi-Fi mode back on, so do this after each one. You can set Wi-Fi up again with this form. Tap again within 8 s.', 'warn');
    setTimeout(() => { if (!wifiBusy && Date.now() - offArmed >= 8000) btn.textContent = 'Leave Wi-Fi mode'; }, 8100);
    return;
  }
  offArmed = 0;
  btn.textContent = 'Leave Wi-Fi mode';
  return wifiTask(btn, 'Sending…', async () => {
    wifiSay('Switching Wi-Fi mode off…');
    const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const r = await sensor.send('set_config', {
      is_configured: false, language: 'it', timestamp, cl_ssid: '', cl_auth: '2', cl_key: '', cl_base_url: '', device_id: deviceId, owner,
    });
    const code = r.json?.code ?? findAll(r, /"code":"([^"]*)"/g)[0] ?? '(no code)';
    log('info', `set_config reply: ${r.json ? JSON.stringify(r.json) : readableRuns(r.raw, sensor.encrypted).join(' … ')}`);
    const after = await sensor.send('get_config');
    const conf = findAll(after, /"is_configured":(true|false)/g)[0];
    wifiSay(`Sensor replied: ${code}. Its config now says is_configured: ${conf ?? 'not decoded'}${conf === 'false' ? ' (Wi-Fi mode is off until the next power cycle)' : ''}.`, conf === 'false' ? 'ok' : 'warn');
  });
}

let wifiArmed = 0;
function wifiSend() {
  const cfg = {
    ssid: $('wifiSsid').value.trim(),
    key: $('wifiKey').value,
    baseUrl: $('wifiUrl').value.trim(),
    deviceId: $('wifiDevice').value.trim(),
    owner: $('wifiOwner').value.trim(),
  };
  try { cfg.extra = readExtra(); } catch (e) { wifiSay(e.message, 'error'); return; }
  const missing = [['network', cfg.ssid], ['upload address', cfg.baseUrl], ['device id', cfg.deviceId], ['owner id', cfg.owner]]
    .filter(([, v]) => !v).map(([n]) => n);
  if (missing.length) {
    wifiSay(`Missing: ${missing.join(', ')}. ${missing.some((m) => m.endsWith(' id')) ? 'Press "Read current config" to fill the ids.' : ''}`, 'error');
    return;
  }
  if (Object.values(cfg).some((v) => typeof v === 'string' && v.includes('|'))) {
    wifiSay('The sensor protocol uses "|" as a separator, so it can\'t be part of the network name, password or address.', 'error');
    return;
  }
  if (!/^https?:\/\//.test(cfg.baseUrl)) {
    wifiSay('The upload address must start with http:// or https://', 'error');
    return;
  }
  // Two taps instead of window.confirm, which some installed PWAs don't show.
  const btn = $('wifiSend');
  if (Date.now() - wifiArmed > 8000) {
    wifiArmed = Date.now();
    btn.textContent = 'Tap again to confirm';
    wifiSay(`Ready to send network "${cfg.ssid}" and upload address ${cfg.baseUrl}${Object.keys(cfg.extra).length ? ` plus ${JSON.stringify(cfg.extra)}` : ''}. Tap "Tap again to confirm" within 8 s. Undo later: hold the reset button 5 s.`, 'warn');
    setTimeout(() => { if (!wifiBusy && Date.now() - wifiArmed >= 8000) btn.textContent = 'Send to sensor'; }, 8100);
    return;
  }
  wifiArmed = 0;
  btn.textContent = 'Send to sensor';
  return wifiTask(btn, 'Sending…', async () => {
    wifiSay('Sending settings to the sensor, the reply can take up to 45 s…');
    const r = await sensor.setConfig(cfg);
    const code = r.json?.code ?? findAll(r, /"code":"([^"]*)"/g)[0] ?? '(no code)';
    log('info', `set_config reply: ${r.json ? JSON.stringify(r.json) : readableRuns(r.raw, sensor.encrypted).join(' … ')}`);
    wifiSay(code === 'Cfg Ok'
      ? 'Sensor accepted the settings (Cfg Ok). Watch the Mac server for requests over the next few minutes.'
      : `Sensor replied: ${code}`, code === 'Cfg Ok' ? 'ok' : 'warn');
  });
}

// ---------- wiring ----------
function init() {
  if (!AirSafe.supported) {
    $('unsupported').hidden = false;
    $('connect').disabled = true;
  }
  sensor.addEventListener('status', (e) => setStatus(e.detail.state, e.detail.name));
  sensor.addEventListener('log', (e) => log(e.detail.dir, e.detail.text));
  $('version').textContent = `App version ${APP_VERSION}`;
  log('info', `App version ${APP_VERSION}`);

  $('plainMode').checked = !sensor.encrypted;
  $('plainMode').onchange = (e) => {
    sensor.encrypted = !e.target.checked;
    localStorage.setItem('airsafe.plain', e.target.checked ? '1' : '0');
    log('info', `Frames will be sent ${sensor.encrypted ? 'XOR-encrypted' : 'in plain text'}`);
  };
  $('wifiScan').onclick = wifiScan;
  $('wifiSend').onclick = wifiSend;
  $('extraSend').onclick = extraSend;
  $('wifiOff').onclick = wifiOff;
  $('connect').onclick = connect;
  $('disconnect').onclick = () => sensor.disconnect();
  $('measure').onclick = () => measure();
  $('restartMeasure').onclick = () => measure(true);
  $('cancel').onclick = () => measuring?.abort();
  $('auto').onchange = (e) => setAuto(e.target.checked);
  $('interval').onchange = () => $('auto').checked && setAuto(true);
  $('cooldown').value = localStorage.getItem('airsafe.cooldown') || '2';
  $('maxReads').value = localStorage.getItem('airsafe.reads') || '4';
  $('maxReads').onchange = (e) => localStorage.setItem('airsafe.reads', e.target.value);
  $('cooldown').onchange = (e) => { localStorage.setItem('airsafe.cooldown', e.target.value); renderCooldown(); };
  setInterval(renderCooldown, 1000);
  renderCooldown();
  $('chartKey').onchange = renderHistory;
  document.querySelectorAll('.cmd').forEach((b) => (b.onclick = () => runCmd(b.dataset.cmd)));

  const lamp = () => ['lr', 'lg', 'lb', 'lw'].map((id) => Number($(id).value));
  $('lampSet').onclick = () => sensor.setLamp(...lamp()).catch((e) => log('info', e.message));
  $('lampOff').onclick = () => sensor.setLamp(0, 0, 0, 0).catch((e) => log('info', e.message));
  $('lampStatus').onclick = async () => {
    try {
      const r = await sensor.lampStatus();
      log('info', `lamp: ${JSON.stringify(r.json)}`);
      const rgbw = String(r.json?.lamp_rgbw ?? '').split('-').map(Number);
      if (rgbw.length === 4) ['lr', 'lg', 'lb', 'lw'].forEach((id, i) => ($(id).value = rgbw[i]));
    } catch (e) { log('info', e.message); }
  };

  $('export').onclick = () => {
    const keys = [...new Set(history.flatMap((r) => Object.keys(r.values)))];
    const blob = new Blob([toCsv(history, keys)], { type: 'text/csv' });
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `airsafe-${new Date().toISOString().slice(0, 10)}.csv` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  $('clear').onclick = async () => {
    if (!history.length) return;
    if (!window.confirm('Delete all stored readings on this device?')) return;
    await clearReadings();
    history = [];
    renderHistory();
  };
  $('copyLog').onclick = () => navigator.clipboard?.writeText($('log').textContent);

  allReadings().then((rows) => {
    history = rows.sort((a, b) => a.t - b.t);
    if (history.length) renderReadings(history[history.length - 1]);
    renderHistory();
  }).catch((e) => log('info', `History unavailable: ${e.message}`));

  // Reconnect silently to a sensor this browser was already allowed to use.
  if (AirSafe.supported) sensor.reconnectKnown().catch((e) => log('info', `Auto-reconnect skipped: ${e.message}`));

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

init();
