import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../src/main.js';
import { loadConfig } from '../src/app/config.js';
import { Store } from '../src/storage/store.js';
import { verifyJournal } from '../src/storage/journal.js';
import { isolatedGarageAdapter } from './helpers/garage-mqtt.js';

const until = async (check, message) => {
  const deadline = performance.now() + 15_000;
  while (!check()) {
    assert.ok(performance.now() < deadline, message);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

async function setup(t, { options = {}, ...overrides } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-writer-recovery-')), path = join(directory, 'options.json');
  writeFileSync(path, JSON.stringify({ equipment: { devices: [] },
    garage: { adapter: isolatedGarageAdapter(), sender: { stateTopic: '', commandTopic: '' } }, teslamate: { enabled: false }, ...options }));
  const config = loadConfig({ STMQ_CONFIG: path, STMQ_DATA_DIR: directory, STMQ_PORT: '0' }, directory);
  const app = await start({ config, installSignalHandlers: false, providerOptions: { automatic: false },
    storageRecoveryWaitsMs: [1, 20, 40], ...overrides });
  t.after(async () => { // Closing with a dead writer reports its unsaved cleanup.
    try { await app.close(); } catch { assert.equal(app.store.canDispatch(), false); } finally { rmSync(directory, { recursive: true, force: true }); } });
  await until(() => !app.store.writeQueueStatus().pending, 'Startup writes did not finish');
  return { app, store: app.store, config };
}
const kill = store => store.writer.worker.terminate();
const count = (store, type) => store.db.prepare('SELECT count(*) n FROM events WHERE type=?').get(type).n;
const recovered = (app, old) => until(() => app.engine !== old && app.store.canDispatch()
  && count(app.store, 'storage-writer-recovered') > 0 && app.webAccess && !app.store.writePending, 'Recovery did not finish');

test('an idle writer death stops the old controller before one replacement and rebuilds it from disk', async t => {
  const { app, store } = await setup(t), old = app.engine, writer = store.writer;
  const recover = store._recoverWriter.bind(store), seen = [];
  t.mock.method(store, '_recoverWriter', async (...args) => {
    seen.push({ exited: writer.terminated, suspended: old.suspended, dispatch: store.canDispatch() });
    return recover(...args);
  });
  old.applied = { phase: 'reduction', at: 1, verified: false };
  await store.runWrite(() => store.setState('durable-before', true));
  await kill(store); await recovered(app, old);
  assert.deepEqual(seen, [{ exited: true, suspended: true, dispatch: false }]);
  assert.notEqual(store.writer, writer);
  assert.notEqual(app.engine.applied.phase, 'reduction', 'RAM that was never saved does not survive');
  assert.equal(store.getState('durable-before'), true);
  await store.runWrite(() => store.setState('after', true));
  assert.equal(store.getState('after'), true);
  assert.equal(count(store, 'storage-writer-recovered'), 1);
  assert.doesNotThrow(() => verifyJournal(store.db));
});

for (const committed of [true, false])
test(`a writer death during COMMIT reports the ${committed ? 'saved' : 'unsaved'} result from disk and never replays it`, async t => {
  const { app, store } = await setup(t), old = app.engine, writer = store.writer, request = writer.request.bind(writer);
  let calls = 0, effects = 0, rollbacks = 0;
  writer.request = async (operation, ...args) => {
    if (operation !== 'commit' || !calls) return request(operation, ...args);
    if (committed) await request(operation, ...args);
    await writer.worker.terminate();
    throw writer.failed;
  };
  const save = store.runWrite(() => {
    calls++; store.event('synthetic-save', {}, 1);
    store.afterCommit(() => effects++); store.afterRollback(() => rollbacks++);
    return 'saved';
  }).catch(error => error);
  if (committed) assert.equal(await save, 'saved');
  else {
    const error = await save;
    assert.equal(error.code, 'STORAGE_WRITER_UNAVAILABLE');
    assert.equal(error.durability, undefined, 'the disk proved that nothing was saved');
  }
  await recovered(app, old);
  assert.deepEqual([calls, effects, rollbacks], [1, committed ? 1 : 0, committed ? 0 : 1]);
  assert.equal(count(store, 'synthetic-save'), committed ? 1 : 0);
});

test('an unreadable result after a lost COMMIT is reported as unknown', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-writer-unknown-'));
  const store = new Store(join(directory, 'synthetic.sqlite'));
  t.after(async () => { await store.close().catch(() => {}); rmSync(directory, { recursive: true, force: true }); });
  await store.startWriter();
  const writer = store.writer, request = writer.request.bind(writer);
  writer.request = async (operation, ...args) => {
    if (operation !== 'commit') return request(operation, ...args);
    await writer.worker.terminate(); throw writer.failed;
  };
  t.mock.method(store, 'checkpointAt', () => { throw new Error('Synthetic read failure'); });
  await assert.rejects(store.runWrite(() => store.event('synthetic-save', {}, 1)), { durability: 'unknown' });
  assert.equal(store.canDispatch(), false);
});

test('repeated writer deaths stop after three attempts and keep the fence', async t => {
  const { app, store, config } = await setup(t);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const old = app.engine;
    await kill(store);
    await until(() => app.engine !== old && count(store, 'storage-writer-recovered') === attempt && store.canDispatch(), `Attempt ${attempt}`);
  }
  const last = app.engine, recover = t.mock.method(store, '_recoverWriter', () => assert.fail('A fourth attempt started'));
  await kill(store);
  const headers = config.token ? { Authorization: `Bearer ${config.token}` } : {};
  const get = async path => (await fetch(`http://127.0.0.1:${app.server.address().port}${path}`, { headers })).json();
  // A controller that never completed its first update has no status to show;
  // the same reason then replaces it.
  let reason, status;
  const deadline = performance.now() + 15_000;
  do {
    assert.ok(performance.now() < deadline, 'The final fence was not reported');
    status = await get('/api/status');
    reason = status.settingsReload?.available === false && !status.settingsReload.busy ? status.settingsReload.reason : status.error;
  } while (!/could not be recovered.*restart the application/.test(reason));
  assert.equal((await get('/api/recording-health')).recording.writer.state, 'unavailable');
  assert.equal(recover.mock.callCount(), 0);
  assert.equal(app.engine, last); assert.equal(last.suspended, true); assert.equal(store.canDispatch(), false);
  await assert.rejects(store.runWrite(() => assert.fail('A fenced save ran')), { code: 'STORAGE_WRITER_FAILED' });
});

test('a rebuilt controller without a first update still reports why control stopped', async t => {
  const { app, store, config } = await setup(t, { storageRecoveryWaitsMs: [1] }), old = app.engine;
  t.mock.method(Object.getPrototypeOf(old), 'update', async () => { await kill(store); throw Object.assign(new Error('Writer lost'), { code: 'STORAGE_WRITER_FAILED' }); });
  await kill(store);
  await until(() => app.engine !== old && store.writerFailed, 'The second loss was not noticed');
  assert.equal(app.engine.latestStatus ?? app.engine.committedStatus ?? null, null);
  const headers = config.token ? { Authorization: `Bearer ${config.token}` } : {}, deadline = performance.now() + 10_000;
  let error;
  do {
    assert.ok(performance.now() < deadline, `Unexplained reply: ${error}`);
    ({ error } = await (await fetch(`http://127.0.0.1:${app.server.address().port}/api/status`, { headers })).json());
  } while (!/could not be recovered.*restart the application/.test(error));
});

test('a failed replacement is retried and then succeeds', async t => {
  const { app, store } = await setup(t), old = app.engine, recover = store._recoverWriter.bind(store);
  let calls = 0;
  t.mock.method(store, '_recoverWriter', (...args) => ++calls === 1 ? Promise.resolve(false) : recover(...args));
  await kill(store); await recovered(app, old);
  assert.equal(calls, 2);
  assert.equal(count(store, 'storage-writer-recovered'), 1);
});

for (const reason of ['shutdown', 'withdrawn control'])
test(`${reason} during recovery publishes no replacement controller`, async t => {
  const { app, store } = await setup(t), old = app.engine, recover = store._recoverWriter.bind(store);
  let entered, release;
  const inside = new Promise(resolve => { entered = resolve; }), held = new Promise(resolve => { release = resolve; });
  t.mock.method(store, '_recoverWriter', async (...args) => { entered(); await held; return recover(...args); });
  await kill(store); await inside;
  const path = store.path, stopping = reason === 'shutdown' ? app.close() : app.revokeControl();
  release(); await stopping.catch(() => {}); await app.close().catch(() => {});
  assert.equal(app.engine, old); assert.equal(old.suspended, true);
  const reopened = new Store(path);
  try {
    assert.equal(count(reopened, 'storage-writer-recovered'), 0);
    reopened.setState('single-writer', true);
    assert.doesNotThrow(() => verifyJournal(reopened.db));
  } finally { reopened.close(); }
});

test('recovery reconnects equipment once, keeps a saved restoration duty and ignores the old connection', async t => {
  const clients = [];
  const connect = (address, options) => {
    const client = Object.assign(new EventEmitter(), { options, connected: true, ended: 0 });
    client.subscribe = (topic, settings, done) => done(); client.publish = (topic, payload, settings, done) => done?.();
    client.end = (force, settings, done) => { client.ended++; done(); };
    if (!options?.clientId?.startsWith('stmq-identity-')) clients.push(client);
    return client;
  };
  const { app, store } = await setup(t, { mqttOptions: { connect }, options: { controller: { input: 'providers' },
    mqtt: { address: 'mqtt://broker.invalid' }, equipment: { devices: [{ id: 'indoor', kind: 'temperature', connection: 'mqtt:invented/indoor' }] } } });
  const duty = { version: 2, targetBindings: { tariff: { identity: 'a'.repeat(64), generation: 'synthetic' } }, phase: 'normal', pulseUntil: 0, expiresAt: null, legacyOutstanding: true,
    requested: null, acknowledgedAt: null, lastResult: null };
  await store.runWrite(() => store.setState('executor:home', duty));
  const old = app.engine, connection = clients[0];
  await kill(store); await recovered(app, old);
  assert.equal(clients.length, 2); assert.equal(connection.ended, 1); assert.equal(clients[1].ended, 0);
  assert.equal(app.engine.executor.status().restorationPending, true);
  assert.equal(store.getState('executor:home').legacyOutstanding, true);
  connection.emit('message', 'invented/indoor', Buffer.from(JSON.stringify({ value: 29, timestamp: Date.now() })), { retain: false });
  assert.equal(app.engine.latest.indoor_temperature, undefined);
});
