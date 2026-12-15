// Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  xor, buildFrame, chunk, parseFrame, isRejection, FrameAssembler, parseLive, band,
} from '../web/js/protocol.js';

test('xor is its own inverse', () => {
  const s = 'get_live|0|';
  assert.notEqual(xor(s), s);
  assert.equal(xor(xor(s)), s);
});

test('getter frames match the vendor app', () => {
  assert.equal(buildFrame('get_config', null, false), 'STX|get_config|0||XTS');
  assert.equal(buildFrame('get_live', null, true), 'STX|' + xor('get_live|0|') + '|XTS');
});

test('set_live frame carries the JSON length', () => {
  assert.equal(buildFrame('set_live', { live: true }, false), 'STX|set_live|13|{"live":true}|XTS');
  assert.equal(buildFrame('set_live', { live: false }, false), 'STX|set_live|14|{"live":false}|XTS');
  assert.equal(buildFrame('set_lamp', { lamp: '0-0-0-0' }, false), 'STX|set_lamp|18|{"lamp":"0-0-0-0"}|XTS');
});

test('chunks are at most 20 bytes, rejoin exactly and never empty', () => {
  const f = buildFrame('set_live', { live: true }, true);
  const parts = chunk(f);
  assert.ok(parts.every((p) => p.length > 0 && p.length <= 20));
  assert.equal(Buffer.concat(parts.map((p) => Buffer.from(p))).toString('latin1'), f);
  assert.equal(chunk('x'.repeat(40)).length, 2);
});

test('encrypted reply is decrypted and split', () => {
  const body = '{"timestamp":"2026-12-14T18:00:00Z","measures":[{"sensor":"pm2_5","value":"7.5"},{"sensor":"hygro","value":"48"}]}';
  const raw = 'STX|' + xor(`get_live|${body.length}|${body}`) + '|XTS';
  const r = parseFrame(raw, true);
  assert.equal(r.command, 'get_live');
  assert.deepEqual(parseLive(r.json).values, { pm2_5: 7.5, hygro: 48 });
});

test('plain reply parses', () => {
  const r = parseFrame('STX|set_live|13|{"code":"Ok"}|XTS', false);
  assert.equal(r.command, 'set_live');
  assert.equal(r.json.code, 'Ok');
});

test('rejections are detected and not decrypted', () => {
  const raw = 'STX||00040|{"status":false,"code":"Invalid Packet"}|XTS';
  assert.ok(isRejection(raw));
  assert.equal(parseFrame(raw, true).json.code, 'Invalid Packet');
});

test('assembler joins notification chunks', () => {
  const a = new FrameAssembler();
  const f = 'STX|set_live|13|{"code":"Ok"}|XTS';
  const parts = chunk(f);
  const results = parts.map((p) => a.push(p));
  assert.deepEqual(results.slice(0, -1), parts.slice(0, -1).map(() => null));
  assert.equal(results.at(-1), f);
});

test('parseLive skips bad values and tolerates empty bodies', () => {
  assert.equal(parseLive({}), null);
  const v = parseLive({ measures: [{ sensor: 'co', value: 'NaN' }, { sensor: 'co2', value: '612' }, {}] });
  assert.deepEqual(v.values, { co2: 612 });
});

test('bands', () => {
  assert.equal(band('pm2_5', 10), 'good');
  assert.equal(band('pm2_5', 20), 'fair');
  assert.equal(band('pm2_5', 60), 'poor');
  assert.equal(band('hygro', 45), 'good');
  assert.equal(band('hygro', 65), 'poor');
  assert.equal(band('temp', 21), null);
});

test('frames with trailing NUL or newline complete', () => {
  const a = new FrameAssembler();
  assert.equal(a.push(new TextEncoder().encode('STX|set_live|13|{"code":"Ok"}|XTS\0')), 'STX|set_live|13|{"code":"Ok"}|XTS');
  const b = new FrameAssembler();
  assert.equal(b.push(new TextEncoder().encode('STX|x|0||XTS\r\n')), 'STX|x|0||XTS');
});

test('salvageLive recovers readings around bytes lost in transit', async () => {
  const { salvageLive } = await import('../web/js/protocol.js');
  // Shape and value types as sent by a real sensor (numbers, not strings).
  const body = '{"device_id":"1","owner":"2","on_demand_tag":"-","timestamp":"2000-01-01T00:03:26Z","measures":['
    + [['co2', 1028], ['temp2', 42.7], ['hygro', 59], ['atm', 990], ['temp', 22.7], ['pm1', 2], ['pm2_5', 3], ['pm10', 10], ['light', 5], ['wifi', 8], ['battery', 4.19], ['voc', 0]]
      .map(([k, v]) => `{"sensor":"${k}","value":${v}}`).join(',')
    + '],"alarms":[]}';
  const intact = 'STX|' + xor(`get_live|${body.length}|${body}`) + '|XTS';
  // Drop 7 bytes inside "light", as the sensor's bridge sometimes does.
  const a = intact.indexOf(xor(`get_live|${body.length}|${body}`).slice(body.indexOf('"light"') + 20, body.indexOf('"light"') + 27));
  const damaged = intact.slice(0, a) + intact.slice(a + 7);
  const r = parseFrame(damaged, true);
  assert.equal(parseLive(r.json), null);
  const s = salvageLive(damaged, true);
  assert.equal(s.values.pm2_5, 3);
  assert.equal(s.values.co2, 1028);
  assert.equal(s.values.battery, 4.19);
  assert.equal(s.values.wifi, 8);
  assert.equal(s.values.light, undefined);
  assert.equal(s.timestamp, '2000-01-01T00:03:26Z');
});

test('salvageLive keeps a reading whose opening brace was lost (seen on a real sensor)', async () => {
  const { salvageLive } = await import('../web/js/protocol.js');
  const body = '{"timestamp":"2026-12-15T20:00:04Z","measures":[{"sensor":"light","value":0},{"sensor":"wifi","value":8},'
    + '{"sensor":"battery","value":4.17},{"sensor":"led_punctual","value":0}],"alarms":[]}';
  const plain = `get_live|${body.length}|${body}`;
  // Lose 5 bytes from inside the "wifi" pair through the "{" of "battery": the stream shifts and that brace is gone.
  const cut = plain.indexOf('"wifi"') + 3;
  const enc = xor(plain);
  const damaged = 'STX|' + enc.slice(0, cut) + enc.slice(plain.indexOf('{"sensor":"battery"') + 1) + '|XTS';
  const s = salvageLive(damaged, true);
  assert.equal(s.values.battery, 4.17);
  assert.equal(s.values.light, 0);
  assert.equal(s.values.wifi, undefined);
});

test('parseLive accepts numeric values', () => {
  assert.deepEqual(parseLive({ measures: [{ sensor: 'pm2_5', value: 3 }] }).values, { pm2_5: 3 });
});
