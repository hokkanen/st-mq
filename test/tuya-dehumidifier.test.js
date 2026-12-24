import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { equipmentConfiguration } from '../src/acquisition/equipment-config.js';
import { tuyaConfiguration } from '../src/app/config.js';
import { startTuyaDehumidifier } from '../src/acquisition/tuya-dehumidifier.js';
import { startMqtt } from '../src/acquisition/mqtt.js';
import { Store } from '../src/storage/store.js';

const { MessageParser } = createRequire(import.meta.url)('tuyapi/lib/message-parser.js');
const at = Date.parse('2026-12-23T10:00:00Z'), deviceId = 'inventeddevice000001', localKey = 'invented-key-001';
const identity = createHash('sha256').update(deviceId).digest('hex');
const prefix = 'fixture/dryer';
const row = { id: 'caravan_dehumidifier', area: 'garage', kind: 'dehumidifier', connection: `mqtt:${prefix}/state`, dehumidifier_control: true,
  mqtt: { command_topic: `${prefix}/set`, timestamp_path: 'timestamp', request_topic: `${prefix}/get`, request_payload: '{}',
    availability_topic: `${prefix}/availability` } };
const equipment = equipmentConfiguration({ devices: [row] });
const input = { address: '192.0.2.10', device_id: deviceId, local_key: localKey };
const dps = { 1: true, 2: 60, 3: 'Auto', 4: 'low', 6: 55, 19: 0 };
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function fixture(t, { reply = () => ({ ...dps }), connect = async () => true } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: at });
  const devices = [], published = [], logs = [], state = { authority: true, reply, connect };
  const client = Object.assign(new EventEmitter(), { connected: true, subscriptions: [],
    subscribe: (topics, options, done) => { client.subscriptions.push(...topics); done(null); },
    publish: (topic, payload, options, done) => { published.push({ topic, payload, options }); done(); },
    end: (_force, _options, done) => { client.ended = true; done(); } });
  const createDevice = options => {
    const device = Object.assign(new EventEmitter(), { options, up: false, sent: [], queries: 0,
      connect: async () => { await state.connect(); device.up = true; return true; },
      isConnected: () => device.up,
      disconnect: () => { if (!device.up) return; device.up = false; device.emit('disconnected'); },
      get: async () => { device.queries++; const values = state.reply(); if (!values) throw new Error('timeout');
        device.emit('data', { devId: deviceId, dps: values }, 10, 1); return { dps: values }; },
      set: async options => { device.sent.push(options); } });
    devices.push(device); return device;
  };
  const bridge = startTuyaDehumidifier({ settings: tuyaConfiguration(input, equipment), equipment,
    connection: { address: 'mqtt://broker.invalid', user: 'invented', pw: 'synthetic-password' },
    canControl: () => state.authority, createDevice, connectMqtt: (address, options) => { client.options = options; return client; },
    log: { info: row => logs.push(row), warn: row => logs.push(row) } });
  t.after(() => bridge.revoke());
  const last = suffix => published.filter(message => message.topic === `${prefix}/${suffix}`).at(-1)?.payload;
  const command = (fields, { requestedAt = Date.now(), expiresAt = requestedAt + 10_000, id = identity } = {}, packet = {}) =>
    client.emit('message', `${prefix}/set`, Buffer.from(JSON.stringify({ ...fields, identity: id, requestedAt, expiresAt })), packet);
  return { bridge, client, devices, published, logs, state, last, command, view: () => JSON.parse(last('state')),
    advance: async ms => { t.mock.timers.tick(ms); await flush(); } };
}

test('settings are complete private credentials for the single configured dehumidifier', () => {
  assert.equal(tuyaConfiguration(undefined, equipment), null);
  assert.equal(tuyaConfiguration({ address: '', device_id: '', local_key: '' }, equipment), null);
  assert.deepEqual(tuyaConfiguration(input, equipment), { equipmentId: row.id, address: input.address, deviceId, localKey });
  for (const invalid of [null, [], { ...input, host: 'x' }, { ...input, address: '' }, { ...input, address: 'dryer.invalid' },
    { ...input, device_id: '' }, { ...input, local_key: 'short' }, { ...input, local_key: 'ä'.repeat(8) }, { ...input, local_key: 1 }])
    assert.throws(() => tuyaConfiguration(invalid, equipment), /Tuya/);
  const variant = change => equipmentConfiguration({ devices: [{ ...row, ...change }] });
  assert.throws(() => tuyaConfiguration(input, variant({ enabled: false })), /exactly one enabled dehumidifier/);
  assert.throws(() => tuyaConfiguration(input, variant({ mqtt: { ...row.mqtt, bridge_availability_topic: 'homeassistant/status' } })), /without a bridge/);
  assert.throws(() => tuyaConfiguration(input, variant({ mqtt: { ...row.mqtt, request_topic: undefined, request_payload: undefined } })), /standard MQTT mapping/);
});

test('a full reply publishes received values with their own clocks and never retains them', async t => {
  const f = fixture(t);
  assert.deepEqual(f.client.options.will, { topic: `${prefix}/availability`, payload: 'offline', qos: 1, retain: false });
  await flush();
  assert.equal(f.last('availability'), 'online');
  const times = { power: at, targetHumidity: at, fanSpeed: at, humidity: at, temperature: null };
  assert.deepEqual(f.view(), { identity, power: 'on', targetHumidity: 60, fanSpeed: 'low', humidity: 55, temperature: null, timestamp: at,
    fieldTimestamps: times, capabilities: { power: ['off', 'on'], fanSpeed: ['low', 'medium', 'high'],
      targetHumidity: [30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80] }, available: true });
  assert.ok(f.published.every(message => message.options.qos === 1 && message.options.retain === false));
  assert.ok(!JSON.stringify([f.published, f.logs]).match(new RegExp(`${deviceId}|${localKey}|${input.address.replaceAll('.', '\\.')}`)),
    'Private device details stay out of messages and logs');

  await f.advance(5000);
  f.devices[0].emit('dp-refresh', { devId: deviceId, dps: { 4: 'mid' } }, 8, 0);
  assert.deepEqual([f.view().fanSpeed, f.view().fieldTimestamps], ['medium', { ...times, fanSpeed: at + 5000 }],
    'A partial report cannot refresh other fields');
  await f.advance(1000);
  f.client.emit('message', `${prefix}/get`, Buffer.from('{}'), {});
  assert.equal(f.view().timestamp, at + 5000, 'A repeated snapshot keeps its original clocks');

  f.state.reply = () => ({ 1: false, 2: 62, 4: 'turbo' });
  await f.advance(24_000);
  const view = f.view();
  assert.deepEqual([view.power, view.targetHumidity, view.fanSpeed, view.humidity, view.fieldTimestamps.humidity], ['off', null, null, null, null],
    'Unsupported or omitted values are unknown');
});

test('only a full reply establishes a connection, and a lasting loss withdraws every value', async t => {
  const f = fixture(t, { reply: () => null });
  await flush();
  f.devices[0].emit('data', { devId: deviceId, dps: { 1: true } }, 8, 0);
  f.devices[0].emit('data', { devId: 'another-device', dps }, 10, 0);
  f.devices[0].emit('data', 'json obj data unvalid', 10, 0);
  f.devices[0].emit('error', new Error('damaged reply'));
  assert.equal(f.last('state'), undefined);
  assert.equal(f.last('availability'), undefined);
  f.state.reply = () => ({ ...dps });
  await f.advance(2000);
  assert.equal(f.last('availability'), 'online');
  assert.equal(f.devices.length, 1, 'One missed reply does not reconnect');

  f.state.connect = async () => { throw new Error('refused'); };
  f.devices[0].disconnect();
  await f.advance(1000); await f.advance(2000); await f.advance(1999);
  assert.equal(f.devices.length, 3);
  assert.equal(f.last('availability'), 'online', 'The time for reconnecting has not passed');
  await f.advance(1);
  assert.equal(f.last('availability'), 'offline', 'Failed attempts do not extend the time for reconnecting');
  const before = f.published.length;
  f.client.emit('message', `${prefix}/get`, Buffer.from('{}'), {});
  assert.deepEqual(f.published.slice(before).map(message => message.payload), ['offline'], 'An offline query publishes no old snapshot');
  f.state.connect = async () => true;
  f.state.reply = () => ({ ...dps, 1: false });
  await f.advance(3000);
  assert.deepEqual([f.devices.length, f.view().power, f.view().timestamp], [4, 'off', at + 10_000]);

  f.state.reply = () => null;
  await f.advance(30_000); await f.advance(2000);
  assert.equal(f.last('availability'), 'offline', 'Two missed replies end a silent connection');
  assert.equal(f.devices[3].up, false);
  assert.deepEqual([...new Set(f.logs.map(entry => entry.reason))], ['connected', 'disconnected', 'connection-failed', 'no-reply']);
});

test('a prompt reconnection keeps received values with their own clocks and a silent one does not', async t => {
  const f = fixture(t);
  await flush(); await f.advance(20_000);
  const before = f.published.length;
  f.devices[0].disconnect();
  f.client.emit('message', `${prefix}/get`, Buffer.from('{}'), {});
  await f.advance(999);
  assert.equal(f.published.length, before, 'Nothing is reported while no connection exists');
  f.state.reply = () => ({ ...dps, 1: false });
  await f.advance(1);
  assert.deepEqual(f.published.slice(before).map(message => message.topic), [`${prefix}/availability`, `${prefix}/state`]);
  assert.deepEqual([f.last('availability'), f.view().power, f.view().fieldTimestamps.power], ['online', 'off', at + 21_000],
    'Only the new reply renews a value');
  await f.advance(5000);
  assert.equal(f.last('availability'), 'online');

  f.state.reply = () => null;
  f.devices[1].disconnect();
  await f.advance(1000);
  assert.equal(f.devices[2].up, true);
  await f.advance(4000);
  assert.equal(f.last('availability'), 'offline', 'An open connection without a reply does not count');

  f.state.reply = () => ({ ...dps });
  await f.advance(10_000);
  assert.equal(f.last('availability'), 'online');
  f.devices.at(-1).disconnect(); f.bridge.revoke();
  assert.equal(f.last('availability'), 'offline', 'A closing controller withdraws at once');
  const closed = f.published.length;
  await f.advance(10_000);
  assert.equal(f.published.length, closed);
});

test('commands apply one supported setting once, before their deadline', async t => {
  const f = fixture(t);
  await flush();
  f.client.emit('connect');
  assert.deepEqual(f.client.subscriptions, [`${prefix}/set`, `${prefix}/get`]);
  const sent = () => f.devices.flatMap(device => device.sent).map(({ dps, set, shouldWaitForResponse }) => [dps, set, shouldWaitForResponse]);
  await f.advance(100);
  const now = Date.now();
  for (const [fields, clocks, packet] of [
    [{ power: 'off' }, {}, { retain: true }], [{ power: 'off' }, { id: 'a'.repeat(64) }],
    [{ power: 'off' }, { requestedAt: now + 1 }], [{ power: 'off' }, { requestedAt: now - 10_000, expiresAt: now }],
    [{ power: 'off' }, { expiresAt: now + 10_001 }], [{ power: 'off' }, { requestedAt: 'now' }],
    [{ power: 'toggle' }], [{ power: true }], [{ fanSpeed: 'auto' }], [{ fanSpeed: 'mid' }], [{ targetHumidity: 62 }], [{ targetHumidity: '60' }],
    [{ humidity: 60 }], [{}], [{ power: 'off', fanSpeed: 'low' }],
  ]) f.command(fields, clocks, packet);
  f.client.emit('message', `${prefix}/set`, Buffer.from('not json'), {});
  assert.deepEqual(sent(), []);

  f.command({ power: 'off' }); f.command({ power: 'off' }, { requestedAt: now }, { dup: true });
  await f.advance(1); f.command({ fanSpeed: 'medium' });
  await f.advance(1); f.command({ targetHumidity: 65 });
  assert.deepEqual(sent(), [[1, false, false], [4, 'mid', false], [2, 65, false]]);
  assert.equal(f.view().power, 'on', 'A request is not a reading');
  const queries = f.devices[0].queries;
  await f.advance(1000);
  assert.equal(f.devices[0].queries, queries + 1, 'The result is read back');

  f.devices[0].disconnect(); f.command({ power: 'on' });
  await f.advance(1000);
  assert.equal(f.last('availability'), 'online');
  assert.equal(sent().length, 3, 'A command during an interruption is not sent later');
  f.state.authority = false; f.command({ power: 'on' });
  assert.equal(sent().length, 3);
});

test('a command sent during a poll is read back promptly after that poll', async t => {
  const f = fixture(t);
  await flush(); f.client.emit('connect');
  const device = f.devices[0], answer = device.get;
  let finish; device.get = () => new Promise(resolve => { finish = resolve; });
  await f.advance(30_000);
  f.command({ fanSpeed: 'high' });
  device.get = answer; const queries = device.queries;
  await answer(); finish(); await flush();
  f.state.reply = () => ({ ...dps, 4: 'high' });
  await f.advance(1000);
  assert.deepEqual([device.sent.length, device.queries - queries, f.view().fanSpeed], [1, 2, 'high']);
  await f.advance(29_000);
  assert.equal(device.queries - queries, 2, 'Ordinary polling resumes');
});

test('a refused command subscription is reported once connected', async t => {
  const f = fixture(t);
  await flush();
  f.client.subscribe = (topics, options, done) => done(new Error('denied'));
  f.client.connected = false; f.client.emit('connect');
  const refused = () => f.logs.filter(entry => entry.reason === 'subscription-failed').length;
  assert.equal(refused(), 0, 'A lost broker connection is not a refusal');
  f.client.connected = true; f.client.emit('connect');
  assert.equal(refused(), 1);
  f.client.subscribe = (topics, options, done) => done(null, topics.map(topic => ({ topic, qos: 128 })));
  f.client.emit('connect');
  assert.equal(refused(), 2);
  assert.equal(f.last('availability'), 'online', 'Readings continue');
});

test('losing control closes the only device connection and returning control reopens it', async t => {
  const f = fixture(t);
  await flush();
  f.state.authority = false;
  await f.advance(30_000);
  assert.equal(f.devices[0].up, false);
  await f.advance(30_000);
  assert.equal(f.devices.length, 1);
  f.state.authority = true;
  await f.advance(30_000);
  assert.deepEqual([f.devices.length, f.last('availability')], [2, 'online']);
  await f.bridge.close();
  assert.deepEqual([f.devices[1].up, f.last('availability'), f.client.ended], [false, 'offline', true]);
  await f.advance(60_000);
  assert.equal(f.devices.length, 2);
});

test('an unavailable broker receives no queued snapshot after it returns', async t => {
  const f = fixture(t);
  f.client.connected = false;
  await flush();
  assert.equal(f.published.length, 0);
  await f.advance(10_000);
  f.client.connected = true; f.client.emit('connect');
  assert.equal(f.view().timestamp, at);
});

// The equipment reader and the device connection meet only on MQTT.
test('the equipment reader accepts readings, commands and withdrawal through the broker', async t => {
  const clients = new Set(), store = new Store(':memory:'), sent = [];
  let device, now = at, values = { ...dps };
  const connectMqtt = () => {
    const client = Object.assign(new EventEmitter(), { connected: true, topics: new Set(),
      subscribe: (topics, options, done) => { for (const topic of [topics].flat()) client.topics.add(topic);
        done?.(null, [topics].flat().map(topic => ({ topic, qos: 1 }))); },
      publish: (topic, payload, options, done) => { for (const other of clients) if (other.topics.has(topic))
        setImmediate(() => other.emit('message', topic, Buffer.from(payload), {})); done?.(); },
      end: (_force, _options, done) => { clients.delete(client); done(); } });
    clients.add(client); setImmediate(() => client.emit('connect')); return client;
  };
  const until = async check => { for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5)); assert.ok(check()); };
  const connection = { address: 'mqtt://broker.invalid' };
  const reader = await startMqtt({ store, engine: { clock: () => now, ingest() {} }, connect: connectMqtt, canControl: () => true,
    config: { input: 'mqtt', h66: { readbackTimeoutMs: 2000 }, connections: { mqtt: connection, equipment } } });
  t.after(async () => { await reader.close({ restore: false }); store.close(); });
  const bridge = startTuyaDehumidifier({ settings: tuyaConfiguration(input, equipment), equipment, connection, connectMqtt, clock: () => now,
    log: { info() {}, warn() {} }, createDevice: () => device = Object.assign(new EventEmitter(), { up: true, connect: async () => true,
      isConnected: () => device.up, disconnect: () => { if (device.up) { device.up = false; device.emit('disconnected'); } },
      get: async () => { device.emit('data', { dps: { ...values } }, 10); },
      set: async options => { sent.push([options.dps, options.set]); now++; values[options.dps] = options.set;
        device.emit('dp-refresh', { dps: { [options.dps]: options.set } }, 8); } }) });
  t.after(() => bridge.close());
  const view = () => reader.equipment.status(now).devices.find(device => device.id === row.id);
  await until(() => view().available);
  assert.equal(view().dehumidifier.state.power, 'on');
  now += 1000;
  await reader.equipment.setDehumidifier({ deviceId: row.id, setting: 'fanSpeed', value: 'high' });
  await until(() => view().dehumidifier.state.fanSpeed === 'high');
  assert.deepEqual(sent, [[4, 'high']]);
  now += 1000; const interrupted = device; device.disconnect();
  await until(() => device !== interrupted);
  assert.equal(view().available, true, 'A prompt reconnection loses no reading');
  bridge.revoke();
  await until(() => !view().available);
});

test('the pinned library exchanges verified local messages and rejects damaged replies', async t => {
  const parser = new MessageParser({ key: localKey, version: '3.3' }), requests = [], sockets = new Set(), views = [];
  let values = { ...dps }, damage = false, sequence = 0;
  const send = (socket, commandByte, changed) => {
    const frame = parser.encode({ data: { devId: deviceId, dps: changed }, commandByte, sequenceN: ++sequence, encrypted: true });
    if (damage) frame[frame.length - 6] ^= 1;
    socket.write(frame);
  };
  const server = createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
    socket.on('data', data => { for (const packet of parser.parse(data)) {
      requests.push([packet.commandByte, packet.payload?.dps]);
      if (packet.commandByte === 10) send(socket, 10, values);
      if (packet.commandByte === 7) { values = { ...values, ...packet.payload.dps }; send(socket, 8, packet.payload.dps); }
    } });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  const { default: TuyaDevice } = await import('tuyapi');
  const client = Object.assign(new EventEmitter(), { connected: true, subscribe() {}, end: (_force, _options, done) => done(),
    publish: (topic, payload) => { views.push([topic, payload]); } }), logs = [];
  const bridge = startTuyaDehumidifier({ settings: { ...tuyaConfiguration(input, equipment), address: '127.0.0.1' }, equipment,
    connection: {}, connectMqtt: () => client, log: { info: row => logs.push(row), warn: row => logs.push(row) },
    createDevice: options => new TuyaDevice({ ...options, port: server.address().port }) });
  t.after(() => bridge.close());
  const state = () => JSON.parse(views.findLast(([topic]) => topic === `${prefix}/state`)?.[1] ?? '{}');
  const until = async check => { for (let i = 0; i < 400 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5)); assert.ok(check()); };
  await until(() => state().power === 'on');
  const requestedAt = Date.now();
  client.emit('message', `${prefix}/set`, Buffer.from(JSON.stringify({ targetHumidity: 70, identity, requestedAt, expiresAt: requestedAt + 5000 })), {});
  await until(() => state().targetHumidity === 70);
  assert.deepEqual(requests.find(([command]) => command === 7), [7, { 2: 70 }]);
  damage = true;
  const before = views.length;
  for (const socket of sockets) send(socket, 8, { 1: false });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(views.length, before, 'A damaged message changes nothing');
  damage = false;
  for (const socket of sockets) send(socket, 8, { 1: false });
  await until(() => state().power === 'off');
  for (const [end, cause] of [[socket => socket.end(), 'closed-by-appliance'], [socket => socket.resetAndDestroy(), 'ECONNRESET']]) {
    const count = logs.length;
    for (const socket of sockets) end(socket);
    await until(() => logs.length === count + 2);
    assert.deepEqual(logs.slice(count), [{ event: 'dehumidifier-connection', reason: 'disconnected', cause },
      { event: 'dehumidifier-connection', reason: 'connected' }]);
  }
  assert.equal(views.some(([topic, payload]) => topic === `${prefix}/availability` && payload === 'offline'), false);
});
