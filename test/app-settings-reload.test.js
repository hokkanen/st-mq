import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../src/main.js';
import { loadConfig } from '../src/app/config.js';
import { weatherAcquisitionIdentity } from '../src/acquisition/weather-identity.js';
import { isolatedGarageAdapter } from './helpers/garage-mqtt.js';
import { runtimeLog } from '../src/app/runtime-log.js';

async function saved(store) {
  const until = performance.now() + 3000;
  while (store.writeQueueStatus().pending) {
    assert.ok(performance.now() < until, 'Pending acquisition did not finish');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function setup(t, options = {}, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-settings-reload-'));
  const path = join(directory, 'options.json');
  // Keep current equipment/H66 reload fixtures independent of the public equipment
  // catalogue and garage adapter; those routes have their own integration tests.
  const write = value => writeFileSync(path, JSON.stringify({ equipment: { devices: [] },
    garage: { adapter: isolatedGarageAdapter(), sender: { stateTopic: '', commandTopic: '' } },
    teslamate: { enabled: false }, ...value }));
  write(options);
  const config = loadConfig({ STMQ_CONFIG: path, STMQ_DATA_DIR: directory, STMQ_PORT: '0' }, directory);
  // MQTT fixtures exercise reload and subscriptions without polling public providers.
  const app = await start({ config, providerOptions: { automatic: false }, ...overrides });
  t.after(async () => { try { await app.close(); } finally { rmSync(directory, { recursive: true, force: true }); } });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const headers = { 'Content-Type': 'application/json', ...(config.token ? { Authorization: `Bearer ${config.token}` } : {}) };
  const preview = (args = {}) => fetch(`${base}/api/settings/preview`, { method: 'POST', headers, body: '{}', ...args });
  const post = async (args = {}) => {
    if (Object.keys(args).length) return fetch(`${base}/api/settings/reload`, { method: 'POST', headers, body: '{}', ...args });
    const reviewed = await preview();
    if (!reviewed.ok) return reviewed;
    const { reviewId } = await reviewed.json();
    return fetch(`${base}/api/settings/reload`, { method: 'POST', headers, body: JSON.stringify({ reviewId }) });
  };
  return { app, config, path, write, base, headers, post, preview };
}

test('configuration review rejects mqtt input and retains the running settings and saved state', async t => {
  const { app, write, preview, post } = await setup(t);
  const config = app.engine.config;
  const savedSettings = app.store.getState('settings:simulated');
  write({ controller: { input: 'mqtt' } });
  const response = await preview();
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /Retired controller.input.*mqtt.*providers/);
  assert.equal((await post()).status, 400);
  assert.equal(app.engine.config, config);
  assert.deepEqual(app.store.getState('settings:simulated'), savedSettings);
});

test('reviewed log detail changes apply and invalid replacements retain the active level', async t => {
  const { app, write, post, preview } = await setup(t);
  const rows = [], original = console.log;
  console.log = value => { try { rows.push(JSON.parse(value)); } catch {} };
  try {
    runtimeLog.debug({ event: 'fixture-log-check' });
    assert.equal(rows.length, 0);
    write({ controller: { log_level: 'debug' } });
    const review = await (await preview()).json();
    assert.deepEqual(review.restartRequired, []);
    assert.ok(review.changes.some(row => row.path === 'controller.log_level' && row.after === 'debug'));
    assert.equal((await post()).status, 200);
    assert.equal(app.engine.config.logLevel, 'debug');
    runtimeLog.debug({ event: 'fixture-log-check' });
    assert.equal(rows.filter(row => row.event === 'fixture-log-check').length, 1);
    write({ controller: { log_level: 'invalid' } });
    assert.equal((await preview()).status, 400);
    assert.equal(app.engine.config.logLevel, 'debug');
    write({ controller: { log_level: 'info' } });
    assert.equal((await post()).status, 200);
    runtimeLog.debug({ event: 'fixture-log-check' });
    assert.equal(rows.filter(row => row.event === 'fixture-log-check').length, 1);
  } finally { console.log = original; runtimeLog.setLevel('info'); }
});

test('reload applies disk settings, rates and recording while preserving temporary controls and the listener', async t => {
  let now = Date.parse('2026-09-08T12:00Z');
  const { app, config, path, write, base, post } = await setup(t, {}, { clock: () => now });
  const port = app.server.address().port, oldEngine = app.engine;
  const listeners = process.listenerCount('SIGTERM');
  app.engine.setTemporary({ awayUntil: new Date(now + 2 * 3600_000).toISOString(), pauseUntil: new Date(now + 3600_000).toISOString() });
  const before = app.engine.status();
  now += 60_000;
  const options = { controller: { max_drop_c: 0.6, heat_pump_compressor_kw: 4 },
    electricity: { margin_ct_per_kwh_ex_vat: 0.8 }, recording: { annual_budget_gb: 4 } };
  write(options);
  const original = readFileSync(path, 'utf8');
  const response = await post();
  assert.equal(response.status, 200);
  const status = await response.json();
  assert.equal(status.automation.home.enabled, false);
  assert.equal(status.settings.comfort.maxDropC, 0.6);
  assert.equal(status.learning.parameters.heatPumpCompressorKw, 4);
  assert.equal(Object.hasOwn(app.engine.recorder.config, 'maxIntervalMs'), false);
  assert.equal(app.engine.recorder.config.annualBudgetBytes, 4_000_000_000);
  assert.equal(status.contract.periods.at(-1).marginCtPerKwh, 0.8);
  assert.equal(status.contract.periods[0].marginCtPerKwh, config.priceSettings.marginCtPerKwh);
  assert.deepEqual(status.settings.occupancy, before.settings.occupancy);
  assert.deepEqual(status.override, before.override);
  assert.equal(status.settingsReload.available, true);
  assert.equal(status.settingsReload.busy, false);
  assert.notEqual(app.engine, oldEngine);
  assert.equal(oldEngine.executor.closed, true);
  assert.equal(app.server.address().port, port);
  assert.equal(process.listenerCount('SIGTERM'), listeners);
  assert.equal(readFileSync(path, 'utf8'), original);
  assert.equal((await (await fetch(`${base}/api/status`)).json()).automation.home.enabled, false);
  assert.equal(app.store.events().filter(event => event.type === 'settings-reloaded').length, 1);
});

test('reload validates authentication, JSON and startup settings before touching runtime; parse failures are private', async t => {
  const options = { controller: { web_token: 'synthetic-access-token-at-least-24' } };
  const { app, path, write, post, headers } = await setup(t, options);
  const engine = app.engine;
  assert.equal((await post({ headers: {} })).status, 401);
  assert.equal((await post({ headers: { ...headers, Origin: 'https://untrusted.invalid' } })).status, 403);
  assert.equal((await post({ headers: { Authorization: headers.Authorization } })).status, 400);
  assert.equal((await post({ body: '{"mode":"active"}' })).status, 400);
  write({ controller: { ...options.controller, input: 'offline',  } });
  let response = await post();
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /Restart/);
  assert.equal(app.engine, engine);
  assert.equal(engine.executor.closed, false);
  writeFileSync(path, '{"private":"synthetic-secret-value" BROKEN');
  response = await post();
  assert.equal(response.status, 400);
  const failure = await response.json();
  assert.match(failure.error, /read or validated/);
  assert.doesNotMatch(JSON.stringify({ failure, events: app.store.events() }), /synthetic-secret-value|options\.json/);
  assert.equal(app.engine, engine);
});

test('admin preview validates and conceals private source values without applying or reconnecting', async t => {
  const { app, write, preview, headers, base } = await setup(t, { controller: { web_token: 'synthetic-admin-review-password',
    web_family_token: 'synthetic-family-review-password' } });
  const engine = app.engine, events = app.store.events();
  write({ controller: { web_token: 'synthetic-admin-review-password', web_family_token: 'synthetic-family-review-password', max_drop_c: 0.75 },
    garage: { protection: { pipeWallMm: 1.2 } }, mqtt: { pw: 'synthetic-personal-broker-password', address: 'mqtt://synthetic-private-host.invalid' },
    geoloc: { latitude: '61.23456789', longitude: '26.98765432' },
    teslamate: { enabled: false, carId: 'synthetic-private-vehicle' } });
  const response = await preview();
  assert.equal(response.status, 200);
  const review = await response.json();
  assert.equal(review.valid, true);
  assert.equal(review.canApply, true);
  assert.equal(review.imported, false);
  assert.deepEqual(review.restartRequired, []);
  assert.deepEqual(review.changes.find(row => row.path === 'controller.max_drop_c'),
    { path: 'controller.max_drop_c', before: 0.5, after: 0.75, redacted: false });
  assert.equal(review.changes.find(row => row.path === 'garage.protection.pipeWallMm').after, 1.2);
  for (const path of ['mqtt.pw', 'mqtt.address', 'geoloc.latitude', 'geoloc.longitude', 'teslamate.carId']) {
    const row = review.changes.find(row => row.path === path);
    assert.equal(row.redacted, true, path);
    assert.equal(row.after, '[redacted]', path);
  }
  assert.doesNotMatch(JSON.stringify(review), /61\.23456789|26\.98765432|synthetic-personal|synthetic-private/);
  assert.equal(app.engine, engine);
  assert.equal(engine.executor.closed, false);
  assert.deepEqual(app.store.events(), events);
  assert.equal((await preview({ headers: { ...headers, Authorization: 'Bearer synthetic-family-review-password' } })).status, 403);
  assert.equal((await fetch(`${base}/api/settings/reload`, { method: 'POST', headers, body: '{}' })).status, 400);
  assert.equal((await fetch(`${base}/api/settings/reload`, { method: 'POST', headers,
    body: JSON.stringify({ reviewId: '00000000-0000-4000-8000-000000000000' }) })).status, 409);
  assert.deepEqual(app.store.events(), events);
});

test('preview reports startup changes and private validation errors before any restoration', async t => {
  const { app, write, preview, path } = await setup(t);
  let restorations = 0;
  app.engine.executor.restore = async () => { restorations++; return {}; };
  write({ controller: { input: 'offline' } });
  let response = await preview();
  const review = await response.json();
  assert.equal(review.valid, true);
  assert.equal(review.canApply, false);
  assert.ok(review.restartRequired.includes('input'));
  for (const candidate of [{ controller: { max_drop_c: 20 } },
    { controller: { web_family_token: 'synthetic-family-with-no-admin' } },
    { mqtt: { ['synthetic-private-name\nconfidential']: null } }]) {
    write(candidate);
    response = await preview();
    assert.equal(response.status, 400);
    assert.doesNotMatch(await response.text(), /synthetic-private-name|confidential|synthetic-family-with-no-admin/);
  }
  writeFileSync(path, '{"synthetic-private-fragment":BROKEN');
  response = await preview();
  assert.equal(response.status, 400);
  assert.doesNotMatch(await response.text(), /synthetic-private-fragment/);
  assert.equal(restorations, 0);
});

test('reviewed apply rejects changes on disk and baseline replacements before restoration', async t => {
  const { app, write, preview, headers, base } = await setup(t);
  const apply = reviewId => fetch(`${base}/api/settings/reload`, { method: 'POST', headers, body: JSON.stringify({ reviewId }) });
  write({ controller: { max_drop_c: 0.6 } });
  const first = await (await preview()).json();
  let restores = 0;
  const restore = app.engine.executor.restore.bind(app.engine.executor);
  app.engine.executor.restore = async args => { restores++; return restore(args); };
  write({ controller: { max_drop_c: 0.7 } });
  const stale = await apply(first.reviewId);
  assert.equal(stale.status, 409);
  assert.equal(restores, 0);
  assert.equal(app.engine.settings.comfort.maxDropC, 0.5);
  const [old, fresh] = await Promise.all([preview().then(r => r.json()), preview().then(r => r.json())]);
  assert.equal((await apply(fresh.reviewId)).status, 200);
  assert.equal(app.engine.settings.comfort.maxDropC, 0.7);
  assert.equal((await apply(old.reviewId)).status, 409);
  assert.equal((await apply(fresh.reviewId)).status, 409);
  assert.doesNotMatch(JSON.stringify(app.store.events()), new RegExp(`${old.reviewId}|${fresh.reviewId}|${first.reviewId}`));
});

test('managed backup folder changes require restart and preserve existing destinations', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-export-reload-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const first = join(directory, 'first'), second = join(directory, 'second');
  const { app, base, headers, write, post } = await setup(t, { recording: { backup_directory: first } });
  const listener = app.server;
  const save = async destination => {
    const response = await fetch(`${base}/api/database-export`, { method: 'POST', headers, body: '{}' });
    assert.equal(response.status, 200);
    const saved = await response.json();
    assert.equal(saved.path, join(destination, saved.filename));
    assert.equal(existsSync(saved.path), true);
    assert.equal(Object.hasOwn(app.engine.recorder.config, 'backupDirectory'), false);
    return saved;
  };
  const original = await save(first);
  write({ recording: { backup_directory: second } });
  const blocked = await post();
  assert.equal(blocked.status, 400);
  assert.match((await blocked.json()).error, /restart/i);
  assert.equal(app.server, listener);
  await save(first);
  assert.equal(existsSync(original.path), true);
  write({ recording: { backup_directory: 'relative/directory' } });
  assert.equal((await post()).status, 400);
  await save(first);
});

function fakeMqtt() {
  const clients = [], identityClients = [], packets = [];
  const connect = (address, options) => {
    const client = new EventEmitter();
    Object.assign(client, { address, options, connected: true, endCalls: 0, subscriptions: [] });
    client.subscribe = (topic, options, done) => { client.subscriptions.push(topic); done(); };
    const connectionRole = options?.clientId?.startsWith('stmq-identity-') ? 'identity' : 'acquisition';
    client.publish = (topic, payload, options, done) => { packets.push({ address, topic, payload, connectionRole }); done?.(); };
    client.end = (force, options, done) => { client.endCalls++; done(); };
    (connectionRole === 'identity' ? identityClients : clients).push(client);
    return client;
  };
  return { clients, identityClients, packets, connect };
}

test('reload reconnects subscriptions and command transport, ignores late old publications and retains pending restoration', async t => {
  const mqtt = fakeMqtt();
  const options = { controller: { input: 'providers' }, mqtt: { address: 'mqtt://first.invalid' }, equipment: { devices: [{ id: 'indoor', kind: 'temperature', connection: 'mqtt:' + 'invented/first' }] } };
  const { app, write, post } = await setup(t, options, { mqttOptions: { connect: mqtt.connect } });
  const old = mqtt.clients[0];
  old.emit('message', 'invented/first', Buffer.from(JSON.stringify({value:21,timestamp:Date.now()})), { retain: false });
  await saved(app.store);
  const oldEngine = app.engine;
  const restore = oldEngine.executor.restore;
  oldEngine.executor.restore = async () => ({ restorationPending: true });
  write({ controller: { input: 'providers', max_drop_c: 0.75 }, mqtt: { address: 'mqtt://second.invalid' }, equipment: { devices: [{ id: 'indoor', kind: 'temperature', connection: 'mqtt:' + 'invented/second' }] },
    acquisition: { easee_poll_seconds: 20 } });
  const blocked = await post();
  assert.equal(blocked.status, 400);
  assert.match((await blocked.json()).error, /restoration is still pending/);
  assert.equal(old.endCalls, 0);
  assert.equal(app.engine, oldEngine);
  oldEngine.executor.restore = restore;
  const response = await post();
  assert.equal(response.status, 200);
  assert.equal(old.endCalls, 1);
  assert.equal(mqtt.clients.length, 2);
  const replacement = mqtt.clients[1];
  assert.equal(replacement.address, 'mqtt://second.invalid');
  assert.deepEqual(replacement.subscriptions, ['stmq/vehicles/bmw', 'invented/second']);
  assert.equal(app.engine.config.acquisition.easeeIntervalMs, 20_000);
  old.emit('message', 'invented/first', Buffer.from(JSON.stringify({value:29,timestamp:Date.now()})), { retain: false });
  assert.equal(app.engine.latest.indoor_temperature, undefined);
  replacement.emit('message', 'invented/second', Buffer.from(JSON.stringify({value:22,timestamp:Date.now()})), { retain: false });
  await saved(app.store);
  assert.equal(app.engine.latest.indoor_temperature.value, 22);
  assert.notEqual(app.engine.executor.commandTransport, oldEngine.executor.commandTransport);
  const commandPackets = () => mqtt.packets.filter(packet => packet.connectionRole !== 'identity');
  const before = commandPackets().length;
  await assert.rejects(app.engine.testHeating({ command: 'circulation' }), /target is unavailable|target changed/i);
  // An authority heartbeat can arrive during the asynchronous rejection on a
  // slower host. Keep discovery traffic observable and distinguish its owner
  // from the acquisition/command connection, rather than timing this assertion.
  const totalBeforeAnnouncement = mqtt.packets.length;
  mqtt.identityClients.at(-1).publish('st-mq/control-authority/synthetic', '{}', { retain: false });
  assert(mqtt.packets.length > totalBeforeAnnouncement, 'the fixture includes independent identity traffic');
  assert.equal(commandPackets().length, before, 'A broker alone cannot supply circulation authority without a configured relay');
  await app.close();
  assert.equal(replacement.endCalls, 1);
});

test('reload retains the current connection until Caravan native power restoration completes', async t => {
  const mqtt = fakeMqtt();
  const options = { controller: { input: 'providers' }, mqtt: { address: 'mqtt://first.invalid' },
    equipment: { devices: [{ id: 'indoor', kind: 'temperature', connection: 'mqtt:invented/first' }] } };
  const { app, write, post } = await setup(t, options, { mqttOptions: { connect: mqtt.connect } });
  const original = app.engine, client = mqtt.clients[0];
  const restore = original.equipment.restoreCaravanProbes;
  original.equipment.restoreCaravanProbes = async () => ({ restorationPending: true });
  write({ ...options, mqtt: { address: 'mqtt://second.invalid' } });
  const blocked = await post();
  assert.equal(blocked.status, 400);
  assert.match((await blocked.json()).error, /Caravan power restoration is still pending/);
  assert.equal(app.engine, original);
  assert.equal(client.endCalls, 0);
  assert.equal(mqtt.clients.length, 1, 'Pending restoration cannot discard its original broker connection');
  original.equipment.restoreCaravanProbes = restore;
  assert.equal((await post()).status, 200);
  assert.equal(client.endCalls, 1);
  assert.equal(mqtt.clients.length, 2);
});

test('a failed reconnect restores the previous configuration and rate history without exposing transport errors', async t => {
  const mqtt = fakeMqtt();
  let attempts = 0;
  const connect = (...args) => {
    if (args[1]?.clientId?.startsWith('stmq-identity-')) return mqtt.connect(...args);
    if (++attempts === 2) throw new Error('synthetic-private-transport-failure');
    return mqtt.connect(...args);
  };
  const options = { controller: { input: 'providers' }, mqtt: { address: 'mqtt://first.invalid' }, equipment: { devices: [{ id: 'indoor', kind: 'temperature', connection: 'mqtt:' + 'invented/first' }] } };
  const { app, write, post } = await setup(t, options, { mqttOptions: { connect } });
  const originalContract = app.engine.contract();
  write({ ...options, controller: { input: 'providers', max_drop_c: 0.75 }, electricity: { margin_ct_per_kwh_ex_vat: 0.9 } });
  const response = await post();
  assert.equal(response.status, 400);
  const failure = await response.json();
  assert.match(failure.error, /previous configuration was restored/);
  assert.equal(app.engine.settings.comfort.maxDropC, 0.5);
  assert.deepEqual(app.engine.contract(), originalContract);
  assert.equal(app.engine.executor.closed, false);
  assert.equal(mqtt.clients[0].endCalls, 1);
  assert.equal(mqtt.clients[1].endCalls, 0);
  assert.doesNotMatch(JSON.stringify({ failure, events: app.store.events() }), /synthetic-private-transport-failure/);
});

test('changing the H66 device starts with empty live readings and uses only the new subscription', async t => {
  const mqtt = fakeMqtt();
  const options = { controller: { input: 'providers', h66_device: 'invented-first' }, mqtt: { address: 'mqtt://synthetic.invalid' } };
  const { app, write, post } = await setup(t, options, { mqttOptions: { connect: mqtt.connect } });
  const first = mqtt.clients[0];
  first.emit('message', 'invented-first/HP/0001', Buffer.from('31'), { retain: false });
  first.emit('message', 'invented-first/HP/0007', Buffer.from('8'), { retain: false });
  await saved(app.store);
  assert.equal(app.engine.latest.return_temperature.value, 31);
  assert.equal(app.engine.outdoorCandidates['husdata-h66'], undefined, 'H66 outdoor is excluded before and after reload');
  write({ ...options, controller: { input: 'providers', h66_device: 'invented-second' } });
  const response = await post();
  assert.equal(response.status, 200);
  assert.equal(first.endCalls, 1);
  assert.deepEqual(mqtt.clients[1].subscriptions, ['stmq/vehicles/bmw', 'invented-second/HP/#']);
  assert.equal(app.engine.latest.return_temperature, undefined);
  assert.equal(app.engine.outdoorCandidates['husdata-h66'], undefined);
  assert.deepEqual(app.engine.status().h66.readings, {});
  first.emit('message', 'invented-first/HP/0001', Buffer.from('39'), { retain: false });
  assert.equal(app.engine.latest.return_temperature, undefined);
  mqtt.clients[1].emit('message', 'invented-second/HP/0001', Buffer.from('32'), { retain: false });
  await saved(app.store);
  assert.equal(app.engine.latest.return_temperature.value, 32);
});

test('controller-only reload retains provider snapshots and rate-limit backoff', async t => {
  const now = Date.parse('2026-09-08T12:00Z');
  const options = { controller: { input: 'providers' }, geoloc: { country_code: 'fi', latitude: '60', longitude: '25' } };
  const { app, write, post } = await setup(t, options, { clock: () => now, providerOptions: { automatic: false } });
  const market = { source: 'elering', fetchedAt: now, intervals: [] };
  const weather = { source: 'openmeteo', fetchedAt: now, forecast: [], acquisitionIdentity: weatherAcquisitionIdentity(app.engine.config.connections) };
  const backoff = { failures: 1, nextAttemptAt: now + 3600_000, error: 'HTTP-429', shared: true,
    status: 'error', inherited: false, job: 'weather', lastAttemptAt: now, lastCheckedAt: now };
  app.store.setState('provider:market', market);
  app.store.setState('provider:weather', weather);
  const health = app.store.getState('providers:health');
  health.weather.acquisitionIdentity = weather.acquisitionIdentity;
  health.weather.sourceBackoff = { fmi: backoff };
  health.weather.nextAttemptAt = now + 300_000;
  app.store.setState('providers:health', health);
  write({ ...options, controller: { input: 'providers', max_drop_c: 0.75 } });
  assert.equal((await post()).status, 200);
  assert.deepEqual(app.store.getState('provider:market'), market);
  assert.deepEqual(app.store.getState('provider:weather'), weather);
  assert.deepEqual(app.store.getState('providers:health').weather.sourceBackoff.fmi, backoff);
  assert.equal(app.store.getState('providers:health').weather.nextAttemptAt, health.weather.nextAttemptAt);
  health.weather.nextAttemptAt = now + 1800_000;
  await app.store.runWrite(() => app.store.setState('providers:health', health));
  write({ ...options, controller: { input: 'providers', max_drop_c: 0.75 }, acquisition: { weather_poll_minutes: 5 } });
  assert.equal((await post()).status, 200);
  assert.equal(app.store.getState('providers:health').weather.nextAttemptAt, now + 300_000);
  assert.deepEqual(app.store.getState('providers:health').weather.sourceBackoff.fmi, backoff);
});

test('reload serializes against API mutations and source-less injected configurations are explicitly unavailable', async t => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  let entered;
  const reading = new Promise(resolve => { entered = resolve; });
  const { app, config, base, headers, post } = await setup(t, {}, {
    readConfig: async () => { entered(); await waiting; return config; },
  });
  const pending = app.reloadSettings();
  await reading;
  assert.equal((await post()).status, 503);
  assert.equal((await fetch(`${base}/api/temporary`, { method: 'POST', headers, body: '{}' })).status, 503);
  release();
  await pending;
  const injectedPath = join(config.dataDir, 'injected.sqlite');
  const second = await start({ config: { ...config, port: 0, dbPath: injectedPath } });
  try {
    const endpoint = `http://127.0.0.1:${second.server.address().port}`;
    const status = await (await fetch(`${endpoint}/api/status`)).json();
    assert.equal(status.settingsReload.available, false);
    assert.equal((await fetch(`${endpoint}/api/settings/reload`, { method: 'POST', headers, body: '{}' })).status, 409);
  } finally { await second.close(); }
  assert.equal(app.engine.config, config);
});

test('chart cache days and memory apply through the existing settings API without restarting the process or listener', async t => {
 const now=Date.parse('2026-10-18T09:00:00+03:00');
 const {app,write,preview,base,headers}=await setup(t,{charts:{cache_days:0,cache_memory_mib:64}},{clock:()=>now});
 const listener=app.server,port=listener.address().port,pid=process.pid;
 for(const [days,memory] of [[7,1024],[14,2048],[0,64]]){
  write({charts:{cache_days:days,cache_memory_mib:memory}});
  const reviewed=await preview();assert.equal(reviewed.status,200);const review=await reviewed.json();
  assert.equal(review.canApply,true);assert.deepEqual(review.restartRequired,[]);
  const applied=await fetch(`${base}/api/settings/reload`,{method:'POST',headers,body:JSON.stringify({reviewId:review.reviewId})});
  assert.equal(applied.status,200);await applied.json();
  assert.deepEqual(app.engine.config.charts,{cacheDays:days,cacheBytes:memory*1024*1024});
  assert.equal(process.pid,pid);assert.equal(app.server,listener);assert.equal(app.server.address().port,port);
  const chart=await fetch(`${base}/api/chart?start=2026-10-18&view=phases`,{headers});
  assert.equal(chart.status,200);assert.equal((await chart.json()).input,'simulated');
 }
 write({charts:{cache_days:15,cache_memory_mib:1024}});
 assert.equal((await preview()).status,400);assert.equal(app.engine.config.charts.cacheDays,0);
});

test('the appliance connection starts with its settings, reconnects once on reload and closes with the application', async t => {
  const mqtt = fakeMqtt(), devices = [], topic = 'invented/dryer';
  const createDehumidifier = options => {
    const device = Object.assign(new EventEmitter(), { options, up: false, connect: async () => { device.up = true; return true; },
      isConnected: () => device.up, disconnect: () => { device.up = false; },
      get: async () => { device.emit('data', { dps: { 1: true, 2: 60, 4: 'low', 6: 50 } }, 10); }, set: async () => {} });
    assert.ok(devices.every(other => !other.up), 'The appliance accepts one connection');
    devices.push(device); return device;
  };
  const options = { controller: { input: 'providers' }, mqtt: { address: 'mqtt://first.invalid' },
    tuya: { address: '192.0.2.10', device_id: 'inventeddevice000001', local_key: 'invented-key-001' },
    equipment: { devices: [{ id: 'dryer', area: 'garage', kind: 'dehumidifier', connection: `mqtt:${topic}/state`, dehumidifier_control: true,
      mqtt: { command_topic: `${topic}/set`, timestamp_path: 'timestamp', request_topic: `${topic}/get`, request_payload: '{}',
        availability_topic: `${topic}/availability` } }] } };
  const { app, write, post, preview } = await setup(t, options, { mqttOptions: { connect: mqtt.connect, createDehumidifier } });
  const reports = () => mqtt.packets.filter(packet => packet.topic === `${topic}/state`);
  const until = async check => { for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5)); assert.ok(check()); };
  await until(() => reports().length === 1);
  assert.equal(devices[0].options.key, 'invented-key-001');
  write({ ...options, tuya: { ...options.tuya, address: '192.0.2.11', local_key: 'invented-key-002' } });
  const review = await (await preview()).text();
  assert.match(review, /tuya\.local_key/);
  assert.doesNotMatch(review, /invented-key|192\.0\.2|inventeddevice/, 'The settings review conceals private device details');
  assert.equal((await post()).status, 200);
  await until(() => reports().length === 2);
  assert.deepEqual(devices.map(device => [device.options.ip, device.up]), [['192.0.2.10', false], ['192.0.2.11', true]]);
  assert.equal(JSON.parse(reports()[0].payload).identity, JSON.parse(reports()[1].payload).identity);
  await app.close();
  assert.equal(devices[1].up, false);
});

test('review and event tell once that changed rates missed their effective date', async t => {
  const now = Date.parse('2027-01-05T10:00:00Z');
  const { app, write, preview, post } = await setup(t, {}, { clock: () => now });
  const events = () => app.store.db.prepare("SELECT payload FROM events WHERE type='configured-rates-applied' ORDER BY id").all().map(row => JSON.parse(row.payload));
  const before = app.engine.contract();
  // The first period starts at today's midnight; its saved start is not the reload time.
  write({ electricity: { margin_ct_per_kwh_ex_vat: 0.8, effective_date: '2027-02-01' } });
  assert.deepEqual((await (await preview()).json()).notices, []);
  write({ electricity: { margin_ct_per_kwh_ex_vat: 0.8, effective_date: '2027-01-01' } });
  const { notices } = await (await preview()).json();
  assert.equal(notices.length, 1); assert.match(notices[0], /2027-01-01 has passed.*Earlier days keep the previous rates/);
  assert.deepEqual(app.engine.contract(), before, 'A review changes nothing');
  assert.equal((await post()).status, 200);
  assert.deepEqual(app.engine.contract().periods.map(period => period.from), [before.periods[0].from, now]);
  assert.equal(events().at(-1).missedEffectiveDate, '2027-01-01');
  const recorded = events().length;
  assert.deepEqual((await (await preview()).json()).notices, []);
  assert.equal((await post()).status, 200);
  assert.equal(events().length, recorded);
});
