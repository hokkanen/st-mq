import { shellyComponentReply } from './helpers/shelly-component-reply.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chargingConfiguration } from '../src/charging/config.js';
import { createShellyEvseAdapter, createShellyController } from '../src/charging/shelly-evse.js';

const NOW = 1800000000000;
const DEVICE = 'synthetic-readiness-evse';
const PREFIX = 'test/readiness-evse';
const TYPES = { current_limit: 'Number', start_charging: 'Boolean', work_state: 'Enum', phase_info: 'Object' };

function fixture(t, configuration = {}, { saved = new Map(), initialNow = NOW, metadataInAttributes = false } = {}) {
  let now = initialNow, clockStep = 0;
  const client = new EventEmitter(), calls = [], measuredAt = {}, commandSources = {};
  const info = { id: DEVICE, model: 'synthetic-model', fw_id: 'synthetic-firmware' };
  const service = { id: 0, auto_balance: { enable: false }, auto_charge: true,
    global_charge_limit: 0, global_time_limit: 0 };
  const serviceStatus = { state: 'running' }, schedules = { rev: 1, jobs: [] };
  const components = {
    current_limit: { id: 200, owner: 'service:0', access: 'crw', min: 6, max: 16, meta: { ui: { step: 1 } } },
    start_charging: { id: 201, owner: 'service:0', access: 'crw' },
    work_state: { id: 202, owner: 'service:0', access: 'cr',
      options: ['charger_free', 'charger_insert', 'charger_wait', 'charger_pause', 'charger_end', 'charger_charging'] },
    phase_info: { id: 203, owner: 'service:0', access: 'cr' },
  };
  const attributes = {};
  if (metadataInAttributes) for (const [role, component] of Object.entries(components)) {
    attributes[role] = { owner: component.owner, access: component.access };
    delete component.owner; delete component.access;
  }
  const fields = { current_limit: 16, start_charging: true, work_state: 'charger_charging',
    phase_info: { total_power: 8.28, total_act_energy: 4,
      phase_a: { voltage: 230, current: 12, power: 2.76 },
      phase_b: { voltage: 230, current: 12, power: 2.76 },
      phase_c: { voltage: 230, current: 12, power: 2.76 } } };
  const status = role => ({ value: fields[role], last_update_ts: (measuredAt[role] ?? now) / 1000,
      ...(commandSources[role] ? { source: commandSources[role] } : {}) });
  client.subscribe = (topics, _options, done) => done(null, topics.map(topic => ({ topic, qos: 0 })));
  client.publish = (topic, payload, options, done) => {
    const frame = JSON.parse(payload);
    calls.push({ ...frame, topic, options });
    let result;
    if (frame.method === 'Sys.GetStatus') result = {};
    else if (frame.method === 'Shelly.GetDeviceInfo') result = info;
    else if (frame.method === 'Shelly.GetComponents') result = shellyComponentReply(frame.params.keys, { service, serviceStatus, components, status, attributes });
    else if (frame.method === 'Service.GetConfig') result = service;
    else if (frame.method === 'Service.GetStatus') result = serviceStatus;
    else if (frame.method === 'Schedule.List') result = schedules;
    else if (frame.method.endsWith('.GetConfig')) result = components[frame.params.role];
    else if (frame.method.endsWith('.Set')) {
      fields[frame.params.role] = frame.params.value;
      measuredAt[frame.params.role] = now;
      result = null;
    }
    else result = status(frame.params.role);
    const reply = Buffer.from(JSON.stringify({ id: frame.id, src: DEVICE, dst: frame.src, result }));
    done?.();
    queueMicrotask(() => client.emit('message', `${frame.src}/rpc`, reply, {}));
  };
  const config = chargingConfiguration({ chargers: { charger2: {
    enabled: true, deviceId: DEVICE, topicPrefix: PREFIX, limiterEnabled: false, ...configuration,
  } } }).chargers.charger2;
  const adapter = createShellyEvseAdapter({ config, client, broker: { address: 'mqtt://synthetic-readiness' },
    clock: () => { const at = now; now += clockStep; return at; }, canControl: () => true,
    store: { getState: key => structuredClone(saved.get(key)),
      setState: (key, value) => saved.set(key, structuredClone(value)), transaction: fn => fn(), event() {} },
    engine: { recorder: { recordEnergy() {}, energyGap() {} }, voltage: { ingest() {} } },
  });
  t.after(() => adapter.close());
  return { adapter, client, info, service, serviceStatus, schedules, components, attributes, fields, calls, measuredAt, commandSources, saved, now: () => now,
    componentReply(frame, overrides = {}) { return shellyComponentReply(frame.params.keys, { service, serviceStatus, components, attributes,
      status: role => Object.hasOwn(overrides, role) ? overrides[role] : status(role) }); },
    setClockStep(value) { clockStep = value; },
    advance(milliseconds) { now += milliseconds; },
    mutations: () => calls.filter(call => call.method.endsWith('.Set')),
    async ready() {
      client.emit('connect');
      client.emit('message', `${PREFIX}/online`, Buffer.from('true'), { retain: true });
      await adapter.refresh();
    },
    async refresh() { now += 1000; await adapter.refresh(); },
    notify(role, value, source = null) {
      now += 1000;
      fields[role] = value;
      measuredAt[role] = now; commandSources[role] = source;
      client.emit('message', `${PREFIX}/events/rpc`, Buffer.from(JSON.stringify({ src: DEVICE,
        method: 'NotifyStatus', params: {
          [`${TYPES[role].toLowerCase()}:${components[role].id}`]: { value, last_update_ts: now / 1000, ...(source ? { source } : {}) },
        } })), {});
    },
    command(role, value, extra = {}) {
      return adapter.rpc(`${TYPES[role]}.Set`, { owner: 'service:0', role, value }, { mutation: true, ...extra });
    },
  };
}

test('both Shelly metadata layouts commission observations and current/Start control without changing source clocks', async t => {
  for (const metadataInAttributes of [false, true]) await t.test(metadataInAttributes ? 'attributes' : 'configuration', async t => {
    const f = fixture(t, { limiterEnabled: true }, { metadataInAttributes });
    assert.equal(f.adapter.snapshot().controlReady, false);
    await f.ready();
    assert.equal(f.adapter.snapshot().controlReady, true);
    assert.equal(f.adapter.snapshot().currentControlReady, true);
    assert.equal(f.adapter.normalize().connected.value, true);
    const at = f.adapter.snapshot().fields.phase_info.measuredAt;
    f.measuredAt.phase_info = at;
    f.advance(1000);
    await f.command('current_limit', 10);
    await f.refresh();
    assert.equal(f.adapter.snapshot().fields.current_limit.value, 10);
    f.advance(1000);
    await f.command('start_charging', false);
    await f.refresh();
    assert.equal(f.adapter.snapshot().fields.start_charging.value, false);
    assert.deepEqual(f.mutations().map(call => [call.method, call.params.value]), [['Number.Set', 10], ['Boolean.Set', false]]);
    assert.equal(f.adapter.snapshot().fields.phase_info.measuredAt, at);
    assert.equal(Object.hasOwn(f.components.current_limit, 'owner'), !metadataInAttributes, 'Wire metadata is not mutated');
  });
});

test('attribute discovery rejects missing, conflicting or unrelated component authority', async t => {
  const cases = [
    ['missing owner', f => { f.attributes.current_limit.owner = undefined; }],
    ['wrong owner', f => { f.attributes.start_charging.owner = 'service:1'; }],
    ['wrong role', f => { f.attributes.start_charging.role = 'unrelated_permission'; }],
    ['missing access', f => { delete f.attributes.start_charging.access; }],
    ['malformed access', f => { f.attributes.start_charging.access = null; }],
    ['read-only Start', f => { f.attributes.start_charging.access = 'cr'; }],
    ['unreadable physical component', f => { f.attributes.phase_info.access = 'c'; }],
    ['conflicting owner', f => { f.components.start_charging.owner = 'service:1'; }],
    ['conflicting access', f => { f.components.start_charging.owner = 'service:0'; f.components.start_charging.access = 'crw'; f.attributes.start_charging.access = 'cr'; }],
  ];
  for (const [name, modify] of cases) await t.test(name, async t => {
    const f = fixture(t, { limiterEnabled: true }, { metadataInAttributes: true });
    modify(f); await f.ready();
    assert.equal(f.adapter.snapshot().controlReady, false);
    await assert.rejects(f.command('start_charging', true));
    await assert.rejects(f.command('current_limit', 10));
    assert.equal(f.mutations().length, 0);
  });
});

test('attribute permission changes withdraw current writes or all control without hiding independent physical readings', async t => {
  const f = fixture(t, { limiterEnabled: true }, { metadataInAttributes: true });
  await f.ready();
  f.attributes.current_limit.access = 'cr';
  await f.refresh();
  assert.equal(f.adapter.snapshot().controlReady, true);
  assert.equal(f.adapter.snapshot().currentControlReady, false);
  await assert.rejects(f.command('current_limit', 10));
  f.advance(1000);
  await f.command('start_charging', false);
  f.attributes.current_limit.access = 'crw';
  f.attributes.start_charging.access = 'cr';
  await f.refresh();
  assert.equal(f.adapter.snapshot().controlReady, false);
  assert.equal(f.adapter.normalize().powerKw.value, 8.28);
  await assert.rejects(f.command('start_charging', true));
  f.attributes.start_charging.access = 'crw';
  await f.refresh();
  assert.equal(f.adapter.snapshot().currentControlReady, true);
  await f.command('current_limit', 10);
});

test('fresh permissions can commission a previously read-only current role in either firmware layout', async t => {
  for (const metadataInAttributes of [false, true]) await t.test(metadataInAttributes ? 'attributes' : 'configuration', async t => {
    const f = fixture(t, { limiterEnabled: true }, { metadataInAttributes });
    const metadata = metadataInAttributes ? f.attributes.current_limit : f.components.current_limit;
    metadata.access = 'cr';
    await f.ready();
    assert.equal(f.adapter.snapshot().controlReady, true);
    assert.equal(f.adapter.snapshot().currentControlReady, false);
    await assert.rejects(f.command('current_limit', 10));
    metadata.access = 'crw';
    await f.refresh();
    assert.equal(f.adapter.snapshot().currentControlReady, true);
    await f.command('current_limit', 10);
    assert.deepEqual(f.mutations().map(call => [call.method, call.params.value]), [['Number.Set', 10]]);
  });
});

test('correlated current readback keeps a stable 6 A setting usable without rewriting its source clock', async t => {
  const f = fixture(t);
  f.fields.current_limit = 6;
  await f.ready();
  f.notify('current_limit', 6);
  const observedAt = f.adapter.snapshot().fields.current_limit.measuredAt;
  // The native status response uses the original update second while the
  // notification dated the same setting one second later.
  f.measuredAt.current_limit = observedAt - 1000;
  for (let repeat = 0; repeat < 3; repeat++) {
    f.advance(16000);
    assert.equal(f.adapter.snapshot().controlReady, false);
    await f.adapter.refresh();
    const snapshot = f.adapter.snapshot(), field = snapshot.fields.current_limit;
    assert.equal(snapshot.controlReady, true);
    assert.equal(snapshot.identificationReady, true);
    assert.equal(field.value, 6);
    assert.equal(field.measuredAt, observedAt, 'No new source event or instruction is invented');
    assert.equal(field.readback.measuredAt, observedAt - 1000, 'The actual RPC source clock is preserved too');
    assert.equal(field.readback.receivedAt, snapshot.readAt);
    assert.equal(field.readback.requestedAt, snapshot.readAt);
    assert.equal(f.adapter.normalize(null).currentA.value, 6);
  }
  assert.equal(f.mutations().length, 0, 'Reconciliation must not change the native setting');
});

test('matching older work-state and start-permission replies preserve connection evidence across refreshes', async t => {
  for (const [role, value] of [['work_state', 'charger_wait'], ['start_charging', true]]) await t.test(role, async t => {
    const f = fixture(t); await f.ready();
    f.notify(role, value);
    const before = f.adapter.snapshot(), observedAt = before.fields[role].measuredAt;
    f.measuredAt[role] = observedAt - 1000;
    for (let repeat = 0; repeat < 3; repeat++) {
      f.advance(16000);
      await f.adapter.refresh();
      const snapshot = f.adapter.snapshot(), field = snapshot.fields[role];
      assert.equal(snapshot.controlReady, true);
      assert.equal(f.adapter.normalize().connected.value, true);
      assert.deepEqual(snapshot.session, before.session, 'A readback cannot invent another physical connection');
      assert.equal(field.measuredAt, observedAt);
      assert.equal(field.readback.measuredAt, observedAt - 1000);
      assert.equal(field.receivedAt, snapshot.readAt);
    }
    assert.equal(f.mutations().length, 0);
  });
});

test('control read failures keep physical connection and metering observable while commands remain blocked', async t => {
  for (const failing of ['control components', 'Schedule.List']) await t.test(failing, async t => {
    const f = fixture(t); await f.ready();
    const originalSession = f.adapter.snapshot().session, publish = f.client.publish;
    f.client.publish = (topic, payload, options, done) => {
      const frame = JSON.parse(payload);
      if (!(failing === 'control components' ? frame.method === 'Shelly.GetComponents' && frame.params.keys.includes('number:200')
        : frame.method === failing)) return publish(topic, payload, options, done);
      done?.();
      queueMicrotask(() => f.client.emit('message', `${frame.src}/rpc`, Buffer.from(JSON.stringify({
        id: frame.id, src: DEVICE, dst: frame.src, error: { code: -1, message: 'Synthetic read failure' },
      })), {}));
    };
    f.advance(16000);
    f.fields.work_state = 'charger_wait';
    f.fields.phase_info = { ...f.fields.phase_info, total_power: 0, ...Object.fromEntries(
      ['phase_a', 'phase_b', 'phase_c'].map(phase => [phase, { voltage: 230, current: 0, power: 0 }])) };
    await f.adapter.refresh();
    const snapshot = f.adapter.snapshot(), telemetry = f.adapter.normalize();
    assert.equal(snapshot.controlReady, false);
    assert.equal(snapshot.error, 'evse-rpc-rejected');
    assert.equal(telemetry.connected.value, true);
    assert.equal(telemetry.charging.value, false);
    assert.equal(telemetry.powerKw.value, 0);
    assert.equal(telemetry.powerKw.available, true);
    assert.deepEqual(snapshot.session, originalSession);
    await assert.rejects(f.command('start_charging', true));
    assert.equal(f.mutations().length, 0);
    f.client.publish = publish;
    await f.refresh();
    assert.equal(f.adapter.snapshot().controlReady, true);
    assert.equal(f.adapter.snapshot().error, null);
  });
});

test('a timed-out current read does not delay independent physical state or meter observations', async t => {
  const f = fixture(t); await f.ready();
  const originalSession = f.adapter.snapshot().session, publish = f.client.publish;
  let observed;
  const physicalRead = new Promise(resolve => { observed = resolve; });
  f.client.publish = (topic, payload, options, done) => {
    const frame = JSON.parse(payload);
    if (frame.method === 'Shelly.GetComponents' && frame.params.keys.includes('number:200')) { done?.(); return; }
    publish(topic, payload, options, done);
    if (frame.method === 'Shelly.GetComponents' && frame.params.keys.includes('object:203')) queueMicrotask(observed);
  };
  f.advance(16000);
  // The RPC timeout is intentionally unref'ed in production. Keep this
  // fixture alive until that actual deadline, even if refresh starts late
  // under load. A separate one-shot timer could expire before the RPC does.
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const refresh = f.adapter.refresh();
  await physicalRead;
  assert.equal(f.adapter.normalize().connected.value, true, 'Work-state readback arrives before the unrelated timeout');
  assert.equal(f.adapter.normalize().powerKw.available, true);
  assert.equal(f.adapter.snapshot().controlReady, false);
  await refresh;
  assert.equal(f.adapter.snapshot().error, 'evse-read-timeout');
  const timeoutEvidence = f.adapter.snapshot().lastRpcTimeout;
  assert.equal(timeoutEvidence.method, 'Shelly.GetComponents'); assert.equal(timeoutEvidence.role, null);
  assert.equal(timeoutEvidence.requestedAt, f.now()); assert.equal(timeoutEvidence.timedOutAt, f.now());
  assert.ok(timeoutEvidence.elapsedMs >= 9900); assert.ok(timeoutEvidence.timerOverrunMs >= 0);
  assert.deepEqual(Object.keys(timeoutEvidence).sort(), ['elapsedMs', 'method', 'requestedAt', 'role', 'timedOutAt', 'timerOverrunMs']);
  assert.equal(f.adapter.normalize().connected.value, true);
  assert.deepEqual(f.adapter.snapshot().session, originalSession);
  await assert.rejects(f.command('start_charging', true));
  assert.equal(f.mutations().length, 0);
  f.client.publish = publish; await f.refresh();
  assert.equal(f.adapter.snapshot().error, null);
  assert.equal(f.adapter.snapshot().controlReady, true);
  assert.deepEqual(f.adapter.snapshot().lastRpcTimeout, timeoutEvidence, 'Successful polling retains the last failure evidence');
  f.client.emit('offline'); await f.ready();
  assert.equal(f.adapter.snapshot().lastRpcTimeout, null, 'A new MQTT generation starts fresh diagnostics');
});

for (const boundary of ['matching', 'matching reordered keys', 'contrary notification', 'intervening contradiction', 'partial notification', 'invalid notification', 'equal clock', 'older clock', 'new session'])
test(`physical readback after a newer notification preserves source and session order: ${boundary}`, async t => {
  const f = fixture(t);
  for (const role of Object.keys(TYPES)) f.measuredAt[role] = NOW;
  await f.ready();
  const publish = f.client.publish, held = [];
  f.client.publish = (topic, payload, options, done) => {
    const frame = JSON.parse(payload);
    if (frame.method === 'Shelly.GetComponents' && frame.params.keys.includes('object:203')) { held.push(frame); done?.(); return; }
    publish(topic, payload, options, done);
  };
  f.advance(1000);
  const refreshing = f.adapter.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(held.length, 1);
  f.advance(1000);
  const measuredAt = boundary === 'equal clock' ? NOW : boundary === 'older clock' ? NOW - 1000 : f.now();
  const original = structuredClone(f.adapter.snapshot().fields.phase_info), value = { ...structuredClone(f.fields.phase_info), total_power: 2.4,
    ...Object.fromEntries(['phase_a', 'phase_b', 'phase_c'].map(phase => [phase, { voltage: 230, current: 3.5, power: .8 }])) };
  f.advance(1000);
  const notification = boundary === 'contrary notification' ? { ...value, total_power: 3 }
    : boundary === 'partial notification' ? { total_power: 2.4 }
      : boundary === 'invalid notification' ? { ...value, phase_a: { voltage: 999, current: 3.5, power: .8 } } : value;
  f.client.emit('message', `${PREFIX}/events/rpc`, Buffer.from(JSON.stringify({ src: DEVICE,
    method: 'NotifyStatus', params: { ts: (NOW + 2030) / 1000, 'object:203': { value: notification } } })), {});
  if (boundary === 'intervening contradiction') for (const update of [{ ...value, total_power: 3 }, value]) {
    f.advance(100);
    f.client.emit('message', `${PREFIX}/events/rpc`, Buffer.from(JSON.stringify({ src: DEVICE,
      method: 'NotifyStatus', params: { ts: f.now() / 1000, 'object:203': { value: update } } })), {});
  }
  if (boundary === 'new session') {
    f.notify('work_state', 'charger_free');
    f.notify('work_state', 'charger_insert');
  }
  f.advance(1000);
  const frame = held[0], receivedAt = f.now();
  const replyValue = boundary === 'matching reordered keys' ? Object.fromEntries(Object.entries(value).reverse()) : value;
  f.client.emit('message', `${frame.src}/rpc`, Buffer.from(JSON.stringify({ id: frame.id, src: DEVICE, dst: frame.src,
    result: f.componentReply(frame, { phase_info: { value: replyValue, last_update_ts: measuredAt / 1000 } }) })), {});
  await refreshing;
  const physical = f.adapter.snapshot().fields.phase_info;
  if (!boundary.startsWith('matching')) {
    assert.equal(physical.measuredAt, original.measuredAt);
    assert.equal(physical.receivedAt, original.receivedAt);
    assert.deepEqual(physical.value, original.value);
    if (boundary.includes('partial') || boundary.includes('invalid')) assert.equal(f.adapter.normalize().powerKw.available, false);
    assert.equal(f.mutations().length, 0);
    return;
  }
  assert.equal(physical.measuredAt, measuredAt, 'The complete native source measurement advances immediately');
  assert.equal(physical.receivedAt, receivedAt);
  assert.deepEqual(physical.value, value);
  assert.equal(f.adapter.normalize().powerKw.value, 2.4);
  assert.equal(f.adapter.normalize().powerKw.available, true);
  assert.equal(f.mutations().length, 0);
});

test('a missed ordinary read retains a still-fresh accepted Stop without granting commands', async t => {
  const f = fixture(t);
  for (const role of Object.keys(TYPES)) f.measuredAt[role] = NOW;
  f.fields.work_state = 'charger_wait';
  f.fields.phase_info = { ...f.fields.phase_info, total_power: 0, ...Object.fromEntries(
    ['phase_a', 'phase_b', 'phase_c'].map(phase => [phase, { voltage: 230, current: 0, power: 0 }])) };
  await f.ready(); f.advance(1000);
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
  t.after(() => controller.close());
  const plan = { id: 'waiting', deadlineAt: NOW + 7200_000, periods: [{ startAt: NOW + 3600_000, endAt: null }] };
  await controller.update({ enabled: true, plan });
  f.notify('phase_info', f.fields.phase_info);
  assert.equal(controller.status().pauseConfirmed, true);
  const acceptedAt = controller.status().lastStartAt;
  const publish = f.client.publish;
  f.client.publish = (topic, payload, options, done) => {
    if (JSON.parse(payload).method === 'Schedule.List') { done?.(); return; }
    publish(topic, payload, options, done);
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.advance(3000);
  const refreshing = controller.update({ enabled: true, plan });
  await new Promise(resolve => setImmediate(resolve));
  const evidence = structuredClone(f.adapter.snapshot().fields);
  f.advance(10000); t.mock.timers.tick(10000); await refreshing;
  assert.equal(f.adapter.snapshot().error, 'evse-read-timeout');
  assert.equal(f.adapter.snapshot().observationReady, true);
  assert.equal(f.adapter.snapshot().controlReady, false);
  const before = f.mutations().length;
  await assert.rejects(f.command('start_charging', true), { code: 'evse-control-unavailable' });
  const view = controller.status();
  assert.equal(view.phase, 'waiting');
  assert.equal(view.ownsInstruction, true, 'A missed query is not contrary evidence of the accepted Stop');
  assert.equal(view.pauseConfirmed, true);
  assert.equal(view.confirmed, true); assert.equal(view.scheduleConfirmed, true);
  assert.equal(view.lastStartAt, acceptedAt);
  assert.deepEqual(view.snapshot.fields, evidence, 'Timeout does not renew measurement or receipt clocks');
  assert.equal(f.mutations().length, before);
  f.advance(16000);
  assert.equal(controller.status().ownsInstruction, false, 'Original instruction evidence still expires');
  assert.equal(controller.status().pauseConfirmed, false);
  f.client.publish = publish;
  f.measuredAt.phase_info = f.now();
  await f.adapter.refresh();
  assert.equal(controller.status().pauseConfirmed, true, 'A normal matching native read restores confirmation');
  assert.equal(f.mutations().length, before, 'Recovery does not rewrite Stop');
  f.client.emit('offline');
  assert.equal(controller.status().ownsInstruction, false);
});

test('an active identification keeps fresh observations through a missed query without extending its attempt', async t => {
  const f = fixture(t);
  for (const role of Object.keys(TYPES)) f.measuredAt[role] = NOW;
  await f.ready(); f.advance(1000);
  const request = { id: 'existing-probe', connectedAt: f.adapter.snapshot().session.connectedAt,
    phase: 'charging', mode: 'probe', probeUntil: NOW + 30000, returnStartAt: NOW + 60000 };
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    getIdentification: () => request });
  t.after(() => controller.close());
  await controller.update({ enabled: true });
  assert.deepEqual(controller.status().identification, request);
  const publish = f.client.publish;
  f.client.publish = (topic, payload, options, done) => {
    const frame = JSON.parse(payload);
    if (frame.method === 'Shelly.GetComponents' && frame.params.keys.includes('number:200')) { done?.(); return; }
    publish(topic, payload, options, done);
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const before = f.mutations().length;
  f.advance(3000);
  const update = controller.update({ enabled: true });
  await new Promise(resolve => setImmediate(resolve));
  const evidence = structuredClone(f.adapter.snapshot().fields);
  f.advance(10000); t.mock.timers.tick(10000); await update;
  const view = controller.status();
  assert.equal(view.snapshot.controlReady, false);
  assert.equal(view.snapshot.identificationReady, true);
  assert.equal(view.snapshot.identificationCurrentReady, true);
  assert.deepEqual(view.identification, request);
  assert.deepEqual(view.snapshot.fields, evidence);
  await assert.rejects(f.command('start_charging', true), { code: 'evse-control-unavailable' });
  assert.equal(f.mutations().length, before);
  f.advance(16000);
  assert.equal(f.adapter.snapshot().identificationReady, false, 'Actual evidence expiry still interrupts availability');
  f.client.emit('offline');
  assert.equal(f.adapter.snapshot().identificationReady, false);
});

test('read publication failures and lost write replies retain distinct outcomes', async t => {
  const f = fixture(t); await f.ready();
  const publish = f.client.publish;
  for (const throws of [false, true]) {
    f.client.publish = (_topic, _payload, _options, done) => {
      if (throws) throw Error('Synthetic transport failure');
      done(Error('Synthetic transport failure'));
    };
    await assert.rejects(f.adapter.rpc('Service.GetStatus', { id: 0 }), { code: 'evse-read-unavailable' });
    await assert.rejects(f.command('start_charging', false), { code: 'evse-publish-unconfirmed' });
  }
  f.client.publish = publish; await f.refresh();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.client.publish = (_topic, _payload, _options, done) => done?.();
  const command = assert.rejects(f.command('start_charging', false), { code: 'evse-command-unconfirmed' });
  await Promise.resolve();
  t.mock.timers.tick(10000);
  await command;
  assert.equal(f.adapter.snapshot().lastRpcTimeout.method, 'Boolean.Set');
  assert.equal(f.adapter.snapshot().lastRpcTimeout.role, 'start_charging');
});

test('economic pause status requires owned permission and fresh physical no-draw evidence', async t => {
  const f = fixture(t);
  for (const role of Object.keys(TYPES)) f.measuredAt[role] = NOW;
  await f.ready();
  const controller = createShellyController({ adapter: f.adapter, canControl: () => true,
    clock: () => f.adapter.snapshot().readAt });
  t.after(() => controller.close());
  f.advance(1000);
  const plan = { id: 'synthetic-economic-pause', deadlineAt: NOW + 3_600_000,
    periods: [{ startAt: NOW + 60_000, endAt: null }] };
  await controller.update({ enabled: true, plan });
  assert.equal(f.fields.start_charging, false);
  assert.equal(controller.status().phase, 'waiting');
  assert.equal(controller.status().ownsInstruction, true);
  assert.equal(controller.status().pauseConfirmed, false, 'Native permission alone does not prove stopped draw');
  const stopped = { ...f.fields.phase_info, total_power: 0, ...Object.fromEntries(
    ['phase_a', 'phase_b', 'phase_c'].map(phase => [phase, { voltage: 230, current: 0, power: 0 }])) };
  f.notify('work_state', 'charger_wait');
  f.notify('phase_info', stopped);
  assert.equal(controller.status().pauseConfirmed, true);
  assert.equal(controller.status().nativeExpiry, false);
  assert.equal(controller.status().owned, null, 'Economic waiting invents no identification restoration obligation');
  f.advance(16000); await f.adapter.refresh();
  assert.equal(controller.status().ownsInstruction, true);
  assert.equal(controller.status().pauseConfirmed, false, 'A correlated read does not renew physical measurement age');
  f.notify('phase_info', stopped);
  assert.equal(controller.status().pauseConfirmed, true);
  f.notify('start_charging', false);
  assert.equal(controller.status().ownsInstruction, false, 'A newer native Stop supersedes economic ownership immediately');
  assert.equal(controller.status().pauseConfirmed, false);
});

test('unsolicited same-clock setting notifications cannot renew expired receipt evidence', async t => {
  const f = fixture(t); await f.ready();
  f.advance(16000);
  for (const [role, type] of Object.entries(TYPES)) {
    if (role === 'phase_info') continue;
    f.client.emit('message', `${PREFIX}/events/rpc`, Buffer.from(JSON.stringify({ src: DEVICE,
      method: 'NotifyStatus', params: { [`${type.toLowerCase()}:${f.components[role].id}`]:
        { value: f.fields[role], last_update_ts: NOW / 1000 } } })), {});
    assert.equal(f.adapter.snapshot().fields[role].receivedAt, NOW);
  }
  assert.equal(f.adapter.snapshot().controlReady, false);
  await assert.rejects(f.command('start_charging', true));
  await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().controlReady, true, 'Only a new correlated read confirms the current settings');
});

for (const [role, first, last] of [['work_state', 'charger_pause', 'charger_end'],
  ['start_charging', false, true], ['current_limit', 6, 14]])
for (const matching of [true, false])
test(`same-timestamp ${role} changes require readback of the final value; matching ${matching}`, async t => {
  const f = fixture(t); await f.ready();
  const session = f.adapter.snapshot().session;
  f.advance(2000);
  const eventAt = NOW + 1550, receivedAt = f.now();
  const notify = value => f.client.emit('message', `${PREFIX}/events/rpc`, Buffer.from(JSON.stringify({ src: DEVICE,
    method: 'NotifyStatus', params: { ts: eventAt / 1000,
      [`${TYPES[role].toLowerCase()}:${f.components[role].id}`]: { value, source: 'sys' } } })), {});
  notify(first); notify(last);
  assert.equal(f.adapter.snapshot().controlReady, false);
  const saved = [...f.saved.values()].find(value => value.notificationPending?.[role]);
  assert.equal(saved.notificationPending[role].value, last, 'Equal source timestamps cannot discard a distinct later delta');
  assert.equal(saved.notificationPending[role].eventAt, eventAt);
  assert.equal(saved.notificationPending[role].receivedAt, receivedAt);
  f.fields[role] = matching ? last : first;
  f.measuredAt[role] = NOW + 1000; // Native last-change clocks have whole-second precision.
  f.commandSources[role] = 'sys';
  await f.adapter.refresh({ force: true });
  const snapshot = f.adapter.snapshot();
  assert.equal(snapshot.controlReady, matching, 'Only a post-event matching native query clears the guard');
  assert.equal(snapshot.notificationPending.includes(role), !matching);
  assert.equal(snapshot.fields[role].measuredAt, NOW + 1000);
  assert.equal(snapshot.fields[role].readback.receivedAt, receivedAt);
  assert.equal(snapshot.session.sessionId, session.sessionId);
  assert.equal(f.mutations().length, 0);
  if (matching) {
    notify(last);
    assert.equal(f.adapter.snapshot().controlReady, true, 'An exact duplicate cannot manufacture another change');
  }
});

for (const [role, first, last] of [['work_state', 'charger_pause', 'charger_end'],
  ['start_charging', false, true], ['current_limit', 6, 16]])
test(`a query between same-timestamp ${role} changes cannot confirm the final value`, async t => {
  const f = fixture(t); await f.ready();
  for (const key of Object.keys(TYPES)) f.measuredAt[key] = NOW;
  f.advance(2000);
  const eventAt = NOW + 1550;
  const notify = value => f.client.emit('message', `${PREFIX}/events/rpc`, Buffer.from(JSON.stringify({ src: DEVICE,
    method: 'NotifyStatus', params: { ts: eventAt / 1000,
      [`${TYPES[role].toLowerCase()}:${f.components[role].id}`]: { value, source: 'sys' } } })), {});
  const publish = f.client.publish;
  let release, announced;
  const requested = new Promise(resolve => { announced = resolve; });
  f.client.publish = (topic, payload, options, done) => {
    const frame = JSON.parse(payload);
    if (frame.method !== 'Shelly.GetComponents' || !frame.params.keys.includes(`${TYPES[role].toLowerCase()}:${f.components[role].id}`))
      return publish(topic, payload, options, done);
    f.client.publish = publish; done?.();
    const result = f.componentReply(frame, { [role]: { value: last, source: 'sys', last_update_ts: (NOW + 1000) / 1000 } });
    release = () => f.client.emit('message', `${frame.src}/rpc`, Buffer.from(JSON.stringify({ id: frame.id, src: DEVICE, dst: frame.src, result })), {});
    announced();
  };
  notify(first);
  const refresh = f.adapter.refresh({ force: true }); await requested;
  notify(last);
  release(); await refresh;
  assert.equal(f.adapter.snapshot().controlReady, false, 'A matching value cannot rescue a query revoked by a later delta');
  await assert.rejects(f.command('start_charging', true));
  assert.equal(f.mutations().length, 0);
  f.fields[role] = last; f.measuredAt[role] = NOW + 1000; f.commandSources[role] = 'sys';
  await f.adapter.refresh({ force: true });
  assert.equal(f.adapter.snapshot().controlReady, true);
});

test('an older contradictory current reply blocks commands until a matching readback arrives', async t => {
  const f = fixture(t); await f.ready();
  f.notify('current_limit', 6);
  const before = f.adapter.snapshot().fields.current_limit;
  f.fields.current_limit = 16; f.measuredAt.current_limit = NOW;
  await f.refresh();
  assert.equal(f.adapter.snapshot().controlReady, false);
  assert.equal(f.adapter.snapshot().error, 'conflicting-evse-reading');
  assert.deepEqual(f.adapter.snapshot().fields.current_limit, before);
  await assert.rejects(f.command('start_charging', true));
  f.fields.current_limit = 6;
  await f.refresh();
  assert.equal(f.adapter.snapshot().controlReady, true);
  assert.equal(f.adapter.snapshot().error, null);
  assert.equal(f.adapter.snapshot().fields.current_limit.measuredAt, before.measuredAt);
  assert.equal(f.mutations().length, 0);
});

test('recovery waits for all setting readbacks while a healthy refresh keeps existing readiness', async t => {
  for (const recovering of [false, true]) await t.test(recovering ? 'conflicting readback recovery' : 'healthy polling', async t => {
    const f = fixture(t); await f.ready();
    f.notify('current_limit', 6);
    if (recovering) {
      f.fields.current_limit = 16; f.measuredAt.current_limit = NOW;
      await f.refresh();
      assert.equal(f.adapter.snapshot().controlReady, false);
      f.fields.current_limit = 6;
    }
    const publish = f.client.publish;
    let releaseCurrent, releaseWork, currentRequested, workRequested;
    const currentPending = new Promise(resolve => { currentRequested = resolve; });
    const workPending = new Promise(resolve => { workRequested = resolve; });
    f.client.publish = (topic, payload, options, done) => {
      const frame = JSON.parse(payload);
      if (frame.method !== 'Shelly.GetComponents') return publish(topic, payload, options, done);
      const release = () => publish(topic, payload, options, done);
      if (frame.params.keys.includes('number:200')) { releaseCurrent = release; currentRequested(); }
      else { releaseWork = release; workRequested(); }
    };
    const refresh = f.adapter.refresh(); await currentPending;
    assert.equal(f.adapter.snapshot().controlReady, !recovering);
    if (recovering) {
      assert.equal(f.adapter.snapshot().error, 'conflicting-evse-reading');
      await assert.rejects(f.command('start_charging', true));
    }
    releaseCurrent(); await workPending;
    assert.equal(f.adapter.snapshot().controlReady, !recovering, 'A partial recovery must not reopen command admission');
    if (recovering) await assert.rejects(f.command('start_charging', true));
    releaseWork(); await refresh;
    assert.equal(f.adapter.snapshot().controlReady, true);
    assert.equal(f.adapter.snapshot().error, null);
    assert.equal(f.mutations().length, 0);
  });
});

test('a conflicting native event during refresh cannot be cleared by the remaining successful replies', async t => {
  for (const heldKey of ['number:200', 'enum:202']) await t.test(heldKey, async t => {
    const f = fixture(t); await f.ready();
    const publish = f.client.publish;
    let release, announced;
    const requested = new Promise(resolve => { announced = resolve; });
    f.client.publish = (topic, payload, options, done) => {
      const frame = JSON.parse(payload);
      if (frame.method !== 'Shelly.GetComponents' || !frame.params.keys.includes(heldKey)) return publish(topic, payload, options, done);
      f.client.publish = publish;
      release = () => publish(topic, payload, options, done); announced();
    };
    const refresh = f.adapter.refresh(); await requested;
    f.client.emit('message', `${PREFIX}/events/rpc`, Buffer.from(JSON.stringify({ src: DEVICE,
      method: 'NotifyStatus', params: { 'number:200': { value: 6, last_update_ts: NOW / 1000 } } })), {});
    assert.equal(f.adapter.snapshot().controlReady, false);
    release(); await refresh;
    assert.equal(f.adapter.snapshot().controlReady, false);
    assert.equal(f.adapter.snapshot().error, 'conflicting-evse-reading');
    await assert.rejects(f.command('start_charging', true));
    await f.adapter.refresh();
    assert.equal(f.adapter.snapshot().controlReady, true, 'A subsequent complete healthy refresh can recover');
  });
});

test('a native event during a pending query fences its delayed setting reply even at the same value', async t => {
  for (const [role, initial, value] of [['current_limit', 6, 6], ['current_limit', 6, 16],
    ['start_charging', false, false], ['start_charging', false, true],
    ['work_state', 'charger_wait', 'charger_wait'], ['work_state', 'charger_wait', 'charger_charging']]) await t.test(`${role}: ${value}`, async t => {
    const f = fixture(t); f.fields[role] = initial; await f.ready();
    const publish = f.client.publish;
    let release, announced;
    const requested = new Promise(resolve => { announced = resolve; });
    f.client.publish = (topic, payload, options, done) => {
      const frame = JSON.parse(payload);
      if (frame.method !== 'Shelly.GetComponents' || !frame.params.keys.includes(`${TYPES[role].toLowerCase()}:${f.components[role].id}`)) return publish(topic, payload, options, done);
      f.client.publish = publish;
      done?.();
      release = () => f.client.emit('message', `${frame.src}/rpc`, Buffer.from(JSON.stringify({
        id: frame.id, src: DEVICE, dst: frame.src, result: f.componentReply(frame, { [role]: { value: initial, last_update_ts: NOW / 1000 } }),
      })), {});
      announced();
    };
    const refresh = f.adapter.refresh();
    await requested;
    f.notify(role, value);
    const observed = f.adapter.snapshot().fields[role];
    f.advance(16000);
    release(); await refresh;
    assert.deepEqual(f.adapter.snapshot().fields[role], observed);
    assert.equal(f.adapter.snapshot().controlReady, false, 'A delayed query cannot refresh a later native event');
    await assert.rejects(f.command('start_charging', true));
    assert.equal(f.mutations().length, 0);
  });
});

test('a reply from a disconnected MQTT generation cannot confirm the new connection', async t => {
  const f = fixture(t); await f.ready();
  const publish = f.client.publish;
  let release, announced;
  const requested = new Promise(resolve => { announced = resolve; });
  f.client.publish = (topic, payload, options, done) => {
    const frame = JSON.parse(payload);
    if (frame.method !== 'Shelly.GetComponents' || !frame.params.keys.includes('number:200')) return publish(topic, payload, options, done);
    done?.();
    release = () => f.client.emit('message', `${frame.src}/rpc`, Buffer.from(JSON.stringify({
      id: frame.id, src: DEVICE, dst: frame.src, result: f.componentReply(frame, { current_limit: { value: 6, last_update_ts: NOW / 1000 } }),
    })), {});
    announced();
  };
  const refresh = f.adapter.refresh(); await requested;
  const before = f.adapter.snapshot().fields.current_limit;
  f.client.emit('offline'); await refresh;
  f.client.emit('connect');
  release();
  assert.deepEqual(f.adapter.snapshot().fields.current_limit, before);
  assert.equal(f.adapter.snapshot().controlReady, false);
  f.client.emit('offline'); await f.adapter.refresh();
});

test('a setting query started before command dispatch cannot refresh the pre-command value', async t => {
  const f = fixture(t, { limiterEnabled: true });
  await f.ready();
  const publish = f.client.publish;
  let release, announced;
  const requested = new Promise(resolve => { announced = resolve; });
  f.client.publish = (topic, payload, options, done) => {
    const frame = JSON.parse(payload);
    if (frame.method !== 'Shelly.GetComponents' || !frame.params.keys.includes('number:200')) return publish(topic, payload, options, done);
    f.client.publish = publish; done?.();
    release = () => f.client.emit('message', `${frame.src}/rpc`, Buffer.from(JSON.stringify({
      id: frame.id, src: DEVICE, dst: frame.src, result: f.componentReply(frame, { current_limit: { value: 16, last_update_ts: NOW / 1000 } }),
    })), {});
    announced();
  };
  const refresh = f.adapter.refresh(); await requested;
  f.advance(1000); await f.command('current_limit', 6);
  const before = f.adapter.snapshot().fields.current_limit;
  f.advance(16000); release(); await refresh;
  assert.deepEqual(f.adapter.snapshot().fields.current_limit, before);
  assert.equal(f.adapter.snapshot().controlReady, false);
  await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().fields.current_limit.value, 6);
  assert.equal(f.adapter.snapshot().controlReady, true);
});

test('Shelly discovers basic control without manual commissioning or current-step metadata', async t => {
  const f = fixture(t);
  delete f.components.current_limit.meta.ui.step;
  await f.ready();
  assert.equal(f.adapter.snapshot().controlReady, true);
  assert.equal(f.adapter.snapshot().pluggedIn, true);
  assert.equal(f.mutations().length, 0, 'discovery must never commission by actuating equipment');
  await f.command('start_charging', false);
  assert.deepEqual(f.mutations().map(call => [call.method, call.params.value]), [['Boolean.Set', false]]);
  await assert.rejects(f.command('current_limit', 10));
  assert.equal(f.mutations().length, 1, 'Explicitly disabled current adjustment cannot authorize an ordinary numeric write');
});

test('basic start/stop preserves native load balancing and native settings', async t => {
  const f = fixture(t);
  f.service.auto_balance = { enable: true, max_current: 20, em_ip: '192.0.2.4' };
  f.service.auto_charge = false;
  f.service.global_charge_limit = 18;
  f.service.global_time_limit = 120;
  const settings = structuredClone(f.service);
  await f.ready();
  assert.equal(f.adapter.snapshot().controlReady, true);
  await f.command('start_charging', false);
  await f.command('start_charging', true);
  assert.deepEqual(f.service, settings);
  assert.ok(f.mutations().every(call => call.method === 'Boolean.Set'));
  await assert.rejects(f.command('current_limit', 10));
});

test('native insert establishes a connected noncharging session with Auto charge disabled', async t => {
  const f = fixture(t);
  f.service.auto_charge = false;
  f.fields.start_charging = false;
  f.fields.work_state = 'charger_free';
  f.fields.phase_info = { total_power: 0, total_act_energy: 4,
    ...Object.fromEntries(['phase_a', 'phase_b', 'phase_c'].map(phase => [phase,
      { voltage: 230, current: 0, power: 0 }])) };
  await f.ready();
  assert.equal(f.adapter.snapshot().session.sessionId, null);
  f.notify('work_state', 'charger_insert');
  const inserted = f.adapter.snapshot(), connectedAt = f.now();
  assert.equal(inserted.pluggedIn, true);
  assert.equal(inserted.charging, false);
  assert.equal(inserted.controlReady, true);
  assert.equal(inserted.session.connectedAt, connectedAt);
  assert.equal(inserted.fields.work_state.measuredAt, connectedAt);
  assert.equal(inserted.fields.start_charging.value, false);
  assert.equal(f.adapter.normalize().powerKw.value, 0);
  assert.equal(f.mutations().length, 0, 'A connection observation is not a Start command');
  await f.command('start_charging', true);
  await f.refresh();
  assert.equal(f.adapter.snapshot().charging, false, 'An accepted Start is not proof of charging');
  assert.equal(f.adapter.snapshot().fields.work_state.measuredAt, connectedAt);
  f.notify('work_state', 'charger_wait');
  assert.deepEqual(f.adapter.snapshot().session, inserted.session);
  f.notify('work_state', 'charger_charging');
  assert.deepEqual(f.adapter.snapshot().session, inserted.session);
  assert.equal(f.adapter.snapshot().charging, true);
  assert.equal(f.service.auto_charge, false);
});

async function savedUnrecognizedInsert(t) {
  const prior = fixture(t);
  prior.fields.work_state = 'charger_free';
  await prior.ready();
  prior.notify('work_state', 'unrecognized_insert');
  await prior.adapter.close();
  // Model a current-format native observation saved before this exact enum
  // was qualified. Its later source event did not establish a connection.
  for (const state of prior.saved.values()) state.fields.work_state.value = 'charger_insert';
  return prior.saved;
}

test('fresh exact readback reconciles a saved newly qualified insert once without renewing its source boundary', async t => {
  const saved = await savedUnrecognizedInsert(t);
  const recover = async initialNow => {
    const f = fixture(t, {}, { saved, initialNow });
    f.service.auto_charge = false;
    f.fields.work_state = 'charger_insert';
    f.fields.start_charging = false;
    f.measuredAt.work_state = NOW + 1000;
    await f.ready();
    return f;
  };
  const f = await recover(NOW + 20_000), snapshot = f.adapter.snapshot();
  assert.equal(snapshot.session.connected, true);
  assert.equal(snapshot.session.connectedAt, NOW + 1000);
  assert.equal(snapshot.session.lastDisconnectedAt, NOW);
  assert.equal(snapshot.fields.work_state.measuredAt, NOW + 1000);
  assert.equal(snapshot.fields.work_state.readback.requestedAt, NOW + 20_000);
  for (let poll = 0; poll < 3; poll++) {
    f.advance(16_000); await f.refresh();
    assert.deepEqual(f.adapter.snapshot().session, snapshot.session);
  }
  await f.adapter.close();
  const restarted = await recover(f.now() + 1000);
  assert.deepEqual(restarted.adapter.snapshot().session, snapshot.session);
  assert.equal(restarted.adapter.snapshot().fields.work_state.measuredAt, NOW + 1000);
  assert.equal(f.mutations().length + restarted.mutations().length, 0);
});

test('connection recovery rejects an older matching readback, later disconnect and unknown or fault states', async t => {
  for (const kind of ['older-readback', 'later-disconnect', 'unknown', 'fault']) await t.test(kind, async t => {
    const saved = await savedUnrecognizedInsert(t);
    for (const state of saved.values()) {
      if (kind === 'later-disconnect') state.connection.lastDisconnectedAt = NOW + 2000;
      if (kind === 'unknown') state.fields.work_state.value = 'unknown_future_state';
      if (kind === 'fault') state.fields.work_state.value = 'charger_error';
    }
    const f = fixture(t, {}, { saved, initialNow: NOW + 20_000 });
    f.fields.work_state = kind === 'unknown' ? 'unknown_future_state' : kind === 'fault' ? 'charger_error' : 'charger_insert';
    f.measuredAt.work_state = kind === 'older-readback' ? NOW + 500 : NOW + 1000;
    await f.ready();
    assert.equal(f.adapter.snapshot().session.connected, false);
    assert.equal(f.adapter.snapshot().session.sessionId, null);
    if (kind === 'unknown' || kind === 'fault') {
      assert.equal(f.adapter.snapshot().controlReady, false);
      await assert.rejects(f.command('start_charging', true));
    }
    assert.equal(f.mutations().length, 0);
  });
});

test('connection readback persistence failure rolls back both freshness and the recovered session', async t => {
  const saved = await savedUnrecognizedInsert(t);
  const previous = structuredClone([...saved.values()][0].fields.work_state);
  const set = saved.set.bind(saved);
  saved.set = (key, state) => {
    if (state.connection?.connected) throw Error('Synthetic connection persistence failure');
    return set(key, state);
  };
  const f = fixture(t, {}, { saved, initialNow: NOW + 20_000 });
  f.fields.work_state = 'charger_insert';
  f.measuredAt.work_state = NOW + 1000;
  await f.ready();
  assert.equal(f.adapter.snapshot().session.connected, false);
  assert.deepEqual(f.adapter.snapshot().fields.work_state, previous);
  assert.equal(f.adapter.snapshot().controlReady, false);
  assert.equal([...saved.values()][0].connection.connected, false);
  saved.set = set;
  await f.refresh();
  assert.equal(f.adapter.snapshot().session.connectedAt, NOW + 1000);
  assert.equal(f.adapter.snapshot().session.connected, true);
  assert.equal(f.mutations().length, 0);
});

test('charger_end preserves the physical connection and unknown or fault work states do not invent an unplug', async t => {
  const f = fixture(t);
  await f.ready();
  const connection = f.adapter.snapshot().session;
  f.notify('work_state', 'charger_end');
  assert.equal(f.adapter.snapshot().pluggedIn, true);
  assert.equal(f.adapter.snapshot().charging, false);
  assert.deepEqual(f.adapter.snapshot().session, connection);
  for (const state of ['unknown_future_state', 'charger_error', 'charger_fault']) {
    f.notify('work_state', state);
    assert.equal(f.adapter.snapshot().pluggedIn, null);
    assert.equal(f.adapter.snapshot().charging, null);
    assert.equal(f.adapter.snapshot().identificationReady, false);
    assert.equal(f.adapter.snapshot().controlReady, false);
    assert.deepEqual(f.adapter.snapshot().session, connection);
    await assert.rejects(f.command('start_charging', true));
  }
  f.notify('work_state', 'charger_charging');
  assert.equal(f.adapter.snapshot().session.sessionId, connection.sessionId);
  f.notify('work_state', 'charger_free');
  assert.equal(f.adapter.snapshot().pluggedIn, false);
  assert.equal(f.adapter.snapshot().session.sessionId, null);
});

test('native restrictions withdraw basic control until fresh healthy service evidence', async t => {
  for (const restricted of [{ state: 'stopped' }, { errors: ['overtemperature'] }, { flags: ['charge_limit'] }]) {
    await t.test(JSON.stringify(restricted), async t => {
      const f = fixture(t);
      await f.ready();
      Object.assign(f.serviceStatus, restricted);
      await f.refresh();
      assert.equal(f.adapter.snapshot().controlReady, false);
      await assert.rejects(f.command('start_charging', true));
      assert.equal(f.mutations().length, 0);
      Object.assign(f.serviceStatus, { state: 'running', errors: [], flags: [] });
      await f.refresh();
      assert.equal(f.adapter.snapshot().controlReady, true);
    });
  }
});

test('incompatible device identity, EVSE role ownership, permissions and state vocabulary fail closed', async t => {
  const cases = [
    ['identity', f => { f.info.id = 'different-synthetic-device'; }],
    ['service owner', f => { f.components.start_charging.owner = 'service:1'; }],
    ['start permission', f => { f.components.start_charging.access = 'cr'; }],
    ['electrical permission', f => { f.components.phase_info.access = 'c'; }],
    ['enum states', f => { f.components.work_state.options = ['open', 'closed']; }],
    ['unreadable enum states', f => { delete f.components.work_state.options; }],
  ];
  for (const [name, modify] of cases) await t.test(name, async t => {
    const f = fixture(t); modify(f); await f.ready();
    assert.equal(f.adapter.snapshot().controlReady, false);
    assert.equal(f.adapter.snapshot().pluggedIn, null);
    assert.equal(f.adapter.snapshot().session, null, 'an unsupported role profile cannot establish a physical session');
    await assert.rejects(f.command('start_charging', true));
    assert.equal(f.mutations().length, 0);
  });
});

test('numeric mutations require enabled load management and live supported capabilities', async t => {
  const basic = fixture(t);
  await basic.ready();
  await assert.rejects(basic.command('current_limit', 10));
  assert.equal(basic.mutations().length, 0);

  const managed = fixture(t, { limiterEnabled: true });
  await managed.ready();
  await managed.command('current_limit', 10);
  assert.deepEqual(managed.mutations().map(call => call.params.value), [10]);
  for (const value of [5, 17, 10.5]) await assert.rejects(managed.command('current_limit', value));
  assert.equal(managed.mutations().length, 1);
  managed.service.auto_balance.enable = true;
  await managed.refresh();
  await assert.rejects(managed.command('current_limit', 8));
  assert.equal(managed.mutations().length, 1);
});

test('unsupported numeric capabilities disable current control without blocking basic stop', async t => {
  const cases = [
    ['different step', component => { component.meta.ui.step = 2; }],
    ['null step', component => { component.meta.ui.step = null; }],
    ['string step', component => { component.meta.ui.step = '1'; }],
    ['zero step', component => { component.meta.ui.step = 0; }],
    ['different minimum', component => { component.min = 8; }],
    ['lower native maximum', component => { component.max = 12; }],
    ['read-only current', component => { component.access = 'cr'; }],
  ];
  for (const [name, modify] of cases) await t.test(name, async t => {
    const f = fixture(t, { limiterEnabled: true });
    modify(f.components.current_limit);
    await f.ready();
    assert.equal(f.adapter.snapshot().controlReady, true);
    assert.equal(f.adapter.snapshot().currentControlReady, false);
    await assert.rejects(f.command('current_limit', 10));
    assert.equal(f.mutations().length, 0);
    await f.command('start_charging', false);
    assert.equal(f.mutations().length, 1);
  });
});

test('supported current writes remain available when optional UI step metadata is absent or withdrawn', async t => {
  for (const metadata of ['missing-step', 'missing-ui', 'missing-meta']) await t.test(metadata, async t => {
    const f = fixture(t, { limiterEnabled: true });
    await f.ready();
    assert.equal(f.adapter.snapshot().currentControlReady, true);
    if (metadata === 'missing-step') delete f.components.current_limit.meta.ui.step;
    if (metadata === 'missing-ui') delete f.components.current_limit.meta.ui;
    if (metadata === 'missing-meta') f.components.current_limit.meta = null;
    await f.refresh();
    assert.equal(f.adapter.snapshot().currentControlReady, true);
    await f.command('current_limit', 10);
    assert.deepEqual(f.mutations().map(call => call.params.value), [10]);
    assert.equal(f.fields.current_limit, 10);
    await assert.rejects(f.command('current_limit', 10.5), 'Whole-ampere RPC admission still applies');
    assert.equal(f.mutations().length, 1);
  });
});

test('callers cannot bypass actuation admission by omitting or clearing the mutation flag', async t => {
  const f = fixture(t);
  await f.ready();
  f.serviceStatus.errors = ['overtemperature'];
  await f.refresh();
  for (const options of [undefined, { mutation: false }]) {
    await assert.rejects(f.adapter.rpc('Boolean.Set', { owner: 'service:0', role: 'start_charging', value: true }, options));
    await assert.rejects(f.adapter.rpc('Number.Set', { owner: 'service:0', role: 'current_limit', value: 10 }, options));
  }
  assert.equal(f.mutations().length, 0);
});

test('native current capability changes are rechecked on every refresh', async t => {
  const cases = [
    ['lower maximum', component => { component.max = 12; }],
    ['contradictory step', component => { component.meta.ui.step = 2; }],
    ['read-only current', component => { component.access = 'cr'; }],
    ['component replacement', component => { component.id = 299; }],
    ['service replacement', component => { component.owner = 'service:1'; }],
  ];
  for (const [name, modify] of cases) await t.test(name, async t => {
    const f = fixture(t, { limiterEnabled: true });
    await f.ready();
    assert.equal(f.adapter.snapshot().currentControlReady, true);
    modify(f.components.current_limit);
    await f.refresh();
    assert.equal(f.adapter.snapshot().currentControlReady, false);
    await assert.rejects(f.command('current_limit', 10));
    assert.equal(f.mutations().length, 0);
  });
});

test('source-time-invalid current readback cannot authorize numeric control after publication awaits', async t => {
  const f = fixture(t, { limiterEnabled: true });
  await f.ready();
  await assert.rejects(f.command('current_limit', 10, { beforePublish: async () => {
    f.advance(16000);
    f.measuredAt.current_limit = 0;
    await f.refresh();
  } }));
  assert.equal(f.adapter.snapshot().controlReady, false, 'scheduling must also know the current native current setting');
  assert.equal(f.mutations().length, 0, 'numeric mutation needs its own current-setting evidence');
});

test('native restriction arriving while a mutation awaits publication revokes the command', async t => {
  const f = fixture(t);
  await f.ready();
  await assert.rejects(f.command('start_charging', true, { beforePublish: async () => {
    f.serviceStatus.flags = ['charge_limit'];
    await f.refresh();
  } }));
  assert.equal(f.mutations().length, 0);
});

test('a same-value native current selection supersedes the controller current setting', async t => {
  const f = fixture(t, { limiterEnabled: true, dwellMs: 0 });
  for (const role of Object.keys(TYPES)) f.measuredAt[role] = NOW;
  await f.ready();
  let now = NOW + 1000;
  f.advance(1000);
  const controller = createShellyController({ adapter: f.adapter, canControl: () => true, clock: () => now });
  t.after(() => controller.close());
  await controller.update({ enabled: false, allocation: { allocationA: 8 } });
  assert.equal(f.fields.current_limit, 8);
  f.notify('current_limit', 8);
  now += 1000;
  const before = f.mutations().length;
  await controller.update({ enabled: false, allocation: { allocationA: 16 } });
  assert.equal(f.fields.current_limit, 8, 'later automatic headroom cannot override the newer native selection');
  assert.equal(f.mutations().length, before);
  assert.equal(controller.status().manualCurrentA, 8);
});

test('a native current choice arriving between acceptance and readback retains its ceiling', async t => {
  const f = fixture(t, { limiterEnabled: true, dwellMs: 0 });
  for (const role of Object.keys(TYPES)) f.measuredAt[role] = NOW;
  await f.ready();
  let now = NOW + 1000, selected = false;
  f.advance(1000);
  const controller = createShellyController({ adapter: f.adapter, canControl: () => true, clock: () => now,
    saveState: state => {
      if (!selected && state.pending?.role === 'current_limit' && state.pending.stage === 'accepted') {
        selected = true;
        f.notify('current_limit', state.pending.value);
        now += 1000;
      }
    },
  });
  t.after(() => controller.close());
  await controller.update({ enabled: false, allocation: { allocationA: 8 } });
  assert.equal(f.fields.current_limit, 8);
  const before = f.mutations().length;
  await controller.update({ enabled: false, allocation: { allocationA: 16 } });
  assert.equal(f.fields.current_limit, 8, 'readback must not claim a newer native choice as an owned instruction');
  assert.equal(f.mutations().length, before);
  assert.equal(controller.status().manualCurrentA, 8);
});


test('Shelly snapshot access preserves the last completed acquisition time with a ticking clock', async t => {
  const f = fixture(t); f.setClockStep(1); await f.ready();
  const evaluatedAt = f.now();
  const first = f.adapter.snapshot(), second = f.adapter.snapshot();
  assert.ok(first.readAt <= evaluatedAt, 'A status view cannot create evidence after the runtime evaluation time');
  assert.equal(first.readAt, second.readAt, 'Repeated status access is not acquisition');
  assert.ok(second.fields.work_state.measuredAt <= second.readAt);
  assert.ok(second.fields.work_state.receivedAt <= second.readAt);
  f.advance(1000); await f.adapter.refresh();
  assert.ok(f.adapter.snapshot().readAt > first.readAt);
});

test('Shelly preserves native command source separately from measurement provenance', async t => {
  const f = fixture(t); f.commandSources.start_charging = 'sys'; await f.ready();
  let field = f.adapter.snapshot().fields.start_charging;
  assert.equal(field.source, 'shelly-evse'); assert.equal(field.commandSource, 'sys');
  f.notify('start_charging', false, 'rpc');
  field = f.adapter.snapshot().fields.start_charging;
  assert.equal(field.source, 'shelly-evse'); assert.equal(field.commandSource, 'rpc');
  assert.equal(field.measuredAt, f.now());
  f.notify('start_charging', false);
  assert.equal(f.adapter.snapshot().fields.start_charging.commandSource, null, 'Missing origin is unknown');
});

test('Shelly system permission refresh does not remove automatic ownership but a new RPC stop does', async t => {
  const f = fixture(t); await f.ready();
  const publish = f.client.publish;
  f.client.publish = (...args) => { if (JSON.parse(args[1]).method.endsWith('.Set')) f.advance(1); publish(...args); };
  const controller = createShellyController({ adapter: f.adapter, canControl: () => true, clock: f.now });
  t.after(() => controller.close());
  const plan = { id: 'echo-scheduling', deadlineAt: NOW + 3_600_000,
    periods: [{ startAt: NOW + 60_000, endAt: null }] };
  let view = await controller.update({ enabled: true, plan });
  assert.equal(view.manual, null); assert.equal(f.fields.start_charging, false);
  f.notify('start_charging', false, 'sys'); view = await controller.update({ enabled: true, plan });
  assert.equal(view.manual, null); assert.equal(view.ownsInstruction, true);
  f.notify('start_charging', false, 'rpc'); view = await controller.update({ enabled: true, plan });
  assert.equal(view.manual.kind, 'stop'); assert.equal(view.manual.commandSource, 'rpc');
  assert.equal(view.ownsInstruction, false);
});

test('Shelly minimum-current identification uses live verified RPC capability with economic limiting disabled', async t => {
  const f = fixture(t); await f.ready();
  const publish = f.client.publish;
  f.client.publish = (...args) => { if (JSON.parse(args[1]).method.endsWith('.Set')) f.advance(1); publish(...args); };
  const connectedAt = f.adapter.snapshot().session.connectedAt;
  let request = { id: 'real-rpc-minimum', connectedAt, phase: 'charging', minimumCurrent: true }, saved;
  const controller = createShellyController({ adapter: f.adapter, canControl: () => true, clock: f.now,
    getIdentification: () => request, saveState: value => { saved = structuredClone(value); } });
  t.after(() => controller.close());
  assert.equal(f.adapter.capabilities.currentControl, false);
  assert.equal(f.adapter.snapshot().identificationCurrentReady, true);
  await assert.rejects(f.command('current_limit', 6));
  let view = await controller.update({ enabled: false });
  assert.equal(view.currentTest.phase, 'active'); assert.equal(f.fields.current_limit, 6);
  assert.equal(saved.currentTest.originalCurrentA, 16);
  assert.equal(f.adapter.capabilities.currentControl, false);
  request = null; view = await controller.update({ enabled: false });
  assert.equal(view.currentTest.phase, 'restored'); assert.equal(f.fields.current_limit, 16);
  assert.deepEqual(f.mutations().map(call => [call.method, call.params.value]), [['Number.Set', 6], ['Number.Set', 16]]);
});

test('Shelly scoped minimum and exact restoration do not require optional UI step metadata', async t => {
  for (const metadata of ['missing-step', 'missing-ui', 'missing-meta']) await t.test(metadata, async t => {
    const f = fixture(t); f.fields.current_limit = 12;
    if (metadata === 'missing-step') delete f.components.current_limit.meta.ui.step;
    if (metadata === 'missing-ui') delete f.components.current_limit.meta.ui;
    if (metadata === 'missing-meta') f.components.current_limit.meta = null;
    await f.ready();
    const publish = f.client.publish;
    f.client.publish = (...args) => { if (JSON.parse(args[1]).method.endsWith('.Set')) f.advance(1); publish(...args); };
    let request = { id: 'exact-minimum-without-ui-step', connectedAt: f.adapter.snapshot().session.connectedAt,
      phase: 'charging', minimumCurrent: true }, saved;
    const controller = createShellyController({ adapter: f.adapter, canControl: () => true, clock: f.now,
      getIdentification: () => request, saveState: value => { saved = structuredClone(value); } });
    t.after(() => controller.close());
    assert.equal(f.adapter.snapshot().currentControlReady, true);
    assert.equal(f.adapter.snapshot().identificationCurrentReady, true);
    assert.equal(f.adapter.normalize().identificationCurrentReady, true);
    await assert.rejects(f.command('current_limit', 10), 'Disabled load management still rejects unscoped numeric writes');
    let view = await controller.update({ enabled: false });
    assert.equal(view.currentTest.phase, 'active'); assert.equal(f.fields.current_limit, 6);
    await assert.rejects(f.command('current_limit', 10, { identificationCurrent: {
      ...saved.currentTest, phase: 'restoring', restoreCurrentA: 10,
    } }), 'A scoped restore cannot synthesize an intermediate numeric limit');
    request = null; view = await controller.update({ enabled: false });
    assert.equal(view.currentTest.phase, 'restored'); assert.equal(f.fields.current_limit, 12);
    assert.equal(f.adapter.snapshot().currentControlReady, true);
    assert.deepEqual(f.mutations().map(call => [call.method, call.params.value]), [['Number.Set', 6], ['Number.Set', 12]]);
  });
});

test('Shelly scoped minimum retains writable range and native balancing guards without UI step metadata', async t => {
  const changes = [
    ['missing minimum', f => { delete f.components.current_limit.min; }],
    ['different minimum', f => { f.components.current_limit.min = 7; }],
    ['missing maximum', f => { delete f.components.current_limit.max; }],
    ['invalid range', f => { f.components.current_limit.max = 5; }],
    ['read-only role', f => { f.components.current_limit.access = 'cr'; }],
    ['native balancing', f => { f.service.auto_balance.enable = true; }],
    ['different declared step', f => { f.components.current_limit.meta.ui.step = 2; }],
    ['invalid declared step', f => { f.components.current_limit.meta.ui.step = null; }],
    ['native limit below minimum', f => { f.fields.current_limit = 0; }],
  ];
  for (const [label, change] of changes) await t.test(label, async t => {
    const f = fixture(t); delete f.components.current_limit.meta.ui.step; change(f); await f.ready();
    assert.equal(f.adapter.snapshot().identificationCurrentReady, false);
    const controller = createShellyController({ adapter: f.adapter, canControl: () => true, clock: f.now,
      getIdentification: () => ({ id: 'blocked-without-step', connectedAt: f.adapter.snapshot().session.connectedAt,
        phase: 'charging', minimumCurrent: true }) });
    t.after(() => controller.close());
    await controller.update({ enabled: false });
    assert.equal(f.mutations().filter(call => call.method === 'Number.Set').length, 0);
  });
});

test('Shelly scoped current restoration waits for renewed exact-write capability after metadata changes', async t => {
  const f = fixture(t); f.fields.current_limit = 12; delete f.components.current_limit.meta.ui.step; await f.ready();
  const publish = f.client.publish;
  f.client.publish = (...args) => { if (JSON.parse(args[1]).method.endsWith('.Set')) f.advance(1); publish(...args); };
  let request = { id: 'restoration-capability-loss', connectedAt: f.adapter.snapshot().session.connectedAt,
    phase: 'charging', minimumCurrent: true };
  const controller = createShellyController({ adapter: f.adapter, canControl: () => true, clock: f.now,
    getIdentification: () => request });
  t.after(() => controller.close());
  await controller.update({ enabled: false }); assert.equal(f.fields.current_limit, 6);
  f.components.current_limit.access = 'cr'; request = null;
  let view = await controller.update({ enabled: false });
  assert.equal(view.currentTest.phase, 'active'); assert.equal(view.handoverConfirmed, false);
  assert.equal(f.mutations().length, 1);
  f.components.current_limit.access = 'crw'; view = await controller.update({ enabled: false });
  assert.equal(view.currentTest.phase, 'restored'); assert.equal(f.fields.current_limit, 12);
  assert.equal(f.mutations().length, 2);
});

test('Shelly a same-event readback without source preserves known system provenance but newer missing-source events remain unknown', async t => {
  const f = fixture(t); await f.ready();
  const publish = f.client.publish;
  f.client.publish = (...args) => { if (JSON.parse(args[1]).method.endsWith('.Set')) f.advance(1); publish(...args); };
  const controller = createShellyController({ adapter: f.adapter, canControl: () => true, clock: f.now });
  t.after(() => controller.close());
  const plan = { id: 'source-omission', deadlineAt: NOW + 3_600_000,
    periods: [{ startAt: NOW + 60_000, endAt: null }] };
  await controller.update({ enabled: true, plan });
  f.notify('start_charging', false, 'sys');
  const sourceAt = f.adapter.snapshot().fields.start_charging.measuredAt;
  delete f.commandSources.start_charging;
  let view = await controller.update({ enabled: true, plan });
  assert.equal(view.snapshot.fields.start_charging.commandSource, 'sys');
  assert.equal(view.snapshot.fields.start_charging.measuredAt, sourceAt);
  assert.equal(view.manual, null); assert.equal(view.ownsInstruction, true);
  f.notify('start_charging', false);
  view = await controller.update({ enabled: true, plan });
  assert.equal(view.snapshot.fields.start_charging.commandSource, null);
  assert.equal(view.manual.kind, 'stop'); assert.equal(view.manual.origin, 'unknown');
  assert.equal(view.ownsInstruction, false);
});
