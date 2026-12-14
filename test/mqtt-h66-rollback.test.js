import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/storage/store.js';
import { Engine } from '../src/app/engine.js';
import { startMqtt } from '../src/acquisition/mqtt.js';
import { equipmentConfiguration } from '../src/acquisition/equipment-config.js';

const START = Date.parse('2026-09-07T12:00:00Z'), DEVICE = 'synthetic-h66';
const flush = () => new Promise(resolve => setImmediate(resolve));
async function fixture(t, store = new Store(':memory:'), { h66 = {}, ...options } = {}) {
  const client = new EventEmitter(); let now = START;
  client.subscribe = (_topic, _options, done) => done();
  client.stream = { write() { return true; } };
  client._writePacket = packet => { client.emit('packetsend', packet); client.stream.write(Buffer.from('synthetic MQTT packet')); };
  client._sendPacket = (packet, done) => { client._writePacket(packet); done(); };
  client.publish = (topic, payload, options, done) => client._sendPacket({ cmd: 'publish', topic, payload, qos: options.qos, retain: options.retain }, done);
  client.end = (_force, _options, done) => done();
  const config = { input: 'mqtt', deviceId: DEVICE, settings: {  },
    h66: { writeEnabled: true, readbackTimeoutMs: 1000, confirmationTimeoutMs: 1000, ...h66 }, garage: { enabled: false },
    connections: { mqtt: { address: 'mqtt://synthetic.invalid' }, equipment: equipmentConfiguration({ devices: [] }) } };
  const engine = new Engine({ store, config, clock: () => now });
  const diagnostics = [];
  const reader = await startMqtt({ engine, store, config, connect: () => client,
    reportStorageFailure: diagnostic => diagnostics.push(diagnostic), ...options });
  client.emit('connect');
  t.after(async () => { await reader.close({ restore: false }); await engine.garage.close({ restore: false });
    await engine.charging.close(); await engine.closeFireplace(); await engine.executor.close({ restore: false }); await store.close(); });
  return { engine, store, reader, client, diagnostics, at: at => { now = at; },
    send: (register, value, packet = {}) => client.emit('message', `${DEVICE}/HP/${register}`, Buffer.from(String(value)), packet) };
}

for (const outcome of ['confirmed', 'missing', 'authority-lost', 'revoked'])
  test(`MQTT shutdown preserves H66 restoration evidence when ${outcome}`, async t => {
    let authority = true;
    const f = await fixture(t, undefined, { canControl: () => authority });
    f.send('0212', 48);
    const override = f.reader.h66.writeSettings({ '0212': 45 });
    await flush(); f.send('0212', 45); await override;
    const packets = [];
    f.client.on('packetsend', ({ topic, payload }) => {
      packets.push({ topic, payload });
      if (topic === `${DEVICE}/HP/SET/0212`) queueMicrotask(() => {
        if (outcome === 'authority-lost') authority = false;
        if (outcome !== 'missing') f.send('0212', 48);
      });
    });
    await f.reader.close({ restore: outcome !== 'revoked' });
    await flush();
    const saved = f.store.getState(`h66:control:${DEVICE}`);
    const changed = packets.filter(packet => packet.topic === `${DEVICE}/HP/SET/0212`);
    assert.equal(changed.length, outcome === 'revoked' ? 0 : 1);
    if (outcome === 'confirmed') {
      assert.equal(f.reader.h66.status().readings['0212'].value, 48);
      assert.deepEqual(saved.obligations, {});
      const starts = f.store.observations({ signal: 'dhw_start_setting' });
      assert.equal(starts.at(-2).value, 48);
      assert.deepEqual([starts.at(-1).value, starts.at(-1).quality.includes('mqtt-disconnected')], [null, true],
        'the orderly stop then ends H66 coverage like a broker disconnection');
      assert.equal(f.store.events().filter(event => event.type === 'h66-shutdown-restoration-pending').length, 0);
    } else {
      assert.ok(saved.obligations['0212'], 'Unconfirmed restoration remains durable');
      if (outcome === 'missing')
        assert.equal(f.store.events().filter(event => event.type === 'h66-shutdown-restoration-pending').length, 1);
    }
    assert.deepEqual(f.diagnostics, [], 'Shutdown cancellation is not a diagnostic storage failure');
    const count = packets.length;
    f.client.emit('connect'); f.send('0212', 45); await flush();
    assert.equal(packets.length, count, 'Late callbacks cannot dispatch after shutdown');
    await assert.rejects(f.reader.h66.writeSettings({ '0212': 44 }), { code: 'H66_CLOSED' });
  });

test('MQTT shutdown waits for the restoration readback COMMIT before closing acquisition', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-h66-shutdown-'));
  const f = await fixture(t, new Store(join(directory, 'recording.sqlite')),
    { h66: { readbackTimeoutMs: 10_000, confirmationTimeoutMs: 30_000 } });
  let release;
  t.signal.addEventListener('abort', () => release?.(), { once: true });
  t.after(() => { release?.(); rmSync(directory, { recursive: true, force: true }); });
  await f.store.startWriter();
  f.send('0212', 48); await f.store.runWrite(() => {});
  f.client.on('packetsend', ({ topic, payload }) => {
    if (topic === `${DEVICE}/HP/SET/0212` && payload === '45') queueMicrotask(() => f.send('0212', 45));
  });
  await f.reader.h66.writeSettings({ '0212': 45 });
  let received = false, entered;
  const held = new Promise(resolve => { entered = resolve; });
  const resumed = new Promise(resolve => { release = resolve; });
  const request = f.store.writer.request.bind(f.store.writer);
  f.store.writer.request = async (operation, args) => {
    if (operation === 'commit' && received) {
      received = false; entered(); await resumed;
    }
    return request(operation, args);
  };
  f.client.on('packetsend', ({ topic }) => {
    if (topic === `${DEVICE}/HP/SET/0212`) queueMicrotask(() => { received = true; f.send('0212', 48); });
  });
  let closed = false;
  const closing = f.reader.close().then(() => { closed = true; });
  try {
    await Promise.race([held, closing.then(() => { throw new Error('Acquisition closed before the readback reached COMMIT'); })]);
    assert.equal(closed, false, 'Received readback alone cannot finish shutdown');
    assert.ok(f.store.getState(`h66:control:${DEVICE}`).obligations['0212']);
  } finally { release(); }
  await closing;
  assert.deepEqual(f.store.getState(`h66:control:${DEVICE}`).obligations, {});
  assert.deepEqual(f.store.observations({ signal: 'dhw_start_setting' }).slice(-2).map(row => row.value), [48, null],
    'the committed readback precedes the orderly-stop boundary');
  assert.deepEqual(f.diagnostics, []);
});

for (const outcome of ['commit', 'rollback']) test(`H66 disconnect withdraws held readings through worker ${outcome}`, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-h66-worker-withdrawal-'));
  const f = await fixture(t, new Store(join(directory, 'recording.sqlite')));
  let release;
  // Release before closing reader/Store, including after a failing assertion.
  t.signal.addEventListener('abort', () => release?.(), { once: true });
  t.after(() => { release?.(); rmSync(directory, { recursive: true, force: true }); });
  await f.store.runWrite(() => {}); await f.store.startWriter();
  f.send('1A01', 0); await f.store.runWrite(() => {});
  let entered;
  const held = new Promise(resolve => { entered = resolve; });
  const resumed = new Promise(resolve => { release = resolve; });
  const request = f.store.writer.request.bind(f.store.writer);
  let intercepted = false;
  f.store.writer.request = async (operation, args) => {
    if (operation === 'commit' && !intercepted) {
      intercepted = true; entered(); await resumed;
      if (outcome === 'rollback') throw Object.assign(new Error('Synthetic H66 COMMIT failure'), { code: 'ERR_SQLITE_ERROR', errcode: 10 });
    }
    return request(operation, args);
  };
  f.at(START + 1000); f.send('1A01', 1); await held;
  f.at(START + 2000); f.client.emit('offline');
  const unavailable = () => {
    assert.equal(f.engine.latest.compressor_active.value, null);
    assert.equal(f.engine.latest.compressor_active.receivedAt, START + 2000);
    assert(f.engine.latest.compressor_active.quality.includes('mqtt-disconnected'));
    assert.equal(f.reader.h66.status().connected, false);
  };
  try { unavailable(); } finally { release(); }
  await f.store.whenWritesSettled(); unavailable();
  await f.store.runWrite(() => {}); unavailable();
});
function failCommit(store) {
  const transaction = store.transaction.bind(store); let armed = true;
  store.transaction = action => armed ? transaction(() => { armed = false; action(); throw new Error('synthetic commit failure'); }) : transaction(action);
}

test('failed H66 delivery rewinds durable rows, held state, compressor transition and duplicate admission', async t => {
  const f = await fixture(t); f.send('1A01', 0, { qos: 1, messageId: 10 });
  const before = f.engine.ingestionCheckpoint(), count = f.store.observations().length;
  f.at(START + 1000); failCommit(f.store);
  const packet = { qos: 1, messageId: 11, dup: true };
  f.send('1A01', 1, packet);
  assert.deepEqual(f.engine.ingestionCheckpoint(), before);
  assert.equal(f.store.observations().length, count);
  assert.deepEqual(f.reader.h66.status().compressorState, { value: 0, since: START, transitionObserved: false });
  f.send('1A01', 1, packet);
  assert.deepEqual(f.reader.h66.status().compressorState, { value: 1, since: START + 1000, transitionObserved: true });
  assert.equal(f.engine.latest.compressor_active.value, 1);
  const acceptedAt = f.reader.h66.status().readings['1A01'].receivedAt;
  f.at(START + 2000); f.send('1A01', 1, packet);
  assert.equal(f.reader.h66.status().readings['1A01'].receivedAt, acceptedAt, 'successful duplicate cannot refresh evidence');
});

test('H66 readback confirms only after durable commit and rollback retains physical obligation identity', async t => {
  const f = await fixture(t);
  f.send('0203', 20, { qos: 1, messageId: 20 });
  f.at(START + 1000);
  const pending = f.reader.h66.writeSettings({ '0203': 21 }); let confirmed = false;
  pending.then(() => { confirmed = true; }); await flush();
  const before = f.reader.h66.ingestionCheckpoint(), packet = { qos: 1, messageId: 21, dup: true };
  failCommit(f.store); f.send('0203', 21, packet); await flush();
  assert.equal(confirmed, false);
  assert.equal(f.reader.h66.status().readings['0203'].value, 20);
  assert.equal(f.reader.h66.ingestionCheckpoint().state.obligations['0203'], before.state.obligations['0203']);
  f.send('0203', 21, packet); await pending;
  assert.equal(confirmed, true);
  assert.equal(f.reader.h66.status().readings['0203'].value, 21);
  const committed = f.reader.h66.ingestionCheckpoint(), saved = f.store.getState(`h66:control:${DEVICE}`);
  f.at(START + 2000); failCommit(f.store); const external = { qos: 1, messageId: 22, dup: true };
  f.send('0203', 22, external);
  assert.equal(f.reader.h66.ingestionCheckpoint().state.obligations['0203'], committed.state.obligations['0203']);
  assert.deepEqual(f.store.getState(`h66:control:${DEVICE}`), saved);
  assert.equal(f.reader.h66.status().readings['0203'].value, 21);
  f.send('0203', 22, external);
  assert.equal(f.reader.h66.status().readings['0203'].value, 22);
  assert.equal(f.reader.h66.status().obligations['0203'], undefined, 'committed external change preserves the owner setting');
});

test('a permanent native edit waits for committed readback without acquiring restoration ownership', async t => {
  const f = await fixture(t);
  f.send('0203', 20, { qos: 1, messageId: 30 });
  f.at(START + 1000);
  const pending = f.reader.h66.setSetting({ register: '0203', value: 21 }); let confirmed = false;
  pending.then(() => { confirmed = true; }); await flush();
  assert.deepEqual(f.reader.h66.status().obligations, {});
  failCommit(f.store);
  const packet = { qos: 1, messageId: 31, dup: true };
  f.send('0203', 21, packet); await flush();
  assert.equal(confirmed, false);
  assert.equal(f.reader.h66.status().readings['0203'].value, 20);
  assert.equal(f.reader.h66.status().lastManual.status, 'pending');
  f.send('0203', 21, packet); await pending;
  assert.equal(confirmed, true);
  assert.equal(f.reader.h66.status().lastManual.readback, 21);
  assert.deepEqual(f.reader.h66.status().obligations, {});
});
