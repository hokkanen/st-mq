import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../src/main.js';
import { loadConfig } from '../src/app/config.js';
import { Store } from '../src/storage/store.js';
import { providerFixture } from '../scripts/lib/provider-fixture.js';
import { identityConnection, idleIdentityClient } from './helpers/identity-mqtt.js';
import { isolatedGarageAdapter } from './helpers/garage-mqtt.js';

test('direct circulation dispatch stays idle until a POST and shutdown saves uncertain readback before closing storage', { timeout: 15_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-heating-lifecycle-'));
  const now = Date.parse('2026-09-07T12:00Z');
  const fixture = providerFixture(now);
  const connection = { address: 'mqtt://fixture.invalid', user: 'synthetic-user', pw: 'synthetic-private-password' };
  const config = { ...loadConfig({ XDG_CONFIG_HOME: directory, STMQ_PORT: '0', STMQ_DATA_DIR: directory }, directory),
    input: 'providers', dbPath: join(directory, 'st-mq.sqlite'), legacyDbPath: join(directory, 'st-mq.sqlite'),
    connections: { ...fixture.connections, mqtt: connection } };
  config.garage.adapter = isolatedGarageAdapter(); config.garage.sender = { stateTopic: '', commandTopic: '' };
  const clients = [], packets = [], published = new EventEmitter();
  const connect = (address, options) => {
    if (identityConnection(options)) return idleIdentityClient();
    if (options.resubscribe === false) {
      // The shared telemetry connection now listens for Charger 1 SoC even
      // without H66. Keep the command publisher lifecycle assertions separate.
      const subscriber = new EventEmitter(); subscriber.connected = true;
      subscriber.subscribe = (topic, _options, done) => { assert.equal(topic, 'stmq/vehicles/bmw'); done(); };
      subscriber.end = (_force, _options, done) => done();
      return subscriber;
    }
    assert.equal(address, connection.address);
    assert.equal(options.username, connection.user);
    assert.equal(options.password, connection.pw);
    const client = new EventEmitter();
    client.connected = true;
    client.endCalls = 0;
    client.publish = (topic, command, publishOptions, acknowledge) => {
      const packet = { client, topic, command, publishOptions, acknowledge };
      packets.push(packet);
      published.emit('publish', packet);
    };
    client.end = (force, options, done) => { assert.equal(force, true); client.endCalls++; done(); };
    clients.push(client);
    return client;
  };
  let app;
  t.after(async () => {
    try { await app?.close(); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  });
  app = await start({ config, clock: () => now, providerOptions: fixture.providerOptions, mqttOptions: { connect } });
  // This fixture qualifies ordinary native command teardown. Startup now also
  // serves a truthful rebuilding view; its independent manual/expiry behavior
  // is exercised with a held replay in the live-learning fixtures.
  await app.engine.startupLearningFlight;
  const endpoint = `http://127.0.0.1:${app.server.address().port}`;
  const status = await (await fetch(`${endpoint}/api/status`)).json();
  assert.equal(status.heatingTests.available, true);
  assert.equal(status.automation.home.enabled, false);
  await app.engine.runWrite(() => {
    app.engine.setTemporary({ pauseUntil: null });
    app.engine.tick();
  });
  // A committed tick publishes its execution receipt through asynchronous
  // write admission. Finish that transition before testing a new manual POST.
  await app.engine.dispatchPending;
  assert.equal(clients.length, 0, 'Startup, status, temporary controls and automatic ticks never connect the publisher');
  const post = command => fetch(`${endpoint}/api/heating-test`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command }),
  });
  const nextPacket = () => new Promise(resolve => published.once('publish', resolve));

  const relayCommands = [];
  app.engine.executor.commandTransport.setHeatingRelay(async commands => {
    relayCommands.push(commands); return { sent: true, confirmed: true };
  }, 'invented-tariff-route');
  const success = await post('reduction');
  const successBody = await success.json();
  assert.equal(success.status, 200, JSON.stringify(successBody));
  assert.equal(successBody.sent, true);
  assert.deepEqual(relayCommands, [['reduction']]);
  assert.equal(clients.length, 0, 'Direct tariff relay uses its configured adapter');

  let dispatched, resolveNative;
  const pendingPacket = new Promise(resolve => { dispatched = resolve; });
  app.engine.executor.commandTransport.setDhwrRelay(on => {
    dispatched(on); return new Promise((resolve, reject) => { resolveNative = resolve;
      setTimeout(() => reject(Object.assign(new Error('Native readback timed out'), { code: 'SHELLY_READBACK_TIMEOUT' })), 50); });
  }, 'invented-circulation-route');
  const pendingResponse = post('circulation');
  assert.equal(await pendingPacket, true);
  assert.equal(clients.length, 0, 'Circulation uses the existing native acquisition adapter');
  assert.equal(app.store.getState('executor:home').dhwrOutstanding, true, 'Unconfirmed ON already has a durable OFF obligation');
  let stateAtClose, executorAtClose;
  const closeStore = app.store.close.bind(app.store);
  app.store.close = () => {
    stateAtClose = app.store.getState('heating-test:providers');
    executorAtClose = app.store.getState('executor:home');
    closeStore();
  };
  const [failure] = await Promise.all([pendingResponse, app.close()]);
  assert.equal(failure.status, 400);
  const failureBody = await failure.json();
  assert.match(failureBody.error, /closed|unconfirmed|did not confirm/i);

  assert.equal(stateAtClose.command, 'circulation');
  assert.equal(stateAtClose.status, 'unconfirmed');
  assert.equal(stateAtClose.sent, null);
  assert.equal(stateAtClose.actual, null);
  assert.equal(executorAtClose.dhwrOutstanding, true, 'A closed transport must retain the OFF obligation for restart');
  assert.equal(executorAtClose.legacyOutstanding, true, 'The earlier heat reduction still requires restoration too');
  assert.equal(app.engine.heatingTestBusy, false);

  resolveNative({ sent: true, confirmed: true });
  assert.equal(packets.length, 0, 'Late callbacks cannot publish a command after shutdown');
  const reopened = new Store(config.dbPath);
  try {
    assert.deepEqual(reopened.getState('heating-test:providers'), stateAtClose);
    assert.deepEqual(reopened.getState('executor:home'), executorAtClose);
    const events = reopened.events().filter(event => event.type.startsWith('heating-test'));
    assert.deepEqual(events.map(event => event.type), [
      'heating-test-requested', 'heating-test-sent', 'heating-test-requested', 'heating-test-failed',
    ]);
    assert.doesNotMatch(JSON.stringify({ events, failureBody, stateAtClose }), /synthetic-private-password|fixture\.invalid/);
  } finally { reopened.close(); }
});

test('an orderly application stop ends the recorded controller request before closing storage', { timeout: 15_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-phase-stop-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = loadConfig({ XDG_CONFIG_HOME: directory, STMQ_DATA_DIR: directory, STMQ_PORT: '0' }, directory);
  const app = await start({ config });
  let requestedAt;
  try {
    await app.store.runWrite(() => {
      requestedAt = app.engine.clock();
      app.engine.recordControllerPhase({ phase: 'normal', expiresAt: requestedAt + 30 * 60_000,
        verified: false, reasons: ['fixture-request'], at: requestedAt });
    });
  } finally { await app.close(); }
  const reopened = new Store(config.dbPath);
  try {
    const rows = reopened.observations({ signal: 'controller_phase' }).filter(row => row.sourceTime >= requestedAt);
    const ended = rows.at(-1);
    assert.equal(ended.value, null);
    assert.equal(ended.raw.reason, 'application-shutdown');
    assert.ok(ended.sourceTime < requestedAt + 30 * 60_000, 'the stop precedes the recorded request expiry');
    assert.equal(reopened.getState(`phase-snapshot:${config.input}`), null);
  } finally { reopened.close(); }
});
