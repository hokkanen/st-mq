import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Store } from '../src/storage/store.js';
import { Engine } from '../src/app/engine.js';
import { startMqtt } from '../src/acquisition/mqtt.js';
import { getChartData } from '../src/app/chart-data.js';
import { garageV2Fixture } from './helpers/garage-v2.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../src/main.js';
import { loadConfig } from '../src/app/config.js';
import { providerFixture } from '../scripts/lib/provider-fixture.js';
import { identityConnection, idleIdentityClient } from './helpers/identity-mqtt.js';
import { isolatedGarageAdapter } from './helpers/garage-mqtt.js';
import { committedWrites } from './helpers/committed-status.js';
import { equipmentConfiguration } from '../src/acquisition/equipment-config.js';

const MINUTE = 60_000, beginning = Date.parse('2026-09-08T09:00:00Z');

async function h66Fixture(t, { authority = true } = {}) {
  const store = new Store(':memory:'); let now = beginning, control = true;
  const config = { input: 'mqtt', settings: {}, deviceId: 'synthetic-h66', h66: { maxAgeMs: 5 * MINUTE, writeEnabled: false },
    connections: { mqtt: { address: 'mqtt://fixture.invalid' }, geoloc: { latitude: 60, longitude: 25 } } };
  const engine = new Engine({ store, config, clock: () => now });
  const client = new EventEmitter();
  client.subscribe = (topic, options, done) => done();
  client.publish = (topic, payload, options, done) => done();
  client.end = (force, options, done) => { client.emit('close'); done(); };
  const reader = await startMqtt({ engine, store, config, connect: () => client, canControl: () => control });
  engine.setH66(reader);
  t.after(() => store.close());
  client.emit('connect');
  for (const [register, value] of [['1A01', 1], ['1A07', 0], ['2201', 1]])
    client.emit('message', `synthetic-h66/HP/${register}`, Buffer.from(String(value)), {});
  return { store, reader, advance: ms => { now += ms; }, revoke: () => { control = authority; },
    chart: () => getChartData({ store, input: 'mqtt', view: 'home_power', startDate: '2026-09-08', endDate: '2026-09-08',
      now: beginning + 30 * MINUTE, points: 800 }) };
}

test('an orderly MQTT stop ends H66 state coverage at the stop instead of at the report deadline', async t => {
  const f = await h66Fixture(t);
  f.advance(MINUTE); await f.reader.close();
  const boundaries = f.store.observations().filter(row => row.source === 'husdata-h66' && row.value === null);
  for (const signal of ['compressor_active', 'dhw_routing', 'operating_mode'])
    assert.deepEqual(boundaries.find(row => row.signal === signal)?.quality, ['failed', 'mqtt-disconnected', 'missing'], signal);
  assert.equal(new Set(boundaries.map(row => row.signal)).size, boundaries.length, 'a stop is one transition per signal');
  const chart = f.chart();
  // The five-minute H66 freshness deadline would otherwise continue both rows
  // after the recorder could no longer observe a change.
  assert.deepEqual(chart.shading.compressorHome, [{ start: beginning, end: beginning + MINUTE, value: 1 }]);
  assert.deepEqual(chart.operatingModes, [{ start: beginning, end: beginning + MINUTE, value: 1 }]);
});

test('a stop after control authority was revoked records no H66 boundary for the new owner to contradict', async t => {
  const f = await h66Fixture(t, { authority: false });
  f.revoke(); f.advance(MINUTE); await f.reader.close();
  assert.deepEqual(f.store.observations().filter(row => row.source === 'husdata-h66' && row.value === null), []);
});

test('garage withdrawal records the disconnect boundary through the final writer without changing commands', async () => {
  const disconnected = garageV2Fixture(), stopped = garageV2Fixture();
  for (const f of [disconnected, stopped]) { f.update(); f.at(f.now() + 1000); }
  const commands = stopped.adapter.status().lastCommand, recorded = stopped.observations.length, withdrawn = [];
  disconnected.adapter.setConnected(false);
  stopped.adapter.withdraw('mqtt-disconnected', row => withdrawn.push(row));
  const boundary = rows => rows.filter(row => row.value === null)
    .map(({ signal, device, quality, sourceTime }) => ({ signal, device, quality, sourceTime })).sort((a, b) => a.signal.localeCompare(b.signal));
  assert.ok(withdrawn.length > 0);
  assert.deepEqual(boundary(withdrawn), boundary(disconnected.observations));
  assert.equal(stopped.observations.length, recorded, 'the ordinary acquisition writer is not used after reception stops');
  assert.deepEqual(stopped.adapter.status().lastCommand, commands);
  stopped.adapter.withdraw('mqtt-disconnected', row => withdrawn.push(row));
  assert.deepEqual(boundary(withdrawn), boundary(disconnected.observations), 'a repeated withdrawal adds nothing');
  await stopped.adapter.close(); await disconnected.adapter.close();
});

test('a recorded controller-phase end closes the request before its expiry and a later request starts anew', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  const phase = (offset, value, raw) => store.observation({ source: 'controller', device: 'mqtt', signal: 'controller_phase',
    value, unit: 'state', sourceTime: beginning + offset, receivedAt: beginning + offset, quality: ['requested'], raw });
  phase(0, 0, { phase: 'normal', expiresAt: beginning + 30 * MINUTE, verified: false });
  phase(3 * MINUTE, null, { phase: null, expiresAt: null, verified: false, reason: 'application-shutdown' });
  phase(10 * MINUTE, 0, { phase: 'normal', expiresAt: beginning + 40 * MINUTE, verified: false });
  const chart = getChartData({ store, input: 'mqtt', view: 'home_power', startDate: '2026-09-08', endDate: '2026-09-08',
    now: beginning + 20 * MINUTE, points: 800 });
  assert.deepEqual(chart.shading.controller_phase, [{ start: beginning, end: beginning + 3 * MINUTE, value: 0 },
    { start: beginning + 10 * MINUTE, end: beginning + 20 * MINUTE, value: 0 }]);
});

test('an application stop with other saves still queued records the H66 boundary', { timeout: 15_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-h66-stop-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let now = Date.parse('2026-09-07T12:00Z');
  const fixture = providerFixture(now), client = new EventEmitter();
  client.subscribe = (topic, options, done) => done();
  client.publish = (topic, payload, options, done) => done();
  client.end = (force, options, done) => { client.emit('close'); done(); };
  const config = { ...loadConfig({ XDG_CONFIG_HOME: directory, STMQ_PORT: '0', STMQ_DATA_DIR: directory }, directory),
    input: 'providers', deviceId: 'fixture-h66', connections: { ...fixture.connections, mqtt: { address: 'mqtt://fixture.invalid' } } };
  config.garage.adapter = isolatedGarageAdapter(); config.garage.sender = { stateTopic: '', commandTopic: '' };
  const app = await start({ config, clock: () => now, providerOptions: fixture.providerOptions,
    mqttOptions: { connect: (_address, options) => identityConnection(options) ? idleIdentityClient() : client } });
  try {
    client.connected = true; client.emit('connect');
    client.emit('message', 'fixture-h66/HP/1A01', Buffer.from('1'), {});
    await committedWrites(app.store);
    now += MINUTE;
  } finally { await app.close(); }
  const reopened = new Store(config.dbPath);
  try {
    // Startup and shutdown saves are still queued when MQTT closes; the
    // boundary must not inherit the acquisition cancellation that follows.
    const rows = reopened.observations({ signal: 'compressor_active' });
    assert.deepEqual(rows.map(row => row.value), [1, null]);
    assert.ok(rows[1].quality.includes('mqtt-disconnected'));
  } finally { reopened.close(); }
});

test('an application stop with other saves still queued records the door contact boundary', { timeout: 15_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-door-stop-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let now = Date.parse('2026-09-07T12:00Z');
  const fixture = providerFixture(now), client = new EventEmitter();
  client.subscribe = (topic, options, done) => done();
  client.publish = (topic, payload, options, done) => done();
  client.end = (force, options, done) => { client.emit('close'); done(); };
  const config = { ...loadConfig({ XDG_CONFIG_HOME: directory, STMQ_PORT: '0', STMQ_DATA_DIR: directory }, directory),
    input: 'providers', deviceId: 'fixture-h66', connections: { ...fixture.connections, mqtt: { address: 'mqtt://fixture.invalid' },
      equipment: equipmentConfiguration({ devices: [{ id: 'garage_door1', label: 'Invented door', area: 'garage', kind: 'door',
        connection: 'mqtt:invented/door' }] }) } };
  config.garage.adapter = isolatedGarageAdapter(); config.garage.sender = { stateTopic: '', commandTopic: '' };
  const app = await start({ config, clock: () => now, providerOptions: fixture.providerOptions,
    mqttOptions: { connect: (_address, options) => identityConnection(options) ? idleIdentityClient() : client } });
  try {
    client.connected = true; client.emit('connect');
    client.emit('message', 'invented/door', Buffer.from('open'), {});
    await committedWrites(app.store);
    now += MINUTE;
  } finally { await app.close(); }
  const reopened = new Store(config.dbPath);
  try {
    const rows = reopened.observations({ signal: 'garage_door1_open' });
    assert.deepEqual(rows.map(row => row.value), [1, null]);
    assert.ok(rows[1].quality.includes('mqtt-disconnected'));
  } finally { reopened.close(); }
});
