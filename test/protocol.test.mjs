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
