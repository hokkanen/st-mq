import test from 'node:test';
import assert from 'node:assert/strict';
import { createH66Controller, H66_UNRESOLVED_WRITE_MS } from '../src/control/h66.js';
import { createH66Decoder } from '../src/domain/telemetry.js';
import { validateH66ControlState } from '../src/domain/heating-control-state.js';

const values = { '0203': 20, '0212': 44, '0208': 60, '2201': 1 };
const changes = { '0203': 23, '0212': 45, '0208': 61, '2201': 2 };
const settle = async (ready, limit = 100) => {
  for (let i = 0; i < limit && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 5));
};

/** The synthetic gateway holds the first write of `held` past its confirmation
 * deadline and answers status requests from its unchanged cache. */
function rig(t, { held = null } = {}) {
  let now = Date.parse('2026-12-11T20:00:00Z'), controller, holding = held, deliverHeld = null;
  const saved = new Map(), commands = [], events = [], device = { ...values };
  const store = { getState: key => structuredClone(saved.get(key) ?? null),
    setState: (key, value) => { validateH66ControlState(JSON.parse(JSON.stringify(value))); saved.set(key, structuredClone(value)); },
    event: (type, detail) => events.push({ type, detail }) };
  const deviceId = 'synthetic-late-h66', decoder = createH66Decoder({ deviceId });
  const feed = (register, value) => controller.ingest(decoder.decode({
    topic: `${deviceId}/HP/${register}`, payload: String(value), receivedAt: now }));
  controller = createH66Controller({ deviceId, store, clock: () => now,
    tariffFeedback: () => ({ mode: 'normal', verified: true, identity: 'a'.repeat(64) }),
    config: { writeEnabled: true, readbackTimeoutMs: 20, confirmationTimeoutMs: 20 },
    requestSnapshot: async () => { for (const [register, value] of Object.entries(device)) feed(register, value); },
    publish: async (topic, payload, options) => {
      options.beforePublish(); options.onFirstWrite();
      const register = topic.split('/').at(-1), value = Number(payload);
      commands.push({ register, value });
      if (holding && register === holding.register && value === holding.value) {
        holding = null;
        deliverHeld = () => { device[register] = value; feed(register, value); };
        return;
      }
      if (deliverHeld && register === held?.register) return; // Cached reply only.
      queueMicrotask(() => { device[register] = value; feed(register, value); });
    } });
  controller.setConnected(true);
  for (const [register, value] of Object.entries(values)) feed(register, value);
  t.after(() => controller.close());
  return { controller, commands, events, device, saved, feed, key: `h66:control:${deviceId}`,
    advance(ms) { now += ms; }, get now() { return now; },
    deliver() { const deliver = deliverHeld; deliverHeld = null; deliver(); } };
}

for (const register of Object.keys(values))
  test(`${register}: a temporary write delivered after its restore returns to the native value`, async t => {
    const r = rig(t, { held: { register, value: changes[register] } });
    await assert.rejects(r.controller.writeSettings({ [register]: changes[register] },
      { expiresAt: r.now + 60_000 }), { code: 'H66_READBACK_TIMEOUT' });
    await settle(() => !r.controller.status().restorationPending);
    assert.deepEqual(r.controller.status().obligations, {}, 'the cached unchanged report confirmed the restore');
    assert.equal(r.controller.status().phase, 'normal');
    assert.deepEqual(r.saved.get(r.key).unresolvedWrites[register].map(entry => [entry.value, entry.baseline]),
      [[changes[register], values[register]]]);
    r.deliver();
    assert.equal(r.device[register], changes[register]);
    await settle(() => r.device[register] === values[register] && !r.controller.status().restorationPending);
    assert.equal(r.device[register], values[register], 'Normal operation does not silently keep a late controller value');
    const status = r.controller.status();
    assert.deepEqual(status.obligations, {});
    assert.equal(status.externalChangeRevision, 0);
    assert.equal(status.restorationPending, false);
    assert.deepEqual(r.saved.get(r.key).unresolvedWrites[register].map(entry => [entry.value, entry.baseline]),
      [[changes[register], values[register]]], 'an equal write can still be waiting in the gateway');
    assert.deepEqual(r.events.filter(row => row.type === 'h66-late-write-restored').map(row => row.detail.register), [register]);
    assert.equal(r.events.some(row => row.type === 'h66-external-setting-preserved'), false);
  });

test('a panel value different from any unresolved write stays native and becomes the return target', async t => {
  const r = rig(t, { held: { register: '0203', value: 23 } });
  await assert.rejects(r.controller.writeSettings({ '0203': 23 }, { expiresAt: r.now + 60_000 }), { code: 'H66_READBACK_TIMEOUT' });
  await settle(() => !r.controller.status().restorationPending);
  r.device['0203'] = 21; r.feed('0203', 21);
  assert.equal(r.events.some(row => row.type === 'h66-late-write-restored'), false, 'a panel value is not attributed to the controller');
  assert.equal(r.saved.get(r.key).unresolvedWrites['0203'][0].baseline, 21, 'the panel value becomes the return target');
  r.deliver();
  await settle(() => r.device['0203'] === 21 && !r.controller.status().restorationPending);
  assert.equal(r.device['0203'], 21, 'a later delayed controller write restores the panel value, not the old baseline');
  assert.equal(r.controller.status().externalChangeRevision, 0);
});

test('an owned-register panel change is still an external change and rebases unresolved writes', async t => {
  const r = rig(t, { held: { register: '0212', value: 45 } });
  await assert.rejects(r.controller.writeSettings({ '0212': 45 }, { expiresAt: r.now + 60_000 }), { code: 'H66_READBACK_TIMEOUT' });
  await settle(() => !r.controller.status().restorationPending);
  await r.controller.writeSettings({ '0208': 61 }, { expiresAt: r.now + 60_000 });
  await r.controller.restore();
  r.device['0212'] = 46; r.feed('0212', 46);
  assert.equal(r.saved.get(r.key).unresolvedWrites['0212'][0].baseline, 46);
  r.deliver();
  await settle(() => r.device['0212'] === 46 && !r.controller.status().restorationPending);
  assert.equal(r.device['0212'], 46);
  assert.equal(r.events.filter(row => row.type === 'h66-late-write-restored').length, 1);
});

test('an unresolved write stays attributable only within its bounded window', async t => {
  const r = rig(t, { held: { register: '0203', value: 23 } });
  await assert.rejects(r.controller.writeSettings({ '0203': 23 }, { expiresAt: r.now + 60_000 }), { code: 'H66_READBACK_TIMEOUT' });
  await settle(() => !r.controller.status().restorationPending);
  const entry = r.saved.get(r.key).unresolvedWrites['0203'][0];
  assert.equal(entry.until - entry.dispatchedAt, H66_UNRESOLVED_WRITE_MS);
  r.advance(H66_UNRESOLVED_WRITE_MS + 1);
  r.feed('0203', 20);
  assert.equal(r.saved.get(r.key).unresolvedWrites, undefined, 'expired attribution is discarded');
  r.deliver();
  await settle(() => true, 2);
  assert.equal(r.device['0203'], 23, 'beyond the window the reported value is not claimed as a controller write');
  assert.equal(r.events.some(row => row.type === 'h66-late-write-restored'), false);
});

test('a late value the current owner still requests needs no restoration', async t => {
  const r = rig(t, { held: { register: '0203', value: 23 } });
  await assert.rejects(r.controller.writeSettings({ '0203': 23 }, { expiresAt: r.now + 60_000 }), { code: 'H66_READBACK_TIMEOUT' });
  await settle(() => !r.controller.status().restorationPending);
  // The held delivery itself confirms the repeated request for the same value.
  setTimeout(() => r.deliver(), 5);
  await r.controller.writeSettings({ '0203': 23 }, { expiresAt: r.now + 60_000 });
  assert.equal(r.saved.get(r.key).unresolvedWrites['0203'][0].value, 23, 'the confirming readback may belong to the earlier write');
  assert.equal(r.controller.status().obligations['0203'].expected, 23);
  assert.equal(r.events.some(row => row.type === 'h66-late-write-restored' || row.type === 'h66-external-setting-preserved'), false);
});

/** A stalled gateway answers from its cache and later applies every write it
 * received, in order. */
function stalledRig(t) {
  let now = Date.parse('2026-12-11T20:00:00Z'), controller, stalled = true;
  const saved = new Map(), events = [], device = { ...values }, queue = [], deviceId = 'synthetic-stalled-h66';
  const decoder = createH66Decoder({ deviceId });
  const feed = register => controller.ingest(decoder.decode({
    topic: `${deviceId}/HP/${register}`, payload: String(device[register]), receivedAt: now }));
  const report = () => { for (const register of Object.keys(device)) feed(register); };
  const deliver = () => { const [register, value] = queue.shift(); device[register] = value; feed(register); };
  controller = createH66Controller({ deviceId, clock: () => now,
    store: { getState: key => structuredClone(saved.get(key) ?? null),
      setState: (key, value) => { validateH66ControlState(JSON.parse(JSON.stringify(value))); saved.set(key, structuredClone(value)); },
      event: (type, detail) => events.push({ type, detail }) },
    tariffFeedback: () => ({ mode: 'normal', verified: true, identity: 'a'.repeat(64) }),
    config: { writeEnabled: true, readbackTimeoutMs: 20, confirmationTimeoutMs: 20 },
    requestSnapshot: async () => report(),
    publish: async (topic, payload, options) => {
      options.beforePublish(); options.onFirstWrite();
      queue.push([topic.split('/').at(-1), Number(payload)]);
      if (!stalled) queueMicrotask(() => { while (queue.length) deliver(); });
    } });
  controller.setConnected(true); report();
  t.after(() => controller.close());
  return { controller, device, events, queue, deliver, report, resume() { stalled = false; },
    advance(ms) { now += ms; }, get now() { return now; } };
}

for (const register of Object.keys(values))
  test(`${register}: repeated writes held by a stalled gateway never become the native value`, async t => {
    const r = stalledRig(t);
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(r.controller.writeSettings({ [register]: changes[register] }, { expiresAt: r.now + 60_000 }),
        { code: 'H66_READBACK_TIMEOUT' });
      await settle(() => !r.controller.status().restorationPending);
      r.advance(60_000);
    }
    assert.deepEqual(r.queue.map(row => row[1]), [changes[register], values[register], changes[register], values[register]]);
    // Each delivery is processed while the restoring writes it causes still wait.
    while (r.queue.length && r.events.length < 50) {
      r.deliver();
      await settle(() => !r.controller.status().restorationPending && !r.controller.status().lateRestorePending, 12);
      if (r.queue.length <= 2) r.resume();
      r.advance(1000);
    }
    r.report();
    await settle(() => r.device[register] === values[register] && !r.controller.status().lateRestorePending);
    assert.equal(r.device[register], values[register]);
    const status = r.controller.status();
    assert.deepEqual(status.obligations, {});
    assert.equal(status.externalChangeRevision, 0);
    assert.ok(r.events.filter(row => row.type === 'h66-late-write-restored')
      .every(row => row.detail.value === changes[register] && row.detail.baseline === values[register]),
    'the native value is never treated as the controller write to undo');
  });

test('a confirmed override can arrive once more after its restoration', async t => {
  const r = stalledRig(t);
  await assert.rejects(r.controller.writeSettings({ '0208': 50 }, { expiresAt: r.now + 60_000 }), { code: 'H66_READBACK_TIMEOUT' });
  await settle(() => !r.controller.status().restorationPending);
  r.advance(60_000);
  // The first held write confirms the second request; that one is still queued.
  setTimeout(r.deliver, 5);
  await r.controller.writeSettings({ '0208': 50 }, { expiresAt: r.now + 60_000 });
  assert.deepEqual(r.queue.map(row => row[1]), [60, 50]);
  r.deliver(); r.deliver();
  r.resume();
  await settle(() => r.device['0208'] === 60 && !r.controller.status().restorationPending && !r.controller.status().lateRestorePending);
  assert.equal(r.device['0208'], 60);
  assert.deepEqual(r.controller.status().obligations, {});
});

test('repeated reports of a delayed value neither restart its restoration nor count as a native change', async t => {
  const r = rig(t, { held: { register: '0203', value: 23 } });
  await assert.rejects(r.controller.writeSettings({ '0203': 23 }, { expiresAt: r.now + 60_000 }), { code: 'H66_READBACK_TIMEOUT' });
  await settle(() => !r.controller.status().restorationPending);
  r.deliver();
  for (let i = 0; i < 3; i++) r.feed('0203', 23);
  await settle(() => r.device['0203'] === 20 && !r.controller.status().lateRestorePending);
  assert.equal(r.device['0203'], 20);
  assert.equal(r.controller.status().externalChangeRevision, 0);
  assert.equal(r.events.filter(row => row.type === 'h66-late-write-restored').length, 1);
});

test('a confirmed owner edit is a native change for planning; reasserting a value is not', async t => {
  const r = rig(t);
  await r.controller.setSetting({ register: '0203', value: 20 });
  assert.equal(r.controller.status().externalChangeRevision, 0);
  await r.controller.setSetting({ register: '0203', value: 21 });
  const status = r.controller.status();
  assert.equal(status.externalChangeRevision, 1);
  assert.equal(status.externalChangeAt, r.now);
  assert.equal(status.lastManual.confirmed, true);
});

test('saved unresolved writes are validated, never translated', () => {
  const base = { version: 1, phase: 'normal', baseline: {}, obligations: {}, requested: {}, expiresAt: null, lastResult: null };
  const entry = { value: 23, baseline: 20, dispatchedAt: 1000, until: 1000 + H66_UNRESOLVED_WRITE_MS };
  validateH66ControlState({ ...base, unresolvedWrites: { '0203': [entry] } });
  for (const unresolvedWrites of [{}, { '0203': [] }, { '9999': [entry] }, { '0203': [{ ...entry, value: 99 }] },
    { '0203': [{ ...entry, until: entry.dispatchedAt }] }, { '0203': [{ ...entry, extra: true }] },
    { '0203': Array.from({ length: 5 }, () => entry) }, { '0203': entry }])
    assert.throws(() => validateH66ControlState({ ...base, unresolvedWrites }), { code: 'H66_STATE_UNSUPPORTED' });
});
