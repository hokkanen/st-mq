import { admitChargingObservation } from './helpers/charging-observation.js';
import { withReportDatabase } from './helpers/report-database.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOcppScheduleAdapter, initialOcppControllerState, normalizeOcppComposite, ocppPauseInstruction,
  ocppSessionPauseInstruction, ocppLocalStopAfter, validateOcppChargingOwnershipState } from '../src/charging/ocpp.js';
import { ChargingRuntime } from '../src/charging/runtime.js';
import { chargerDisplay } from '../chart/charging.js';
import { createChargingTeslaCapture } from '../src/charging/teslamate.js';
import { normalizeScheduleState } from '../src/charging/easee.js';
import { updateTeslaCurrentRequest } from '../src/charging/tesla-current-request.js';

const START = Date.parse('2026-09-24T09:00:00Z'), MINUTE = 60_000, scope = 'a'.repeat(64);
const plan = (startAt, extra = {}) => ({ id: 'synthetic-plan', startAt, feasible: true, periods: [{ startAt, endAt: null }], ...extra });
function fixture({ initialState = null, identification = null, nativeTakeover = false, getPlan, requestMeterReadback, hasAuthority } = {}) {
  let now = START, authority = true, admission = true, connected = true, confirmed = true, transactionId = 7, connectionId = 'synthetic-socket', physicalPause = true;
  let stored = null, saveError = false, witnessSaveError = false, saveHook = null, interceptor = null, appControl = null, snapshotChanges = {};
  const profiles = new Map(), calls = [], saves = [], nativeCalls = [];
  const isPausing = () => [...profiles.values()].some(row => row.transactionId === transactionId
    && Date.parse(row.validFrom) <= now && (row.validTo === undefined || Date.parse(row.validTo) > now));
  const readSnapshot = () => ({ transport: 'ocpp', scope, connectionId, readAt: now, online: connected,
    connectorStatus: isPausing() && physicalPause ? 'SuspendedEVSE' : 'Charging', statusAt: now,
    transactionId, transactionStartedAt: START - MINUTE, transactionConfirmed: confirmed,
    pluggedIn: true, powerKw: isPausing() && physicalPause ? 0 : 7, powerAt: now, appControl, ...snapshotChanges });
  const request = async (action, payload, options) => {
    assert.equal(options.guard(), true, 'wire mutation/query requires current authority');
    calls.push({ action, payload: structuredClone(payload) });
    const result = () => {
      assert.equal(options.beforeSend?.() ?? true, true, 'wire send must retain its pre-write status witness');
      if (action === 'SetChargingProfile') { profiles.set(payload.csChargingProfiles.chargingProfileId, structuredClone(payload.csChargingProfiles)); return { status: 'Accepted' }; }
      if (action === 'ClearChargingProfile') return { status: profiles.delete(payload.id) ? 'Accepted' : 'Unknown' };
      const ends = [...profiles.values()].filter(row => row.transactionId === transactionId
        && Date.parse(row.validTo) > now && Date.parse(row.validTo) < now + payload.duration * 1000).map(row => Date.parse(row.validTo));
      return { status: 'Accepted', connectorId: 1, scheduleStart: new Date(now).toISOString(), chargingSchedule: {
        chargingRateUnit: 'A', duration: payload.duration,
        chargingSchedulePeriod: [{ startPeriod: 0, limit: isPausing() ? 0 : 32 }, ...[...new Set(ends)].sort((a, b) => a - b)
          .map(end => ({ startPeriod: (end - now) / 1000, limit: 32 }))] } };
    };
    return interceptor ? interceptor(action, payload, options, result) : result();
  };
  const adapter = createOcppScheduleAdapter({ scope, readSnapshot, request, requestMeterReadback, clock: () => now, canControl: () => authority,
    ...(nativeTakeover ? { takeoverNative: async ({ expectedAppControl, canMutate, beforeWrite }) => {
      assert.equal(canMutate(), true); assert.deepEqual(appControl, expectedAppControl);
      await beforeWrite();
      nativeCalls.push({ paused: isPausing(), previous: structuredClone(appControl) });
      if (typeof nativeTakeover === 'function') return nativeTakeover({ appControl, now });
      appControl = { ...appState(now, true), schedule: { enabled: 'none', delayed: null, daily: null, weekly: null, offPeak: null, tariff: null } };
      return structuredClone(appControl);
    } } : {}),
    isCurrent: (value, { unchangedStatus = false } = {}) => connected && value.connectionId === connectionId
      && value.transactionId === transactionId && (!unchangedStatus || value.connectorStatus === readSnapshot().connectorStatus
        && value.statusAt === readSnapshot().statusAt) });
  const controller = adapter.createController({ initialState, clock: () => now, canControl: () => authority && admission, hasAuthority: hasAuthority ?? (() => authority),
    getPlan,
    getIdentification: snapshot => typeof identification === 'function' ? identification(snapshot) : identification,
    saveState: state => {
      if (saveError || witnessSaveError && state.pending?.instruction.pauseRequestedAt !== undefined) throw Error('synthetic disk error');
      const finish = () => { stored = structuredClone(state); saves.push(stored); };
      const pending = saveHook?.(state);
      if (pending) return pending.then(finish);
      finish();
    } });
  return { controller, adapter, calls, saves, profiles, nativeCalls, get stored() { return stored; }, get now() { return now; },
    advance: ms => { now += ms; }, authority: value => { authority = value; }, admission: value => { admission = value; }, connected: value => { connected = value; },
    confirmed: value => { confirmed = value; }, transaction: value => { transactionId = value; },
    physicalPause: value => { physicalPause = value; }, saveError: value => { saveError = value; },
    witnessSaveError: value => { witnessSaveError = value; },
    saveHook: value => { saveHook = value; },
    intercept: value => { interceptor = value; }, app: value => { appControl = value; },
    snapshot: value => { snapshotChanges = value; },
    identify: value => { identification = value; },
    reconnect: () => { connectionId += '-new'; confirmed = false; } };
}
const appState = (at, enabled) => ({ readAt: at, enabled, enabledAt: at, stopped: !enabled, stopAt: at,
  controlKnown: true, faulted: false, authorizationBlocked: false, schedule: null });
const writes = f => f.calls.filter(row => row.action !== 'GetCompositeSchedule');

for (const powerKw of [0, 7]) test(`fresh Charging at ${powerKw} kW cannot release a replaced profile whose current composite remains zero`, async t => {
  const f = fixture(); t.after(() => f.controller.close());
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  f.advance(1000);
  await f.controller.update({ plan: plan(START + 45 * MINUTE) });
  const before = structuredClone(f.stored), callCount = f.calls.length;
  assert.equal(writes(f).length, 2, 'The real adapter replaces the same native profile without clearing it');
  assert.equal(writes(f)[0].payload.csChargingProfiles.chargingProfileId, writes(f)[1].payload.csChargingProfiles.chargingProfileId);
  f.advance(3000);
  f.snapshot({ connectorStatus: 'Charging', statusAt: f.now, powerKw, powerAt: f.now });
  const view = await f.controller.update();
  assert.equal(view.manual, null); assert.equal(view.phase, 'pause-unconfirmed');
  assert.equal(view.pauseConfirmed, false, 'Contrary status/power cannot remain physical pause confirmation');
  assert.deepEqual(view.owned, before.owned); assert.deepEqual(view.pauseWitness, before.pauseWitness);
  assert.ok(f.calls.slice(callCount).length > 0);
  assert.ok(f.calls.slice(callCount).every(row => row.action === 'GetCompositeSchedule'), 'The effective zero is read without Clear, replacement or Start');
  f.snapshot({}); f.advance(1000);
  assert.equal((await f.controller.update()).pauseConfirmed, true, 'Fresh suspension recovers the original profile');
  assert.equal(writes(f).length, 2);
});

test('fresh Charging can release an owned pause only after the current effective zero is gone', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  const before = structuredClone(f.stored), callCount = f.calls.length;
  f.profiles.delete(before.owned.profileId); f.advance(3000);
  f.snapshot({ connectorStatus: 'Charging', statusAt: f.now, powerKw: 7, powerAt: f.now });
  const view = await f.controller.update();
  assert.equal(view.manual.kind, 'release'); assert.equal(view.manual.at, f.now);
  assert.equal(view.phase, 'yielded'); assert.equal(view.owned, null); assert.equal(view.pauseWitness, null);
  assert.deepEqual(f.calls.slice(callCount).map(row => row.action), ['GetCompositeSchedule', 'ClearChargingProfile']);
  assert.deepEqual(writes(f).at(-1).payload, { id: before.owned.profileId }, 'Handback clears only the exact prior owned profile');
});

test('a delayed release qualification cannot supersede a later source-timed local Stop admitted afterward', async t => {
  const f = fixture(); t.after(() => f.controller.close()); let startPermission = null;
  f.adapter.setStartPermission = value => { startPermission = value; };
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  f.profiles.delete(f.stored.owned.profileId); f.advance(1000);
  const chargingAt = f.now;
  f.snapshot({ connectorStatus: 'Charging', statusAt: chargingAt, powerKw: 7, powerAt: chargingAt });
  f.intercept((action, _payload, _options, result) => { const reply = result(); if (action === 'GetCompositeSchedule') f.advance(5000); return reply; });
  const released = await f.controller.update();
  assert.equal(released.manual.kind, 'release'); assert.equal(released.phase, 'yielded');
  assert.equal(f.now, START + 6000, 'Actual readback qualification completes after the intervening native Stop source time');
  f.intercept(null); f.advance(1000); f.transaction(null); f.confirmed(false);
  const stop = { transactionId: 7, at: START + 4000, receivedAt: f.now, reason: 'Local' };
  f.snapshot({ connectorStatus: 'Charging', statusAt: chargingAt, transactionStartedAt: null, powerKw: 0,
    powerAt: f.now, nativeStop: stop });
  const stopped = await f.controller.update();
  assert.equal(stopped.manual.kind, 'stop', 'Qualification completion cannot make an earlier Charging event outrank the later original Stop');
  assert.equal(stopped.phase, 'yielded'); assert.equal(startPermission, null, 'An ended native transaction supplies no replacement Start permission');
  assert.equal(released.manual.at, chargingAt, 'The release instruction boundary retains the original native event clock');
  assert.deepEqual(stopped.snapshot.nativeStop, stop);
});

for (const outcome of ['timeout', 'rejected', 'malformed']) test(`a ${outcome} composite leaves a fresh Charging release unknown`, async t => {
  const f = fixture(); t.after(() => f.controller.close());
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  const before = structuredClone(f.stored), writeCount = writes(f).length;
  f.advance(3000); f.snapshot({ connectorStatus: 'Charging', statusAt: f.now, powerKw: 0, powerAt: f.now });
  f.intercept((action, _payload, _options, result) => {
    if (action !== 'GetCompositeSchedule') return result();
    if (outcome === 'timeout') throw Object.assign(Error('synthetic timeout'), { code: 'ocpp-request-timeout' });
    if (outcome === 'rejected') return { status: 'Rejected' };
    const reply = result(); reply.chargingSchedule.chargingSchedulePeriod[0].limit = -1; return reply;
  });
  const view = await f.controller.update();
  assert.equal(view.manual, null); assert.equal(view.pauseConfirmed, false);
  assert.equal(view.errorCode, outcome === 'timeout' ? 'ocpp-request-timeout' : 'composite-unavailable');
  assert.deepEqual(f.stored.owned, before.owned); assert.deepEqual(f.stored.pauseWitness, before.pauseWitness);
  assert.equal(writes(f).length, writeCount, 'Failed release evidence authorizes no Clear, replacement or Start');
  f.intercept(null); f.snapshot({}); f.advance(1000);
  assert.equal((await f.controller.update()).pauseConfirmed, true);
  assert.equal(writes(f).length, writeCount);
});

test('a transient Charging report during an uncertain own replacement cannot become an external release', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  f.advance(1000);
  f.intercept((action, _payload, _options, result) => {
    const reply = result();
    if (action === 'SetChargingProfile') throw Object.assign(Error('synthetic lost replacement reply'), { code: 'ocpp-request-timeout' });
    return reply;
  });
  await f.controller.update({ plan: plan(START + 45 * MINUTE) });
  const pending = structuredClone(f.stored.pending), before = structuredClone(f.stored.pauseWitness), callCount = f.calls.length;
  assert.equal(pending.action, 'install'); assert.equal(pending.accepted, false);
  f.intercept(null); f.advance(3000);
  f.snapshot({ connectorStatus: 'Charging', statusAt: f.now, powerKw: 0, powerAt: f.now });
  const view = await f.controller.update();
  assert.equal(view.manual, null); assert.deepEqual(view.pending, pending); assert.deepEqual(view.pauseWitness, before);
  assert.equal(f.calls.length, callCount, 'Own uncertainty retains the original bounded retry without a release query or command');
  f.snapshot({}); f.advance(30_000);
  assert.equal((await f.controller.update()).pauseConfirmed, true);
  assert.equal(f.stored.pending, null); assert.equal(f.stored.manual, null);
});

for (const instruction of ['local-stop', 'cloud-stop', 'schedule']) test(`an independent ${instruction} keeps priority without waiting for inferred release readback`, async t => {
  const f = fixture(); t.after(() => f.controller.close());
  f.app({ ...appState(START, true), schedule: noNativeSchedule() });
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  const callCount = f.calls.length, ownId = f.stored.owned.profileId;
  f.advance(3000); f.snapshot({ connectorStatus: 'Charging', statusAt: f.now, powerKw: 0, powerAt: f.now,
    ...(instruction === 'local-stop' ? { nativeStop: { transactionId: 7, at: f.now, receivedAt: f.now, reason: 'Remote' } } : {}) });
  if (instruction === 'cloud-stop') f.app({ ...appState(f.now, false), schedule: noNativeSchedule() });
  if (instruction === 'schedule') f.app({ ...appState(f.now, true), schedule: { ...noNativeSchedule(), enabled: 'daily',
    daily: { timezone: 'UTC', periods: [{ maximumAmps: 16, startTime: '10:00:00', stopTime: '12:00:00' }] } } });
  f.intercept((action, _payload, _options, result) => {
    assert.notEqual(action, 'GetCompositeSchedule', 'The independent instruction does not need generic Charging inference');
    return result();
  });
  const view = await f.controller.update();
  assert.equal(view.manual.kind, instruction === 'schedule' ? 'window' : 'stop'); assert.equal(view.phase, 'yielded');
  assert.deepEqual(f.calls.slice(callCount), [{ action: 'ClearChargingProfile', payload: { id: ownId } }]);
});

for (const change of ['authority', 'admission', 'connection', 'transaction', 'local-stop', 'cloud-stop', 'schedule', 'status', 'stale'])
test(`an inferred release cannot cross ${change} changing during the current composite query`, async t => {
  const f = fixture(); t.after(() => f.controller.close());
  f.app({ ...appState(START, true), schedule: noNativeSchedule() });
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  const before = structuredClone(f.stored), writeCount = writes(f).length;
  f.profiles.delete(before.owned.profileId); f.advance(3000);
  f.snapshot({ connectorStatus: 'Charging', statusAt: f.now, powerKw: 7, powerAt: f.now });
  let crossed = false;
  f.intercept((action, _payload, options, result) => {
    const reply = result();
    if (action !== 'GetCompositeSchedule' || crossed) return reply;
    crossed = true;
    if (change === 'authority') f.authority(false);
    else if (change === 'admission') f.admission(false);
    else if (change === 'connection') { f.reconnect(); f.confirmed(true); }
    else if (change === 'transaction') f.transaction(8);
    else if (change === 'stale') f.advance(61_000);
    else {
      f.advance(1000);
      if (change === 'local-stop') f.snapshot({ connectorStatus: 'Charging', statusAt: START + 3000, powerKw: 0, powerAt: f.now,
        nativeStop: { transactionId: 7, at: f.now, receivedAt: f.now, reason: 'Remote' } });
      else if (change === 'cloud-stop') f.app({ ...appState(f.now, false), schedule: noNativeSchedule() });
      else if (change === 'schedule') f.app({ ...appState(f.now, true), schedule: { ...noNativeSchedule(), enabled: 'daily',
        daily: { timezone: 'UTC', periods: [{ maximumAmps: 16, startTime: '10:00:00', stopTime: '12:00:00' }] } } });
      else f.snapshot({ connectorStatus: 'SuspendedEVSE', statusAt: f.now, powerKw: 0, powerAt: f.now });
    }
    if (['authority', 'admission', 'connection', 'transaction', 'stale'].includes(change)) assert.equal(options.guard(), false);
    return reply;
  });
  const view = await f.controller.update();
  assert.equal(crossed, true); assert.equal(view.manual, null); assert.equal(view.errorCode, 'control-revoked');
  assert.deepEqual(f.stored.owned, before.owned); assert.deepEqual(f.stored.pauseWitness, before.pauseWitness);
  assert.equal(writes(f).length, writeCount, 'An obsolete positive reply cannot authorize Clear, replacement or Start');
  if (change === 'local-stop' || change === 'cloud-stop' || change === 'schedule') {
    f.intercept(null);
    const stopped = await f.controller.update();
    assert.equal(stopped.manual.kind, change === 'schedule' ? 'window' : 'stop');
    assert.equal(stopped.phase, 'yielded', 'The genuinely newer instruction keeps its independent evidence');
  }
});

test('an explicit OFF queued during a release query cancels inference before its own exact cleanup', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  const ownId = f.stored.owned.profileId, writeCount = writes(f).length;
  f.advance(3000);
  f.snapshot({ connectorStatus: 'Charging', statusAt: f.now, powerKw: 7, powerAt: f.now });
  let off;
  f.intercept((action, _payload, options, result) => {
    const reply = result();
    if (action === 'GetCompositeSchedule' && !off) {
      reply.chargingSchedule.chargingSchedulePeriod[0].limit = 32;
      off = f.controller.update({ enabled: false });
      assert.equal(options.guard(), false, 'The queued controller instruction immediately revokes the older inference');
    }
    return reply;
  });
  await f.controller.update(); await off;
  assert.ok(off); assert.ok(f.saves.every(state => state.manual === null));
  assert.equal(f.controller.status().enabled, false); assert.equal(f.controller.status().owned, null);
  assert.deepEqual(writes(f).slice(writeCount), [{ action: 'ClearChargingProfile', payload: { id: ownId } }],
    'The new explicit OFF owns cleanup; the older positive reply never becomes a manual instruction');
});

test('a final native read failure cannot turn a positive composite into release permission', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  const before = structuredClone(f.stored), writeCount = writes(f).length, read = f.adapter.read;
  f.profiles.delete(before.owned.profileId); f.advance(3000);
  f.snapshot({ connectorStatus: 'Charging', statusAt: f.now, powerKw: 7, powerAt: f.now });
  let returned = false;
  f.intercept((action, _payload, _options, result) => { const reply = result(); if (action === 'GetCompositeSchedule') returned = true; return reply; });
  f.adapter.read = options => {
    if (returned) throw Object.assign(Error('synthetic final native read failure'), { code: 'read-failed' });
    return read(options);
  };
  const view = await f.controller.update();
  assert.equal(returned, true); assert.equal(view.manual, null); assert.equal(view.errorCode, 'read-failed');
  assert.deepEqual(f.stored.owned, before.owned); assert.equal(writes(f).length, writeCount);
});

for (const event of ['older-than-witness', 'expired']) test(`a ${event} Charging event is not renewed by a fresh native receipt`, async t => {
  const f = fixture(); t.after(() => f.controller.close());
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  const before = structuredClone(f.stored), writeCount = writes(f).length;
  f.advance(event === 'expired' ? 65_000 : 3000);
  const statusAt = event === 'expired' ? START + 1000 : before.pauseWitness.at;
  f.snapshot({ connectorStatus: 'Charging', statusAt, statusReceivedAt: f.now, powerKw: 0, powerAt: f.now });
  const view = await f.controller.update();
  assert.equal(view.manual, null); assert.equal(view.snapshot.statusAt, statusAt);
  assert.deepEqual(f.stored.pauseWitness, before.pauseWitness); assert.equal(writes(f).length, writeCount);
});

for (const effectiveZero of [true, false]) test(`current-format restart preserves ${effectiveZero ? 'the original owned zero without inferred release' : 'a confirmed release without retaking control'}`, async t => {
  const f = fixture(); t.after(() => f.controller.close());
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  f.advance(3000);
  if (!effectiveZero) f.profiles.delete(f.stored.owned.profileId);
  f.snapshot({ connectorStatus: 'Charging', statusAt: f.now, powerKw: effectiveZero ? 0 : 7, powerAt: f.now });
  await f.controller.update();
  const saved = structuredClone(f.stored), restarted = fixture({ initialState: saved });
  t.after(() => restarted.controller.close()); restarted.advance(5000);
  if (effectiveZero) restarted.profiles.set(saved.owned.profileId, structuredClone(saved.owned.payload.csChargingProfiles));
  restarted.snapshot({ connectorStatus: 'Charging', statusAt: START + 3000, statusReceivedAt: restarted.now,
    powerKw: effectiveZero ? 0 : 7, powerAt: START + 3000 });
  const view = await restarted.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(view.phase, effectiveZero ? 'pause-unconfirmed' : 'yielded');
  assert.deepEqual(view.manual, saved.manual); assert.deepEqual(view.owned, saved.owned); assert.deepEqual(view.pauseWitness, saved.pauseWitness);
  assert.equal(writes(restarted).length, 0, 'A supported restart neither rewrites zero nor retakes a released connection');
  assert.equal(view.snapshot.statusAt, START + 3000, 'Restart/readback retain the original native event clock');
});

for (const outcome of ['Accepted', 'Rejected']) test(`a real pending OCPP pause preserves qualified 10 A when stopped 5 A precedes ${outcome} profile reply`, async t => {
  const f = fixture(); let qualification = null, release, reached;
  const wait = new Promise(resolve => { release = resolve; }), entered = new Promise(resolve => { reached = resolve; });
  const capture = createChargingTeslaCapture({ clock: () => f.now,
    onObservation: () => { qualification = updateTeslaCurrentRequest(qualification, capture.snapshot(), {
      now: f.now, nativeCurrent: f.adapter.normalize(f.controller.status().snapshot).currentA,
      control: f.controller.status() }); } });
  t.after(async () => { release(); await f.controller.close(); capture.close(); });
  await f.controller.update({ enabled: false }); capture.setConnected(true);
  const send = (field, value) => capture.receive(`teslamate/cars/1/${field}`, String(value), {});
  send('healthy', true); send('charging_state', 'Charging'); send('charge_current_request_max', 13); send('charge_current_request', 10);
  const original = structuredClone(qualification.limit); assert.equal(original.value, 10);
  f.intercept(async (action, payload, options, result) => {
    if (action !== 'SetChargingProfile') return result();
    assert.equal(options.beforeSend(), true);
    const response = outcome === 'Accepted' ? result() : { status: 'Rejected' };
    reached(); await wait; return response;
  });
  f.advance(1000);
  const update = f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  await entered;
  const pending = f.controller.status().pending;
  assert.equal(pending.action, 'install'); assert.equal(pending.accepted, false);
  assert.ok(pending.instruction.pauseRequestedAt >= f.controller.status().session.connectedAt);
  assert.deepEqual(f.stored.pending, pending, 'The guarded pre-write Charging witness is actually persisted');
  f.advance(1000); send('charging_state', 'Stopped'); send('charge_current_request', 5);
  const request = structuredClone(capture.snapshot().fields.charge_current_request);
  assert.equal(qualification.request.eligible, false); assert.equal(qualification.request.reflected, false);
  assert.deepEqual(qualification.limit, original);
  f.advance(1000); release(); await update;
  if (outcome === 'Accepted') assert.ok(f.controller.status().owned.confirmedAt > request.receivedAt);
  else assert.ok(f.controller.status().pending, 'A rejected profile cannot invent native ownership');
  for (const maximum of [5, 16]) { f.advance(1000); send('charge_current_request_max', maximum); }
  assert.deepEqual(qualification.limit, original); assert.deepEqual(capture.snapshot().fields.charge_current_request, request);
  f.advance(1000); send('charge_current_request', 0);
  assert.equal(qualification.limit.value, 0, 'A new genuine zero remains an independent restriction');
});

test('ordinary pending native refresh retains its confirmed pause until new evidence arrives', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  const selected = plan(START + 30 * MINUTE);
  assert.equal((await f.controller.update({ enabled: true, plan: selected })).pauseConfirmed, true);
  const read = f.adapter.read;
  let release, entered;
  const reading = new Promise(resolve => { entered = resolve; });
  f.adapter.read = async options => {
    entered();
    await new Promise(resolve => { release = resolve; });
    return read(options);
  };
  const refresh = f.controller.update({ enabled: true, plan: selected });
  await reading;
  try {
    assert.equal(f.controller.status().ownsInstruction, true);
    assert.equal(f.controller.status().pauseConfirmed, true);
  } finally {
    f.adapter.read = read; release(); await refresh;
  }
  assert.equal(f.controller.status().pauseConfirmed, true);
  assert.equal(writes(f).length, 1, 'Refreshing confirmation sends no replacement setting');
});

test('in-flight confirmation retains original freshness and withdraws on failed readback', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  const read = f.adapter.read;
  let reject, entered;
  const reading = new Promise(resolve => { entered = resolve; });
  f.adapter.read = () => { entered(); return new Promise((_resolve, fail) => { reject = fail; }); };
  const refresh = f.controller.update();
  await reading;
  assert.equal(f.controller.status().pauseConfirmed, true);
  f.advance(61_000);
  assert.equal(f.controller.status().pauseConfirmed, false, 'A held read cannot renew physical freshness');
  assert.equal(f.controller.status().ownsInstruction, false);
  f.adapter.read = read; reject(Object.assign(new Error('Synthetic read failure'), { code: 'readback-failed' }));
  assert.equal((await refresh).errorCode, 'readback-failed');
  assert.equal(f.controller.status().pauseConfirmed, false);
  assert.equal((await f.controller.update()).pauseConfirmed, true);
  assert.equal(writes(f).length, 1, 'A later good read recovers without repeating the accepted profile');
});

test('a contrary native composite withdraws pause confirmation and a later matching read recovers it', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  f.intercept((action, _payload, _options, result) => {
    const reply = result();
    if (action === 'GetCompositeSchedule') reply.chargingSchedule.chargingSchedulePeriod[0].limit = 16;
    return reply;
  });
  const mismatch = await f.controller.update();
  assert.equal(mismatch.errorCode, 'readback-mismatch');
  assert.equal(mismatch.ownsInstruction, false);
  assert.equal(mismatch.pauseConfirmed, false);
  f.intercept(null);
  assert.equal((await f.controller.update()).pauseConfirmed, true);
  assert.equal(writes(f).length, 1, 'Composite recovery verifies the existing profile without replaying it');
});

for (const code of ['ocpp-request-revoked', 'ocpp-request-timeout', 'ocpp-unavailable'])
  test(`ordinary ${code} retains scoped native pause evidence without renewing clocks or repeating writes`, async t => {
    const f = fixture(); t.after(() => f.controller.close());
    const initial = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
    f.advance(1000); f.snapshot({ statusAt: START, powerAt: START });
    f.intercept((action, _payload, _options, result) => {
      if (action === 'GetCompositeSchedule') throw Object.assign(Error('synthetic read gate'), { code });
      return result();
    });
    const retained = await f.controller.update();
    assert.equal(retained.pauseConfirmed, true); assert.equal(retained.ownsInstruction, true);
    assert.equal(retained.errorCode, code); assert.equal(retained.owned.startAt, initial.owned.startAt);
    assert.equal(retained.snapshot.powerAt, START); assert.equal(writes(f).length, 1);
    f.advance(60_000); assert.equal(f.controller.status().pauseConfirmed, false);
    f.intercept(null); f.snapshot({});
    assert.equal((await f.controller.update()).pauseConfirmed, true); assert.equal(writes(f).length, 1);
  });

for (const change of ['connection', 'transaction', 'instruction', 'authority', 'positive-power'])
  test(`a failed ordinary query cannot retain pause confirmation over changed ${change}`, async t => {
    const f = fixture(); t.after(() => f.controller.close());
    await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
    f.intercept((action, _payload, _options, result) => {
      if (action !== 'GetCompositeSchedule') return result();
      if (change === 'connection') f.reconnect();
      if (change === 'transaction') f.transaction(8);
      if (change === 'instruction') f.app(appState(START, false));
      if (change === 'authority') f.authority(false);
      if (change === 'positive-power') f.physicalPause(false);
      throw Object.assign(Error('synthetic read gate'), { code: 'ocpp-request-revoked' });
    });
    assert.equal((await f.controller.update()).pauseConfirmed, false);
    assert.equal(writes(f).length, 1);
  });

test('pending command admission retains established pause evidence while still withholding command permission', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  f.admission(false); f.advance(1000); f.snapshot({ statusAt: START, powerAt: START });
  const held = await f.controller.update();
  assert.equal(held.pauseConfirmed, true); assert.equal(held.errorCode, 'control-revoked');
  assert.equal(held.snapshot.powerAt, START); assert.equal(writes(f).length, 1);
  f.authority(false);
  assert.equal((await f.controller.update()).pauseConfirmed, false, 'Real authority loss still withdraws');
  f.authority(true); f.admission(true); f.snapshot({});
  assert.equal((await f.controller.update()).pauseConfirmed, true); assert.equal(writes(f).length, 1);
});

test('OCPP preserves explicit balancing evidence and rejects malformed metadata', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  for (const externalLoadBalancing of [true, false, null]) {
    f.snapshot({ externalLoadBalancing });
    assert.equal((await f.adapter.read()).externalLoadBalancing, externalLoadBalancing);
  }
  for (const externalLoadBalancing of [0, 1, 'true', 'false', {}]) {
    f.snapshot({ externalLoadBalancing });
    await assert.rejects(f.adapter.read(), { code: 'read-failed' });
  }
});

test('missing planning inputs retain an uncertain native install through restart and readback recovery', async () => {
  const first = fixture(), startAt = START + 30 * MINUTE;
  first.intercept((action, _payload, _options, result) => {
    if (action === 'SetChargingProfile') { result(); throw new Error('Synthetic lost acknowledgement'); }
    return result();
  });
  const original = plan(startAt);
  await first.controller.update({ enabled: true, plan: original });
  assert.equal(first.stored.pending.action, 'install');
  const restarted = fixture({ initialState: first.stored });
  for (const [id, profile] of first.profiles) restarted.profiles.set(id, structuredClone(profile));
  restarted.advance(31_000);
  const retained = await restarted.controller.update({ enabled: true, plan: {
    ...plan(restarted.now), reason: 'electrical-telemetry-unavailable', feasible: false, provisional: true,
  } });
  assert.equal(retained.phase, 'paused');
  assert.equal(retained.owned.startAt, startAt);
  assert.equal(retained.pending, null);
  assert.equal(retained.execution.planId, original.id);
  assert.equal(writes(restarted).some(row => row.action === 'ClearChargingProfile'), false);
  await Promise.all([first.controller.close(), restarted.controller.close()]);
});

test('missing inputs retain every native execution transition without replacing the original program', async () => {
  const f = fixture(), original = plan(START + 30 * MINUTE, { periods: [
    { startAt: START + 30 * MINUTE, endAt: START + 60 * MINUTE },
    { startAt: START + 90 * MINUTE, endAt: null },
  ] });
  await f.controller.update({ enabled: true, plan: original });
  const missing = { ...plan(START), reason: 'equalizer-allowance-unavailable', feasible: false, provisional: true };
  f.advance(30 * MINUTE);
  assert.equal((await f.controller.update({ enabled: true, plan: missing })).phase, 'active');
  f.advance(30 * MINUTE);
  const paused = await f.controller.update({ enabled: true, plan: missing });
  assert.equal(paused.phase, 'paused');
  assert.equal(paused.owned.startAt, START + 90 * MINUTE);
  assert.equal(paused.execution.planId, original.id);
  f.advance(30 * MINUTE);
  const final = await f.controller.update({ enabled: true, plan: missing });
  assert.equal(final.phase, 'released');
  assert.equal(final.provisional, false);
  await f.controller.close();
});

test('a scoped modeled shortfall can release the adopted native pause before its first open period', async () => {
  const f = fixture();
  const deadlineAt = START + 60 * MINUTE;
  const original = plan(START + 30 * MINUTE, { deadlineAt });
  await f.controller.update({ enabled: true, plan: original });
  f.advance(MINUTE);
  const released = await f.controller.update({ enabled: true, plan: {
    ...plan(f.now), id: 'service-release', deadlineAt, requiredGridKwh: 10,
    reason: 'insufficient-time', feasible: false, provisional: true,
    priceRevision: { previousPlanId: original.id, at: f.now },
  } });
  assert.equal(released.phase, 'provisional');
  assert.equal(released.owned, null);
  assert.equal(writes(f).at(-1).action, 'ClearChargingProfile');
  f.advance(MINUTE);
  assert.equal((await f.controller.update()).phase, 'provisional');
  assert.equal(writes(f).length, 2);
  await f.controller.close();
});

for (const minutesRemaining of [8, 7])
  test(`a shortfall forecast and a ${minutesRemaining}-minute replacement retain the installed OCPP pause`, async t => {
    const first = fixture(); t.after(() => first.controller.close());
    const startAt = START + 40 * MINUTE;
    const original = plan(START, { deadlineAt: START + 90 * MINUTE, periods: [
      { startAt: START, endAt: START + 20 * MINUTE }, { startAt, endAt: null },
    ] });
    await first.controller.update({ enabled: true, plan: original });
    first.advance(20 * MINUTE);
    assert.equal((await first.controller.update()).pauseConfirmed, true);
    const saved = structuredClone(first.stored);
    const f = fixture({ initialState: saved }); t.after(() => f.controller.close());
    for (const [id, profile] of first.profiles) f.profiles.set(id, structuredClone(profile));
    f.advance(40 * MINUTE - (minutesRemaining + 1) * MINUTE);
    const shortfall = { ...original, reason: 'insufficient-time', feasible: false, provisional: true };
    const replacement = plan(f.now + minutesRemaining * MINUTE, { id: 'short-replacement' });
    for (const candidate of [shortfall, { ...shortfall, ...plan(f.now), feasible: false, provisional: true }, replacement]) {
      const state = await f.controller.update({ enabled: true, plan: candidate });
      assert.equal(state.pauseConfirmed, true);
      assert.deepEqual(state.execution, saved.execution);
      assert.equal(state.owned.startAt, startAt);
      assert.deepEqual(writes(f), []);
    }
    f.advance((minutesRemaining + 1) * MINUTE);
    const released = await f.controller.update();
    assert.equal(released.phase, 'released');
    assert.equal(released.execution.planId, original.id);
    assert.deepEqual(writes(f).map(call => call.action), ['ClearChargingProfile']);
  });

test('the retired resume control field is rejected before native mutation', () => {
  const f = fixture();
  for (const resume of [true, false]) assert.throws(() => f.controller.update({ enabled: true, resume }), /Unsupported charging control field: resume/);
  assert.equal(writes(f).length, 0);
});

test('fresh OCPP connector status cannot refresh old or unknown voltage measurement clocks', () => {
  const { adapter } = fixture();
  const snapshot = { online: true, readAt: START, statusAt: START,
    supply: { voltageV: [228, 230, 232], observationTimes: { voltage: [START, START, START] } } };
  const live = adapter.normalize(snapshot, { now: START }).voltageV;
  assert.equal(live.available, true); assert.equal(live.value, 230);
  assert.deepEqual(live.inputs.map(row => row.measuredAt), [START, START, START]);
  snapshot.supply.observationTimes.voltage[1] = START - 6 * MINUTE;
  assert.equal(adapter.normalize(snapshot, { now: START }).voltageV.available, false);
  delete snapshot.supply.observationTimes;
  assert.equal(adapter.normalize(snapshot, { now: START }).voltageV.available, false);
});

test('scalar and phase OCPP current preserve their input clocks across connector status refreshes', () => {
  const { adapter } = fixture();
  const currentTimes = [START - 10 * MINUTE, START - 9 * MINUTE, START - 8 * MINUTE];
  const snapshot = { online: true, readAt: START, statusAt: START,
    supply: { chargerCurrentA: [6, 9, 12], observationTimes: { charger: currentTimes } } };
  const first = adapter.normalize(snapshot, { now: START });
  assert.equal(first.actualCurrentA.value, 9);
  assert.equal(first.actualCurrentA.measuredAt, currentTimes[0]);
  assert.equal(first.actualCurrentA.receivedAt, null, 'Reading a snapshot cannot manufacture receipt evidence.');
  assert.deepEqual(first.actualCurrentA.inputs.map(input => input.measuredAt), currentTimes);
  assert.equal(first.phaseCurrentA.measuredAt, first.actualCurrentA.measuredAt);
  snapshot.readAt += MINUTE; snapshot.statusAt += MINUTE;
  const refreshed = adapter.normalize(snapshot, { now: START + MINUTE });
  assert.deepEqual(refreshed.actualCurrentA, first.actualCurrentA, 'Healthy unchanged current keeps its source clock.');
  for (const times of [undefined, [START, null, START], [START, START + 1, START]]) {
    snapshot.supply.observationTimes.charger = times;
    snapshot.readAt = START; snapshot.statusAt = START;
    const invalid = adapter.normalize(snapshot, { now: START });
    assert.equal(invalid.actualCurrentA.available, false);
    assert.equal(invalid.phaseCurrentA.available, false);
  }
});

test('native pause is a finite transaction-specific zero profile with no positive current command', () => {
  const instruction = ocppPauseInstruction({ profileId: 1, transactionId: 7, now: START, startAt: START + 30 * MINUTE });
  const p = instruction.payload.csChargingProfiles;
  assert.equal(p.chargingProfilePurpose, 'TxProfile'); assert.equal(p.chargingProfileKind, 'Absolute');
  assert.equal(p.transactionId, 7); assert.equal(p.validTo, new Date(START + 30 * MINUTE).toISOString());
  assert.deepEqual(p.chargingSchedule.chargingSchedulePeriod, [{ startPeriod: 0, limit: 0 }]);
  assert.equal(p.chargingSchedule.duration, 1800);
  assert.throws(() => ocppPauseInstruction({ profileId: 1, transactionId: 7, now: START, startAt: START + 49 * 3600_000 }));
});

test('composite parsing requires connector, units, full horizon and ordered bounded periods', () => {
  const response = { status: 'Accepted', connectorId: 1, scheduleStart: new Date(START).toISOString(), chargingSchedule: {
    chargingRateUnit: 'A', duration: 60, chargingSchedulePeriod: [{ startPeriod: 0, limit: 255 }] } };
  assert.equal(normalizeOcppComposite(response, { now: START, duration: 60 }).periods[0].limit, 255);
  for (const changed of [{ ...response, connectorId: 0 }, { ...response, scheduleStart: new Date(START - MINUTE).toISOString() },
    { ...response, chargingSchedule: { ...response.chargingSchedule, chargingRateUnit: 'W' } },
    { ...response, chargingSchedule: { ...response.chargingSchedule, duration: 59 } },
    { ...response, chargingSchedule: { ...response.chargingSchedule, chargingSchedulePeriod: [{ startPeriod: 10, limit: 0 }] } }])
    assert.throws(() => normalizeOcppComposite(changed, { now: START, duration: 60 }), { code: 'composite-unavailable' });
});

test('accepted zero envelope and fresh physical pause are distinct evidence', async () => {
  const f = fixture(); f.physicalPause(false);
  let view = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(view.phase, 'pause-unconfirmed'); assert.equal(view.ownsInstruction, true); assert.equal(view.pauseConfirmed, false);
  assert.equal(f.saves[0].pending, null);
  assert.ok(f.saves.find(value => value.pending?.action === 'install' && value.pending.attempts === 0));
  f.physicalPause(true); f.advance(1000);
  view = await f.controller.update({ enabled: true });
  assert.equal(view.phase, 'paused'); assert.equal(view.pauseConfirmed, true);
  assert.equal(writes(f).length, 1, 'an unchanged pause only rereads the envelope');
  assert.equal(view.snapshot.schedule, undefined); assert.equal(view.snapshot.reason, undefined);
  assert.equal(f.adapter.normalize(view.snapshot).scheduledStartAt.value, START + 30 * MINUTE);
});

test('failed intent persistence never sends a native command', async () => {
  const f = fixture(); f.saveError(true);
  const view = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(view.errorCode, 'storage-failed'); assert.equal(f.calls.length, 0);
});

test('unconfirmed transaction after reconnect cannot install a pause', async () => {
  const f = fixture(); f.confirmed(false);
  const view = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(view.errorCode, 'transaction-unconfirmed'); assert.equal(writes(f).length, 0);
});

function disconnectedState() {
  const state = initialOcppControllerState(scope);
  state.session = { transactionId: 6, connected: null, connectedAt: START - 3 * MINUTE, lastDisconnectedAt: START - MINUTE };
  state.vehicleDisconnect = { source: 'easee-stream', readingId: 'synthetic-disconnect',
    endedConnectedAt: START - 3 * MINUTE, measuredAt: START - 2 * MINUTE,
    receivedAt: START - 2 * MINUTE, awaitingConnection: true };
  state.released = true;
  return state;
}

test('native physical reconnect restores the charger card without granting transaction control', async t => {
  const f = fixture({ initialState: disconnectedState() }), states = new Map();
  f.snapshot({ transactionId: null, transactionStartedAt: null, transactionConfirmed: false, statusAt: START });
  const config = { input: 'providers', connections: { easee: { charger_id: 'synthetic-card-charger' } } };
  const store = { getState: key => structuredClone(states.get(key)), setState: (key, value) => states.set(key, structuredClone(value)) };
  withReportDatabase(store, t);
  const attach = ({ controller, adapter }, clock) => {
    const runtime = new ChargingRuntime({ engine: {}, config, store, clock });
    const item = runtime.chargers.charger1;
    item.controller = controller; item.adapter = adapter;
    item.vehicleDisconnect ??= structuredClone(disconnectedState().vehicleDisconnect);
    t.after(() => runtime.close());
    return runtime;
  };
  const runtime = attach(f, () => f.now);
  let control = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  admitChargingObservation(runtime);
  let charger = runtime.status().chargers[0];
  assert.equal(charger.values.connected.value, true);
  assert.equal(charger.values.connected.source, 'easee-ocpp');
  assert.equal(charger.values.charging.value, true);
  assert.equal(charger.values.powerKw.value, 7);
  assert.equal(chargerDisplay(charger).showMetrics, true);
  assert.ok(charger.request);
  assert.equal(control.session.connectedAt, START);
  assert.equal(control.session.transactionId, null, 'The disconnected transaction must not enter the new physical session');
  assert.equal(control.vehicleDisconnect.awaitingConnection, false,
    'Fresh physical reconnection resolves the old disconnect independently of transaction authority');
  assert.equal(control.released, false);
  assert.equal(runtime.identificationAvailable(runtime.chargers.charger1, f.now), true,
    'The new connection may gather identity evidence before its transaction starts');
  assert.equal(f.calls.length, 0, 'Physical charging evidence does not authorize a native profile');
  const request = structuredClone(charger.request);
  runtime.persist();

  const restored = fixture({ initialState: f.stored });
  restored.advance(MINUTE);
  restored.transaction(8);
  restored.snapshot({ transactionId: null, transactionStartedAt: null, transactionConfirmed: false, statusAt: START });
  const restarted = attach(restored, () => restored.now);
  await restored.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  admitChargingObservation(restarted);
  charger = restarted.status().chargers[0];
  assert.deepEqual(charger.request, request, 'Restart and rereading the same status preserve the physical session and deadline');
  assert.equal(charger.values.connected.value, true);
  assert.equal(restored.calls.length, 0);

  restored.advance(MINUTE);
  restored.snapshot({ transactionId: 8, transactionStartedAt: START + 30_000, transactionConfirmed: true, statusAt: START });
  control = await restored.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(control.vehicleDisconnect.awaitingConnection, false);
  assert.equal(control.session.connectedAt, START, 'Transaction confirmation must not start a second physical session');
  assert.deepEqual(restarted.status().chargers[0].request, request);
  assert.equal(writes(restored).filter(call => call.action === 'SetChargingProfile').length, 1);

  restarted.chargers.charger1.vehicleDisconnect = { source: 'easee-stream', readingId: 'synthetic-next-disconnect',
    endedConnectedAt: START, measuredAt: START + MINUTE, receivedAt: START + MINUTE };
  assert.equal(restarted.status().chargers[0].values.connected.value, false,
    'A newer disconnect takes effect even before the controller has reconciled it');
});

test('an old confirmed transaction cannot control a newer physical connection', async () => {
  const initial = disconnectedState(), f = fixture({ initialState: initial });
  f.snapshot({ transactionId: 6, transactionStartedAt: initial.session.connectedAt, transactionConfirmed: true });
  let view = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(view.session.connected, true);
  assert.equal(view.session.connectedAt, START);
  assert.equal(view.session.transactionId, null);
  assert.equal(view.vehicleDisconnect.awaitingConnection, false);
  f.advance(MINUTE);
  view = await f.controller.update({ enabled: true });
  assert.equal(view.session.connectedAt, START);
  assert.equal(view.session.transactionId, null);
  assert.equal(f.calls.length, 0);
});

test('old, future, unknown and offline OCPP status cannot reopen a disconnected physical session', async () => {
  for (const patch of [
    { statusAt: START - MINUTE - 1 }, { statusAt: START - MINUTE },
    { statusAt: START + 2000 },
    { pluggedIn: null, connectorStatus: 'Unavailable' }, { online: false },
  ]) {
    const f = fixture({ initialState: disconnectedState() });
    f.snapshot({ transactionId: null, transactionStartedAt: null, transactionConfirmed: false, ...patch });
    const view = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
    assert.notEqual(view.session.connected, true);
    assert.equal(view.vehicleDisconnect.awaitingConnection, true);
    assert.equal(f.calls.length, 0);
  }
});

test('lost install acknowledgement retries identical ID and body with a fixed attempt bound', async () => {
  const f = fixture();
  f.intercept((action, payload, options, result) => { const reply = result(); if (action === 'SetChargingProfile') throw Error('lost reply'); return reply; });
  await f.controller.update({ enabled: true, plan: plan(START + 60 * MINUTE) });
  for (let i = 0; i < 4; i++) { f.advance(120_000); await f.controller.update({ enabled: true }); }
  const sets = f.calls.filter(row => row.action === 'SetChargingProfile');
  assert.equal(sets.length, 3); assert.deepEqual(sets[0].payload, sets[2].payload);
  assert.equal(f.controller.status().errorCode, 'retry-limit'); assert.equal(f.stored.pending.attempts, 3);
});

test('a native release that failed three times is tried again after the outage and cannot block a later connection', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  await f.controller.update({ enabled: true, plan: plan(START + 60 * MINUTE) });
  const chargeNow = { connectedAt: f.controller.status().session.connectedAt, requestedAt: f.now };
  const clears = () => f.calls.filter(row => row.action === 'ClearChargingProfile').length;
  f.intercept((action, _payload, _options, result) => {
    if (action === 'ClearChargingProfile') throw Object.assign(new Error('synthetic timeout'), { code: 'ocpp-request-timeout' });
    return result();
  });
  for (let i = 0; i < 3; i++) { await f.controller.update({ chargeNow }); f.advance(121_000); }
  assert.equal((await f.controller.update({ chargeNow })).errorCode, 'retry-limit');
  assert.equal(clears(), 3, 'The failing command is not repeated on every update');
  const saved = f.stored, restored = fixture({ initialState: saved }); t.after(() => restored.controller.close());
  restored.advance(5 * MINUTE);
  assert.equal((await restored.controller.update({ enabled: true, plan: plan(START + 60 * MINUTE) })).errorCode, 'retry-limit',
    'A restart keeps the same waiting time');
  f.intercept(null); f.advance(8 * MINUTE);
  const released = await f.controller.update({ chargeNow });
  assert.equal(released.phase, 'released'); assert.equal(released.pending, null); assert.equal(released.owned, null);
  assert.equal(clears(), 4); assert.equal(f.profiles.size, 0);
});

test('accepted install with failed composite readback retries the read without repeating the write', async () => {
  const f = fixture(); let fail = true;
  f.intercept((action, payload, options, result) => { if (action === 'GetCompositeSchedule' && fail) throw Error('lost composite'); return result(); });
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(f.stored.pending.accepted, true); fail = false;
  const view = await f.controller.update({ enabled: true });
  assert.equal(view.phase, 'paused'); assert.equal(writes(f).length, 1);
});

test('OFF clears only the exact pending or owned profile and retains foreign restrictions', async () => {
  const f = fixture(); await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  const ownId = f.stored.owned.profileId;
  f.profiles.set(999999999, { transactionId: 7, validFrom: new Date(START).toISOString(), validTo: new Date(START + 60 * MINUTE).toISOString() });
  const view = await f.controller.update({ enabled: false });
  assert.equal(view.phase, 'off'); assert.equal(view.handoverConfirmed, true);
  assert.deepEqual(writes(f).at(-1), { action: 'ClearChargingProfile', payload: { id: ownId } });
  assert.equal(f.profiles.has(999999999), true); assert.equal(f.profiles.has(ownId), false);
});

test('expiry releases the final period and never reinstalls a delay at ready-by', async () => {
  const f = fixture(); await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  f.advance(30 * MINUTE);
  let view = await f.controller.update({ enabled: true });
  assert.equal(view.phase, 'released'); assert.equal(view.released, true);
  f.advance(120 * MINUTE);
  view = await f.controller.update({ enabled: true, plan: plan(f.now + 30 * MINUTE) });
  assert.equal(view.phase, 'released'); assert.equal(f.profiles.size, 0);
  assert.equal(f.calls.filter(row => row.action === 'SetChargingProfile').length, 1);
});

test('sequential planned gaps use expiring profiles while open periods remain unrestricted', async () => {
  const f = fixture(), periods = [{ startAt: START, endAt: START + 20 * MINUTE }, { startAt: START + 50 * MINUTE, endAt: null }];
  let view = await f.controller.update({ enabled: true, plan: plan(START, { periods }) });
  assert.equal(view.phase, 'active'); assert.equal(writes(f).length, 0);
  f.advance(20 * MINUTE); view = await f.controller.update({ enabled: true });
  assert.equal(view.phase, 'paused'); assert.equal(f.stored.owned.startAt, START + 50 * MINUTE);
  f.advance(30 * MINUTE); view = await f.controller.update({ enabled: true });
  assert.equal(view.phase, 'released'); assert.equal(f.profiles.size, 0);
});

test('a vehicle-side suspension retains period timing and needs charger-side gap confirmation', async () => {
  const f = fixture(), periods = [{ startAt: START, endAt: START + 20 * MINUTE }, { startAt: START + 50 * MINUTE, endAt: null }];
  f.snapshot({ connectorStatus: 'SuspendedEV', powerKw: 0 });
  let view = await f.controller.update({ enabled: true, plan: plan(START, { periods }) });
  assert.equal(view.phase, 'active'); assert.equal(writes(f).length, 0);
  assert.equal(f.adapter.normalize(view.snapshot).charging.value, false);

  f.advance(20 * MINUTE); view = await f.controller.update({ enabled: true });
  assert.equal(view.phase, 'pause-unconfirmed'); assert.equal(view.ownsInstruction, true); assert.equal(view.pauseConfirmed, false);
  assert.equal(writes(f).length, 1); assert.equal(writes(f)[0].action, 'SetChargingProfile');
  assert.deepEqual(writes(f)[0].payload.csChargingProfiles.chargingSchedule.chargingSchedulePeriod, [{ startPeriod: 0, limit: 0 }]);
  assert.equal(f.stored.owned.startAt, periods[1].startAt);

  f.advance(MINUTE); f.snapshot({ connectorStatus: 'SuspendedEVSE', powerKw: 0 });
  view = await f.controller.update({ enabled: true });
  assert.equal(view.phase, 'paused'); assert.equal(view.pauseConfirmed, true); assert.equal(writes(f).length, 1);

  const profileId = f.stored.owned.profileId;
  f.advance(29 * MINUTE); f.snapshot({ connectorStatus: 'SuspendedEV', powerKw: 0 });
  view = await f.controller.update({ enabled: true });
  assert.equal(view.phase, 'released'); assert.equal(view.released, true); assert.equal(view.pauseConfirmed, false);
  assert.equal(f.adapter.normalize(view.snapshot).charging.value, false);
  assert.equal(f.profiles.size, 0);
  assert.equal(writes(f).length, 2);
  assert.deepEqual(writes(f).at(-1), { action: 'ClearChargingProfile', payload: { id: profileId } });
});

test('fresh charging after the effective owned pause is removed establishes manual priority', async () => {
  const f = fixture({ nativeTakeover: true }); f.app({ ...appState(START, true), schedule: noNativeSchedule() });
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  f.profiles.delete(f.stored.owned.profileId);
  f.advance(1000); f.physicalPause(false);
  let view = await f.controller.update({ enabled: true });
  assert.equal(view.phase, 'yielded'); assert.equal(f.profiles.size, 0);
  f.physicalPause(true);
  view = await f.controller.update({ enabled: true, takeover: view.takeover.token });
  assert.equal(view.manual, null); assert.equal(view.phase, 'paused');
  view = await f.controller.update({ enabled: true });
  assert.equal(view.manual, null, 'repeated source event cannot undo explicit resumption');
});

test('new transaction clears the previous exact profile before creating a separately scoped pause', async () => {
  const f = fixture(); await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  const oldId = f.stored.owned.profileId; f.transaction(8); f.advance(1000);
  await f.controller.update({ enabled: true, plan: plan(START + 40 * MINUTE) });
  assert.equal(f.profiles.has(oldId), false);
  assert.equal(f.stored.owned.transactionId, 8); assert.notEqual(f.stored.owned.profileId, oldId);
});

test('restart retains a pending native intent and rejects foreign, old or malformed ownership', async () => {
  const f = fixture(); f.intercept((action, payload, options, result) => { if (action === 'SetChargingProfile') throw Error('timeout'); return result(); });
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  const saved = f.stored, restarted = fixture({ initialState: saved }); restarted.advance(31_000);
  await restarted.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(restarted.stored.owned.profileId, saved.pending.instruction.profileId);
  for (const malformed of [{ ...saved, version: 5 }, { ...saved, scope: 'b'.repeat(64) }, { ...saved, retired: true },
    { ...saved, pending: { ...saved.pending, attempts: 4 } }])
    assert.throws(() => fixture({ initialState: malformed }), /Unsupported native charging ownership/);
});

test('revocation during a queued mutation prevents the wire write and retains intent', async () => {
  const f = fixture();
  f.intercept((action, payload, options, result) => {
    if (action === 'SetChargingProfile') { f.authority(false); assert.equal(options.guard(), false); throw Error('revoked'); }
    return result();
  });
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(f.profiles.size, 0); assert.equal(f.stored.pending.action, 'install');
});

test('native ownership namespace never consumes or replaces the cloud ownership key', () => {
  const fake = { key: 'charging:mqtt', charger: () => ({ association: 'same-charger', adapter: { ownershipNamespace: 'ocpp' } }) };
  assert.equal(ChargingRuntime.prototype.ownershipKey.call(fake, 'charger1'), 'charging:mqtt:charger1:same-charger:ownership:ocpp');
  fake.charger = () => ({ association: 'same-charger', adapter: {} });
  assert.equal(ChargingRuntime.prototype.ownershipKey.call(fake, 'charger1'), 'charging:mqtt:charger1:same-charger:ownership');
  assert.equal(initialOcppControllerState(scope).kind, 'ocpp-tx-pause');
});

test('OFF supersedes an in-flight install and releases its exact durable intent', async () => {
  const f = fixture(); let entered, complete;
  const waiting = new Promise(resolve => { entered = resolve; });
  f.intercept(async (action, payload, options, result) => {
    if (action !== 'SetChargingProfile') return result();
    result(); entered(); await new Promise(resolve => { complete = resolve; });
    assert.equal(options.guard(), false); throw Error('acknowledgement lost after OFF');
  });
  const setting = f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  await waiting;
  const off = f.controller.update({ enabled: false }); complete(); await setting;
  const view = await off;
  assert.equal(view.phase, 'off'); assert.equal(view.handoverConfirmed, true); assert.equal(f.profiles.size, 0);
  assert.deepEqual(writes(f).map(row => row.action), ['SetChargingProfile', 'ClearChargingProfile']);
  assert.equal(view.pending, null); assert.equal(view.owned, null);
});

test('an immediate plan clears an uncertain pause without resending obsolete intent', async () => {
  const f = fixture();
  f.intercept((action, payload, options, result) => { const reply = result(); if (action === 'SetChargingProfile') throw Error('lost'); return reply; });
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  const view = await f.controller.update({ enabled: true, plan: plan(START) });
  assert.equal(view.phase, 'released'); assert.equal(view.pending, null); assert.equal(f.profiles.size, 0);
  assert.deepEqual(writes(f).map(row => row.action), ['SetChargingProfile', 'ClearChargingProfile']);
});

test('queued command is fenced if the confirmed transaction changes before wire send', async () => {
  const f = fixture();
  f.intercept((action, payload, options, result) => {
    if (action === 'SetChargingProfile') { f.transaction(8); assert.equal(options.guard(), false); throw Error('new transaction'); }
    return result();
  });
  const view = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(view.pending.instruction.transactionId, 7); assert.equal(f.profiles.size, 0);
});

test('identity pause witness is saved from the final Charging read before the native wire write', async () => {
  const f = fixture();
  f.intercept((action, payload, options, result) => {
    if (action === 'SetChargingProfile') {
      assert.equal(f.stored.pending.instruction.pauseRequestedAt, START);
      assert.equal(options.beforeSend(), true);
    }
    return result();
  });
  const control = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(control.owned.requestedAt, START);
  assert.equal(control.owned.pauseRequestedAt, START);
  assert.equal(control.pauseConfirmed, true);
});

test('installing a native pause over an already-stopped transaction grants no identity witness', async () => {
  const f = fixture(); f.snapshot({ connectorStatus: 'SuspendedEVSE', powerKw: 0 });
  const control = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(control.owned.requestedAt, START);
  assert.equal(control.owned.pauseRequestedAt, undefined);
  assert.equal(control.pauseConfirmed, true, 'Ordinary native scheduling retains its existing physical confirmation');
});

test('ordinary native pause replacements confirm continuing zero draw without renewing the physical evidence clock', async () => {
  const f = fixture();
  f.snapshot({ connectorStatus: 'SuspendedEVSE', statusAt: START - MINUTE, powerKw: 0, powerAt: START - 1000 });
  let control = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(control.phase, 'paused'); assert.equal(control.pauseConfirmed, true);
  assert.equal(control.owned.pauseRequestedAt, undefined);
  for (const shift of [20, 40]) {
    f.advance(5000);
    control = await f.controller.update({ enabled: true, plan: plan(START + (30 * 60 - shift) * 1000) });
    assert.equal(control.phase, 'paused'); assert.equal(control.pauseConfirmed, true);
    assert.equal(control.snapshot.powerAt, START - 1000, 'Reading or replacing a profile cannot manufacture a new meter sample');
    assert.equal(control.owned.requestedAt, f.now);
    assert.equal(control.owned.pauseRequestedAt, undefined, 'Ongoing suspension supplies no causal identity witness');
  }
  assert.equal(writes(f).filter(row => row.action === 'SetChargingProfile').length, 3);
  f.advance(MINUTE);
  control = await f.controller.update({ enabled: true });
  assert.equal(control.pauseConfirmed, false, 'The held zero becomes unknown when its source evidence is stale');
});

for (const evidence of ['before suspension', 'missing timestamp', 'positive power', 'stale zero', 'charging dispatch', 'identification'])
test(`native pause cannot reuse unsuitable existing zero evidence: ${evidence}`, async () => {
  const f = fixture({ identification: evidence === 'identification'
    ? { id: 'existing-zero-test', connectedAt: START - MINUTE, phase: 'pausing', pauseUntil: START + 90_000 } : null });
  f.snapshot({ connectorStatus: 'SuspendedEVSE', statusAt: START - MINUTE, powerKw: 0, powerAt: START - 1000 });
  if (evidence === 'before suspension') f.snapshot({ connectorStatus: 'SuspendedEVSE', statusAt: START, powerKw: 0, powerAt: START - 1000 });
  if (evidence === 'missing timestamp') f.snapshot({ connectorStatus: 'SuspendedEVSE', powerKw: 0, powerAt: null });
  if (evidence === 'positive power') f.snapshot({ connectorStatus: 'SuspendedEVSE', powerKw: 1, powerAt: START - 1000 });
  if (evidence === 'stale zero') f.snapshot({ connectorStatus: 'SuspendedEVSE', statusAt: START - 2 * MINUTE, powerKw: 0, powerAt: START - MINUTE - 1 });
  if (evidence === 'charging dispatch') {
    f.snapshot({ connectorStatus: 'Charging', powerKw: 0, powerAt: START - 1000 });
    f.intercept((action, _payload, _options, result) => {
      const response = result();
      if (action === 'SetChargingProfile') f.snapshot({ connectorStatus: 'SuspendedEVSE', statusAt: START - MINUTE, powerKw: 0, powerAt: START - 1000 });
      return response;
    });
  }
  const control = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(control.ownsInstruction, true); assert.equal(control.pauseConfirmed, false);
  if (evidence === 'charging dispatch') assert.equal(control.owned.pauseRequestedAt, START);
});

test('the fresh native pre-write read, rather than the earlier planning read, decides the identity witness', async () => {
  const f = fixture(), read = f.adapter.read; let reads = 0;
  f.adapter.read = async options => {
    if (++reads === 2) f.snapshot({ connectorStatus: 'SuspendedEVSE', powerKw: 0 });
    return read(options);
  };
  const control = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(control.owned.pauseRequestedAt, undefined);
  assert.equal(control.pauseConfirmed, true);
});

test('a stop while the native request is queued revokes its witness and a stopped retry cannot reuse it', async () => {
  const f = fixture();
  f.intercept((action, payload, options, result) => {
    if (action === 'SetChargingProfile') {
      f.advance(1000); f.snapshot({ connectorStatus: 'SuspendedEVSE', statusAt: START + 1000, powerKw: 0 });
      assert.equal(options.guard(), true, 'Transaction authority remains current');
      assert.equal(options.beforeSend(), false, 'The independent natural stop invalidates causal write evidence');
      throw Error('synthetic queued stop');
    }
    return result();
  });
  let control = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(control.owned, null); assert.equal(f.profiles.size, 0);
  assert.equal(control.pending.instruction.pauseRequestedAt, START);
  f.advance(31_000); f.intercept(null);
  control = await f.controller.update({ enabled: true });
  assert.equal(control.owned.pauseRequestedAt, undefined);
  assert.equal(control.pauseConfirmed, true);
});

test('successful native pause response may follow its physical stop without losing transaction authority', async () => {
  const f = fixture();
  f.intercept((action, payload, options, result) => {
    const response = result();
    if (action === 'SetChargingProfile') {
      assert.equal(options.beforeSend(), false, 'The command has now caused the expected status change');
      assert.equal(options.guard(), true, 'Response delivery must not require the old Charging state');
    }
    return response;
  });
  const control = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(control.pauseConfirmed, true); assert.equal(control.owned.pauseRequestedAt, START);
});

test('identity witness persistence failure prevents the native write', async () => {
  const f = fixture(); f.witnessSaveError(true);
  const control = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(control.errorCode, 'storage-failed'); assert.equal(writes(f).length, 0);
  assert.equal(f.stored.pending.instruction.pauseRequestedAt, undefined);
});

test('accepted native installation preserves its witness through readback recovery without resending', async () => {
  const f = fixture(); let fail = true;
  f.intercept((action, payload, options, result) => {
    if (action === 'GetCompositeSchedule' && fail) throw Error('synthetic lost readback');
    return result();
  });
  let control = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(control.pending.accepted, true); assert.equal(control.pending.instruction.pauseRequestedAt, START);
  fail = false; f.advance(1000);
  control = await f.controller.update({ enabled: true });
  assert.equal(control.owned.pauseRequestedAt, START); assert.equal(writes(f).length, 1);
});

test('restart preserves an accepted native pause witness and does not promote unwitnessed current ownership', async () => {
  const f = fixture();
  f.intercept((action, payload, options, result) => {
    if (action === 'GetCompositeSchedule') throw Error('synthetic lost readback');
    return result();
  });
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(f.stored.pending.accepted, true);
  const resumed = fixture({ initialState: f.stored });
  for (const [id, profile] of f.profiles) resumed.profiles.set(id, structuredClone(profile));
  resumed.advance(1000);
  const recovered = await resumed.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(recovered.owned.pauseRequestedAt, START); assert.equal(writes(resumed).length, 0);

  const unwitnessed = structuredClone(resumed.stored); delete unwitnessed.owned.pauseRequestedAt;
  const current = fixture({ initialState: unwitnessed });
  for (const [id, profile] of f.profiles) current.profiles.set(id, structuredClone(profile));
  current.advance(2000);
  const retained = await current.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(retained.ownsInstruction, true); assert.equal(retained.owned.pauseRequestedAt, undefined);
  assert.equal(writes(current).length, 0, 'Current finite cleanup/scheduling duty is restored without inventing a witness');
  for (const pauseRequestedAt of [null, -1, START - 1, recovered.owned.confirmedAt + 1]) {
    const invalid = structuredClone(resumed.stored); invalid.owned.pauseRequestedAt = pauseRequestedAt;
    assert.throws(() => fixture({ initialState: invalid }), /Unsupported native charging ownership/);
  }
});

test('change-reported old status stays valid with fresh connection and fresh zero power', async () => {
  const f = fixture(); f.snapshot({ statusAt: START - 60 * MINUTE });
  const view = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(view.pauseConfirmed, true); assert.equal(view.phase, 'paused');
  f.snapshot({ statusAt: START - 60 * MINUTE, powerAt: START - 2 * MINUTE });
  assert.equal((await f.controller.update({ enabled: true })).pauseConfirmed, false);
  f.snapshot({ statusAt: START + 1000 });
  assert.equal((await f.controller.update({ enabled: true })).errorCode, 'read-failed');
});

test('normalized OCPP status and power preserve their own source and receipt clocks across rereads', async () => {
  const f = fixture();
  f.snapshot({ statusAt: START - 60_000, statusReceivedAt: START - 59_900,
    powerAt: START - 1000, powerReceivedAt: START - 800 });
  const first = f.adapter.normalize(await f.adapter.read());
  assert.equal(first.charging.measuredAt, START - 60_000);
  assert.equal(first.charging.receivedAt, START - 59_900);
  assert.equal(first.connected.receivedAt, START - 59_900);
  assert.equal(first.powerKw.measuredAt, START - 1000);
  assert.equal(first.powerKw.receivedAt, START - 800);
  f.advance(5000);
  const reread = f.adapter.normalize(await f.adapter.read());
  assert.deepEqual(reread.charging, first.charging);
  assert.deepEqual(reread.powerKw, first.powerKw);
  f.snapshot({ statusReceivedAt: null, powerReceivedAt: null });
  const unknown = f.adapter.normalize(await f.adapter.read());
  assert.equal(unknown.charging.receivedAt, null);
  assert.equal(unknown.powerKw.receivedAt, null);
  f.snapshot({ powerReceivedAt: f.now + 1 });
  await assert.rejects(f.adapter.read(), { code: 'read-failed' });
});

test('composite zero is required even after an accepted installation', async () => {
  const f = fixture();
  f.intercept((action, payload, options, result) => {
    const response = result();
    if (action === 'GetCompositeSchedule') response.chargingSchedule.chargingSchedulePeriod = [{ startPeriod: 0, limit: 32 }];
    return response;
  });
  const view = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(view.errorCode, 'readback-mismatch'); assert.equal(view.ownsInstruction, false); assert.equal(view.pauseConfirmed, false);
  assert.equal(view.pending.accepted, true); assert.equal(view.owned, null);
});

function transitionFixture(update) {
  const settings = { enabled: true, readyBy: '07:00' }, item = {
    controller: { update, status: () => ({ phase: 'paused' }) }, adapter: { name: 'cloud' }, lastReconcileAt: START,
  };
  const fake = { closed: false, canControl: () => true, settings, ticks: [], charger: () => item, savedOwnership: () => null,
    tick: options => fake.ticks.push(options), async setAdapter(id, adapter) { item.adapter = adapter; item.controller = { status: () => ({ phase: 'off' }) }; },
    pauseForBackendChange: (id, options) => ChargingRuntime.prototype.pauseForBackendChange.call(fake, id, options),
    finishBackendChange: (id, adapter) => ChargingRuntime.prototype.finishBackendChange.call(fake, id, adapter) };
  return { fake, item, settings };
}

test('backend preparation drains once, holds reconciles and preserves user preferences', async () => {
  let release, calls = [];
  const { fake, item, settings } = transitionFixture(input => {
    calls.push(input); return new Promise(resolve => { release = () => resolve({ owned: null, pending: null, handoverConfirmed: true }); });
  });
  const first = fake.pauseForBackendChange('charger1', { target: 'cloud' }), second = fake.pauseForBackendChange('charger1', { target: 'cloud' });
  assert.ok(item.backendTransition); assert.deepEqual(calls, [{ enabled: false }]);
  await ChargingRuntime.prototype.reconcile.call(fake, 'charger1');
  assert.equal(calls.length, 1, 'periodic reconcile cannot race the drain');
  release(); await Promise.all([first, second]);
  assert.equal(item.backendTransition.ready, true); assert.deepEqual(settings, { enabled: true, readyBy: '07:00' });
  const adapter = { name: 'native' }; await fake.finishBackendChange('charger1', adapter);
  assert.equal(item.backendTransition, null); assert.equal(item.adapter, adapter); assert.deepEqual(fake.ticks, [{ force: true }]);
});

test('unconfirmed backend cleanup stays held and a successful retry permits switching', async () => {
  let clean = false;
  const { fake, item } = transitionFixture(async () => ({ owned: clean ? null : { profileId: 1 }, pending: null, handoverConfirmed: clean }));
  await assert.rejects(fake.pauseForBackendChange('charger1', { target: 'cloud' }), /blocked until/);
  assert.equal(item.backendTransition.ready, false); assert.equal(item.error, 'charging-backend-transition-blocked');
  await assert.rejects(fake.finishBackendChange('charger1', {}), /not been prepared/);
  clean = true; await fake.pauseForBackendChange('charger1', { target: 'cloud' }); assert.equal(item.backendTransition.ready, true);
  fake.setAdapter = async () => { item.error = 'charging-adapter-unavailable'; };
  await assert.rejects(fake.finishBackendChange('charger1', {}), /could not activate/);
  assert.equal(item.backendTransition.ready, true, 'failed activation cannot silently reenable the previous controller');
});

test('a verified price revision retains elapsed history and confirms replacement before committing execution', async () => {
  const f = fixture(), deadlineAt = START + 180 * MINUTE;
  await f.controller.update({ enabled: true, plan: plan(START, { deadlineAt }) });
  f.advance(20 * MINUTE);
  const revised = plan(START + 60 * MINUTE, { id: 'cheaper-price-plan', deadlineAt, requiredGridKwh: 3,
    priceRevision: { previousPlanId: 'synthetic-plan', at: f.now } });
  f.intercept((action, payload, options, result) => { const reply = result(); if (action === 'SetChargingProfile') throw Error('lost reply'); return reply; });
  let view = await f.controller.update({ enabled: true, plan: revised });
  assert.equal(view.execution.planId, 'synthetic-plan'); assert.equal(view.pending.execution.planId, 'cheaper-price-plan');
  f.intercept(null); f.advance(MINUTE); view = await f.controller.update({ enabled: true, plan: revised });
  assert.equal(view.phase, 'paused'); assert.equal(view.execution.planId, 'cheaper-price-plan');
  assert.deepEqual(view.execution.periods, [{ startAt: START, endAt: START + 20 * MINUTE }, { startAt: START + 60 * MINUTE, endAt: null }]);
});

test('a one-day deadline revision needs matching live session request scope before OCPP can pause', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  const deadlineAt = START + 4 * 60 * MINUTE;
  const initial = await f.controller.update({ enabled: true, plan: plan(START, { deadlineAt }) });
  f.advance(30 * MINUTE);
  const deadlineRequest = { actionId: 'one-day-approval', revision: 4,
    connectedAt: initial.session.connectedAt, deadlineAt: deadlineAt + 24 * 60 * MINUTE };
  const revised = plan(START + 5 * 60 * MINUTE, { id: 'one-day-plan', deadlineAt: deadlineRequest.deadlineAt,
    requiredGridKwh: 3, priceRevision: { previousPlanId: 'synthetic-plan', at: f.now, deadlineRequest } });
  for (const supplied of [null, { ...deadlineRequest, revision: 5 }, { ...deadlineRequest, connectedAt: START + 1 }]) {
    const rejected = await f.controller.update({ enabled: true, plan: revised, deadlineRequest: supplied });
    assert.equal(rejected.execution.planId, 'synthetic-plan'); assert.equal(writes(f).length, 0);
  }
  const accepted = await f.controller.update({ enabled: true, plan: revised, deadlineRequest });
  assert.equal(accepted.phase, 'paused'); assert.equal(accepted.execution.planId, 'one-day-plan');
  assert.equal(accepted.execution.deadlineAt, deadlineRequest.deadlineAt);
  assert.equal(writes(f).filter(row => row.action === 'SetChargingProfile').length, 1);
});

test('withdrawing an unconfirmed price revision releases the uncertain pause and keeps original execution', async () => {
  const f = fixture(), deadlineAt = START + 180 * MINUTE, original = plan(START, { deadlineAt });
  await f.controller.update({ enabled: true, plan: original }); f.advance(20 * MINUTE);
  f.intercept((action, payload, options, result) => { const reply = result(); if (action === 'SetChargingProfile') throw Error('lost reply'); return reply; });
  await f.controller.update({ enabled: true, plan: plan(START + 60 * MINUTE, { id: 'revised', deadlineAt, requiredGridKwh: 3,
    priceRevision: { previousPlanId: 'synthetic-plan', at: f.now } }) });
  const view = await f.controller.update({ enabled: true, plan: original });
  assert.equal(view.phase, 'released'); assert.equal(view.execution.planId, original.id); assert.equal(view.pending, null); assert.equal(f.profiles.size, 0);
});

test('gap replanning changes remaining periods while preserving elapsed execution', async () => {
  const f = fixture();
  await f.controller.update({ enabled: true, plan: plan(START, { periods: [
    { startAt: START, endAt: START + 20 * MINUTE }, { startAt: START + 60 * MINUTE, endAt: null }] }) });
  f.advance(20 * MINUTE); await f.controller.update({ enabled: true });
  const profileId = f.stored.owned.profileId;
  const view = await f.controller.update({ enabled: true, plan: plan(START + 45 * MINUTE, { id: 'gap-replanned' }) });
  assert.equal(view.owned.profileId, profileId); assert.equal(view.owned.startAt, START + 45 * MINUTE);
  assert.deepEqual(view.execution.periods, [{ startAt: START, endAt: START + 20 * MINUTE }, { startAt: START + 45 * MINUTE, endAt: null }]);
});

for (const gap of [false, true]) for (const replacementOffset of [-2, 2])
  test(`an imminent ${gap ? 'gap' : 'initial'} pause retains accepted execution when a replacement moves its start by ${replacementOffset} minutes`, async t => {
    const f = fixture(); t.after(() => f.controller.close());
    const startAt = START + 40 * MINUTE;
    const original = plan(gap ? START : startAt, { id: 'accepted-program', periods: gap
      ? [{ startAt: START, endAt: START + 20 * MINUTE }, { startAt, endAt: null }]
      : [{ startAt, endAt: null }] });
    await f.controller.update({ enabled: true, plan: original });
    if (gap) { f.advance(20 * MINUTE); await f.controller.update(); }
    const accepted = structuredClone(f.stored), before = f.calls.length;
    f.advance((gap ? 15 : 35) * MINUTE);
    const replacement = plan(startAt + replacementOffset * MINUTE, { id: 'proposed-replacement' });
    const view = await f.controller.update({ enabled: true, plan: replacement });
    assert.equal(view.phase, 'paused'); assert.equal(view.errorCode, null);
    assert.equal(view.pauseConfirmed, true);
    assert.deepEqual(view.owned, accepted.owned);
    assert.deepEqual(view.execution, accepted.execution, 'A rejected proposal cannot become accepted execution');
    assert.ok(f.calls.slice(before).length > 0, 'The accepted pause receives fresh native readback');
    assert.ok(f.calls.slice(before).every(row => row.action === 'GetCompositeSchedule'), 'Retaining the pause sends no replacement or release');
    f.advance(5 * MINUTE);
    const released = await f.controller.update({ enabled: true, plan: replacement });
    assert.equal(released.phase, 'released'); assert.equal(released.errorCode, null);
    assert.equal(released.execution.planId, original.id);
    assert.equal(released.owned, null);
    assert.deepEqual(writes(f).map(row => row.action), ['SetChargingProfile', 'ClearChargingProfile']);
  });

test('an unsendable pause replacement cannot hide contrary native readback', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  await f.controller.update({ enabled: true, plan: plan(START + 40 * MINUTE) });
  f.advance(35 * MINUTE);
  f.intercept((action, _payload, _options, result) => {
    const reply = result();
    if (action === 'GetCompositeSchedule') reply.chargingSchedule.chargingSchedulePeriod[0].limit = 16;
    return reply;
  });
  const view = await f.controller.update({ enabled: true, plan: plan(START + 42 * MINUTE, { id: 'proposed-replacement' }) });
  assert.equal(view.errorCode, 'readback-mismatch');
  assert.equal(view.pauseConfirmed, false); assert.equal(view.ownsInstruction, false);
  assert.equal(writes(f).length, 1);
});

for (const delay of ['saving', 'queued'])
  test(`an OCPP replacement that becomes too short while ${delay} leaves the original profile in place`, async t => {
    const f = fixture(); t.after(() => f.controller.close());
    await f.controller.update({ enabled: true, plan: plan(START + 40 * MINUTE) });
    const accepted = structuredClone(f.stored), profiles = structuredClone(f.profiles);
    f.advance(20 * MINUTE);
    if (delay === 'saving') f.saveHook(state => {
      if (state.pending?.action === 'install') { f.saveHook(null); f.advance(2000); }
    });
    else f.intercept((action, _payload, options, result) => {
      if (action !== 'SetChargingProfile') return result();
      f.advance(2000);
      assert.equal(options.beforeSend(), false);
      throw Object.assign(Error('Dispatch refused'), { code: 'ocpp-request-revoked' });
    });
    const replacement = plan(f.now + 10 * MINUTE + 1000, { id: 'late-replacement' });
    const state = await f.controller.update({ enabled: true, plan: replacement });
    assert.equal(state.pauseConfirmed, true);
    assert.equal(state.pending, null);
    assert.deepEqual(state.owned, accepted.owned);
    assert.deepEqual(state.execution, accepted.execution);
    assert.deepEqual(f.profiles, profiles);
    assert.equal(writes(f).some(call => call.action === 'ClearChargingProfile'), false);
  });

test('restart reconfirms the accepted pause before retaining it over a short replacement', async t => {
  const first = fixture();
  await first.controller.update({ enabled: true, plan: plan(START + 40 * MINUTE, { id: 'accepted-program' }) });
  const saved = structuredClone(first.stored), profiles = structuredClone(first.profiles);
  await first.controller.close();
  const f = fixture({ initialState: saved }); t.after(() => f.controller.close());
  for (const [id, profile] of profiles) f.profiles.set(id, profile);
  f.advance(35 * MINUTE);
  const view = await f.controller.update({ enabled: true, plan: plan(START + 42 * MINUTE, { id: 'proposed-replacement' }) });
  assert.equal(view.phase, 'paused'); assert.equal(view.pauseConfirmed, true); assert.equal(view.errorCode, null);
  assert.deepEqual(view.owned, saved.owned); assert.deepEqual(view.execution, saved.execution);
  assert.ok(f.calls.some(row => row.action === 'GetCompositeSchedule'));
  assert.equal(writes(f).length, 0);
});

test('a short replacement cannot fall back over an unresolved native replacement command', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  await f.controller.update({ enabled: true, plan: plan(START + 40 * MINUTE, { id: 'accepted-program' }) });
  f.advance(20 * MINUTE);
  f.intercept((action, _payload, _options, result) => {
    const reply = result();
    if (action === 'SetChargingProfile') throw Error('synthetic lost reply');
    return reply;
  });
  await f.controller.update({ enabled: true, plan: plan(START + 50 * MINUTE, { id: 'uncertain-replacement' }) });
  const pending = structuredClone(f.stored.pending), count = writes(f).length;
  assert.equal(pending.action, 'install');
  f.intercept(null); f.advance(15 * MINUTE);
  const view = await f.controller.update({ enabled: true, plan: plan(START + 38 * MINUTE, { id: 'short-replacement' }) });
  assert.notEqual(view.phase, 'paused'); assert.equal(view.pauseConfirmed, false);
  assert.deepEqual(view.pending, pending); assert.equal(view.execution.planId, 'accepted-program');
  assert.equal(writes(f).length, count);
});

test('backend preparation permits an empty drained controller despite unrelated readback unavailability', async () => {
  const { fake, item } = transitionFixture(async () => ({ owned: null, pending: null, handoverConfirmed: false }));
  await fake.pauseForBackendChange('charger1', { target: 'cloud' }); assert.equal(item.backendTransition.ready, true);
});

test('close drains the current operation while retaining finite ownership for pairing handover', async () => {
  const f = fixture(); await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  const profileId = f.stored.owned.profileId; await f.controller.close();
  assert.equal(f.profiles.has(profileId), true); assert.equal(f.stored.owned.profileId, profileId);
  await f.controller.update({ enabled: false });
  assert.equal(writes(f).length, 1, 'close revokes all new commands rather than clearing a peer transfer obligation');
});

test('exact profile cleanup permits a current connection with unconfirmed transaction, never a missing profile ID', async () => {
  const current = { transport: 'ocpp', scope, connectionId: 'connection', readAt: START, online: true,
    connectorStatus: 'Available', statusAt: START, transactionId: 7, transactionStartedAt: START - MINUTE,
    transactionConfirmed: false, pluggedIn: false, powerKw: 0, powerAt: START };
  const writes = [];
  const adapter = createOcppScheduleAdapter({ scope, clock: () => START, canControl: () => true,
    readSnapshot: () => current,
    isCurrent: (snapshot, { requireTransaction = true } = {}) => snapshot.connectionId === current.connectionId
      && (!requireTransaction || current.transactionConfirmed),
    request: async (action, payload, options) => { assert.equal(options.guard(), true); writes.push({ action, payload }); return { status: 'Accepted' }; } });
  const snapshot = await adapter.read();
  await adapter.clear({ profileId: 419 }, snapshot);
  assert.deepEqual(writes, [{ action: 'ClearChargingProfile', payload: { id: 419 } }]);
  for (const instruction of [{}, { profileId: 0 }, { profileId: -1 }, { profileId: 1.5 }])
    await assert.rejects(adapter.clear(instruction, snapshot), { code: 'invalid-plan' });
  await assert.rejects(adapter.install(ocppPauseInstruction({ profileId: 419, transactionId: 7,
    now: START, startAt: START + 30 * MINUTE }), snapshot), { code: 'control-revoked' });
  current.connectionId = 'replacement';
  await assert.rejects(adapter.clear({ profileId: 419 }, snapshot), { code: 'control-revoked' });
  assert.equal(writes.length, 1);
});

test('Charge Now clears only this session’s owned pause, preserves foreign profiles, and resumes planning explicitly', async () => {
  const f = fixture(), future = plan(START + 30 * MINUTE);
  await f.controller.update({ enabled: true, plan: future });
  const ownId = f.stored.owned.profileId, connectedAt = f.controller.status().session.connectedAt;
  f.profiles.set(999999999, { transactionId: 7, validFrom: new Date(START).toISOString(), validTo: new Date(START + 60 * MINUTE).toISOString() });
  let view = await f.controller.update({ enabled: false, plan: future, chargeNow: { connectedAt } });
  assert.equal(view.phase, 'released'); assert.equal(view.execution, null);
  assert.deepEqual(writes(f).at(-1), { action: 'ClearChargingProfile', payload: { id: ownId } });
  assert(f.profiles.has(999999999), 'Native restrictions remain in the charger');
  assert(!f.profiles.has(ownId));
  const count = writes(f).length;
  await f.controller.update({ enabled: true, plan: future, chargeNow: { connectedAt } });
  assert.equal(writes(f).length, count, 'A price plan cannot replace the active session override');
  view = await f.controller.update({ enabled: true, plan: future, chargeNow: null, replan: true });
  assert.equal(view.phase, 'paused'); assert(f.profiles.has(999999999));
  assert.equal(writes(f).at(-1).action, 'SetChargingProfile');
});

test('Charge Now preserves a confirmed native OCPP stop and never sends a remote start', async () => {
  const f = fixture(); f.app(appState(START, true)); await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  const connectedAt = f.controller.status().session.connectedAt;
  f.advance(1000); f.app(appState(f.now, false));
  const view = await f.controller.update({ enabled: false, chargeNow: { connectedAt } });
  assert.equal(view.phase, 'yielded'); assert.equal(view.manual.kind, 'stop');
  assert.equal(f.profiles.size, 0, 'Only the controller’s earlier restriction is removed');
  assert(!writes(f).some(row => /RemoteStart|RemoteStop/.test(row.action)));
});

for (const externalStop of [false, true]) test(`an applied Clear with a lost reply ${externalStop ? 'preserves a later external Stop' : 'cannot become an external release and prevent normal Resume'}`, async t => {
  const f = fixture(), future = plan(START + 30 * MINUTE);
  t.after(() => f.controller.close());
  f.app(appState(START, true));
  const paused = await f.controller.update({ enabled: true, plan: future });
  assert.equal(paused.pauseConfirmed, true);
  assert.ok(f.stored.pauseWitness);
  const connectedAt = paused.session.connectedAt;
  f.advance(1000);
  f.intercept((action, _payload, _options, result) => {
    const reply = result();
    if (action === 'ClearChargingProfile') throw Object.assign(Error('synthetic lost clear response'), { code: 'ocpp-request-timeout' });
    return reply;
  });
  await f.controller.update({ chargeNow: { connectedAt } });
  assert.equal(f.profiles.size, 0, 'The charger applied the exact profile clear despite the lost reply');
  assert.equal(f.stored.pending.action, 'clear');
  assert.equal(f.stored.pending.accepted, false);
  f.intercept(null); f.advance(1000);
  if (externalStop) f.app(appState(f.now, false));
  let view = await f.controller.update();
  assert.equal(view.snapshot.connectorStatus, 'Charging');
  assert.equal(view.manual?.kind ?? null, externalStop ? 'stop' : null,
    'Expected Charging after our own uncertain Clear is not an external instruction');
  assert.equal(writes(f).length, 2, 'The uncertain Clear keeps its existing retry boundary');
  f.advance(30_000);
  view = await f.controller.update();
  assert.equal(view.pending, null, 'A later Unknown reply reconciles the exact cleared profile');
  view = await f.controller.update({ chargeNow: null, replan: true });
  assert.equal(view.phase, externalStop ? 'yielded' : 'paused');
  assert.equal(view.manual?.kind ?? null, externalStop ? 'stop' : null);
  assert.equal(view.pauseConfirmed, !externalStop, 'Normal Resume restores the economic pause without Use automatic');
});

test('an earlier OCPP session’s Charge Now cannot release a new transaction’s planned pause', async () => {
  const f = fixture(); await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  const connectedAt = f.controller.status().session.connectedAt;
  await f.controller.update({ enabled: true, chargeNow: { connectedAt } });
  f.advance(1000); f.snapshot({ pluggedIn: false, connectorStatus: 'Available', statusAt: f.now, transactionId: null, transactionStartedAt: null, transactionConfirmed: false });
  await f.controller.update({ enabled: true });
  f.advance(1000); f.transaction(8); f.snapshot({ transactionStartedAt: f.now });
  const view = await f.controller.update({ enabled: true, plan: plan(START + 40 * MINUTE), chargeNow: { connectedAt } });
  assert.equal(view.phase, 'paused'); assert.equal(view.released, false);
  assert.equal(f.stored.owned.transactionId, 8);
});

const activeIdentification = (phase = 'pausing') => ({ id: 'identify-one', connectedAt: START - MINUTE, phase,
  ...(phase === 'pausing' ? { pauseUntil: START + 90_000 } : {}) });

test('native identification pauses briefly with Automatic OFF and Charge Now and releases immediately afterward', async () => {
  const f = fixture({ identification: activeIdentification('waiting') });
  assert.equal(f.controller.supportsIdentification, true);
  let view = await f.controller.update({ enabled: false, chargeNow: { connectedAt: START - MINUTE } });
  assert.equal(view.phase, 'identifying'); assert.equal(writes(f).length, 0);
  f.identify(activeIdentification());
  view = await f.controller.update({ enabled: false });
  assert.equal(view.phase, 'identifying'); assert.equal(view.pauseConfirmed, true);
  assert.equal(view.owned.purpose, 'identification'); assert.equal(view.owned.identificationId, 'identify-one');
  assert.equal(view.owned.startAt, START + 90_000); assert.equal(view.owned.pauseRequestedAt, START);
  assert.equal(writes(f).length, 1);
  f.identify(snapshot => {
    assert.equal(snapshot.connectorStatus, 'SuspendedEVSE');
    assert.equal(f.controller.status().pauseConfirmed, true, 'fresh pause proof is available before lifecycle decision');
    return null;
  });
  view = await f.controller.update({ enabled: false });
  assert.equal(view.phase, 'released'); assert.equal(view.owned, null); assert.equal(writes(f).length, 2);
});

test('native identification releases only controller profiles and reapplies economics after a released session', async () => {
  const f = fixture();
  let view = await f.controller.update({ enabled: true, plan: plan(START) });
  assert.equal(view.released, true);
  const foreign = ocppPauseInstruction({ profileId: 99, transactionId: 7, now: START, startAt: START + 30 * MINUTE });
  f.profiles.set(99, foreign.payload.csChargingProfiles);
  f.identify(activeIdentification('waiting'));
  view = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(view.phase, 'identifying'); assert.equal(view.released, false);
  assert.equal(f.profiles.has(99), true); assert.equal(writes(f).length, 0);
  f.identify(null);
  view = await f.controller.update({ enabled: true });
  assert.equal(view.phase, 'paused'); assert.equal(view.owned.purpose, undefined);
  assert.equal(f.profiles.has(99), true);
});

test('native identification respects manual Stop, current transaction confirmation and stale session requests', async () => {
  for (const blocked of ['stop', 'transaction', 'session']) {
    const f = fixture({ identification: activeIdentification() });
    if (blocked === 'stop') f.app(appState(START, false));
    if (blocked === 'transaction') { f.confirmed(false); f.identify({ ...activeIdentification(), connectedAt: START }); }
    if (blocked === 'session') f.identify({ ...activeIdentification(), connectedAt: START - 2 * MINUTE });
    const view = await f.controller.update({ enabled: false });
    assert.equal(writes(f).length, 0);
    assert.equal(view.phase, blocked === 'session' ? 'off' : 'unavailable');
  }
});

test('native identification restart retains the exact bounded profile and expiry reapplies the plan', async () => {
  const f = fixture({ identification: activeIdentification() });
  await f.controller.update({ enabled: false });
  const resumed = fixture({ initialState: f.stored, identification: activeIdentification() });
  for (const [key, value] of f.profiles) resumed.profiles.set(key, value);
  let view = await resumed.controller.update({ enabled: false });
  assert.equal(view.phase, 'identifying'); assert.equal(writes(resumed).length, 0);
  assert.equal(view.owned.pauseRequestedAt, START);
  resumed.advance(90_000);
  view = await resumed.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(view.phase, 'paused'); assert.equal(view.owned.purpose, undefined);
  assert.equal(writes(resumed)[0].action, 'ClearChargingProfile');
  assert.equal(writes(resumed)[1].action, 'SetChargingProfile');
});

test('native short identification dispatch requires saved witness, live transaction and unexpired bounded intent', async () => {
  for (const failure of ['storage', 'transaction', 'expiry']) {
    const f = fixture({ identification: activeIdentification() });
    if (failure === 'storage') f.witnessSaveError(true);
    else f.intercept((action, payload, options, result) => {
      if (action === 'SetChargingProfile') {
        if (failure === 'transaction') f.transaction(8);
        else f.advance(90_000);
        assert.equal(options.guard(), false);
        throw Object.assign(Error('synthetic changed authority'), { code: 'control-revoked' });
      }
      return result();
    });
    const view = await f.controller.update({ enabled: false });
    assert.equal(f.profiles.size, 0); assert.equal(view.owned, null);
    if (failure === 'storage') assert.equal(writes(f).length, 0);
  }
});

test('native identification rejects unknown ownership markers and retains the economic minimum duration', async () => {
  const f = fixture({ identification: activeIdentification() });
  await f.controller.update({ enabled: false });
  for (const changed of [{ purpose: 'old-test' }, { identificationId: '' },
    { identificationConnectedAt: START + 1 }, { requestedAt: START - 10 * MINUTE }]) {
    const malformed = structuredClone(f.stored); Object.assign(malformed.owned, changed);
    assert.throws(() => fixture({ initialState: malformed }), /Unsupported native charging ownership/);
  }
  const economic = fixture();
  const view = await economic.controller.update({ enabled: true, plan: plan(START + 90_000) });
  assert.equal(view.errorCode, 'invalid-plan'); assert.equal(writes(economic).length, 0);
});

test('a completed native identification pause becomes the economic profile without clearing its restriction', async () => {
  const f = fixture({ identification: activeIdentification() });
  const initial = await f.controller.update({ enabled: true });
  f.identify(null);
  const final = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(final.phase, 'paused'); assert.equal(final.owned.purpose, undefined);
  assert.equal(final.owned.profileId, initial.owned.profileId);
  assert.equal(writes(f).length, 2); assert.equal(writes(f).every(row => row.action === 'SetChargingProfile'), true);
});

const probeIdentification = (phase = 'charging', extra = {}) => ({ id: 'identify-probe', connectedAt: START - MINUTE,
  phase, mode: 'probe', probeUntil: START + 45_000, returnStartAt: START + 30 * MINUTE,
  ...(phase === 'pausing' ? { pauseUntil: START + 90_000 } : {}), ...extra });

test('bounded identification samples native power without awaiting ACK or holding its original pause deadline', async t => {
  const samples = [];
  const f = fixture({ identification: probeIdentification(), requestMeterReadback: options => {
    assert.equal(options.guard(), true); samples.push(options);
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(Error('cancelled')), { once: true }));
  } });
  t.after(() => f.controller.close());
  assert.equal((await f.controller.update({ enabled: true })).phase, 'identifying');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(samples.length, 1);
  await f.controller.update();
  assert.equal(samples[0].signal.aborted, true, 'Read-only sample cannot hold the next native duty');
  assert.equal(samples.length, 1, 'The existing reconciliation cannot trigger a sample storm');
  f.advance(2000); await f.controller.update();
  assert.equal(samples.length, 2);
  f.advance(43_000);
  const paused = await f.controller.update();
  assert.equal(samples[1].signal.aborted, true);
  assert.equal(paused.owned.startAt, START + 30 * MINUTE);
  assert.equal(writes(f).at(-1).action, 'SetChargingProfile');
  assert.equal(samples.length, 2, 'Expired probe cannot renew its sampling budget');
  f.identify(null); await f.controller.update({ plan: plan(START + 30 * MINUTE) });
  f.advance(2000); await f.controller.update();
  assert.equal(samples.length, 2, 'Ordinary economic operation does not poll via TriggerMessage');
});

test('identification meter ACK supplies no physical pause evidence and invalidation cancels the sample', async t => {
  let count = 0, last;
  const f = fixture({ identification: probeIdentification('pausing'), requestMeterReadback: options => {
    count++; last = options; return Promise.resolve({ status: 'Accepted' });
  } });
  t.after(() => f.controller.close()); f.physicalPause(false);
  const pending = await f.controller.update({ enabled: true });
  assert.equal(count, 1); assert.equal(pending.pauseConfirmed, false); assert.equal(pending.snapshot.powerKw, 7);
  f.controller.invalidate(); assert.equal(last.signal.aborted, true); assert.equal(last.guard(), false);
});

test('scoped identification starts and returns at its original deadline while economic planning remains unresolved', async t => {
  let finishPlanning, plannerCalls = 0, permission = null;
  const planning = new Promise(resolve => { finishPlanning = resolve; });
  const f = fixture({ identification: probeIdentification('waiting'),
    getPlan: () => { plannerCalls++; return planning; } });
  f.adapter.setStartPermission = (snapshot, options) => { permission = snapshot ? options : null; };
  t.after(() => f.controller.close());
  const timely = async input => {
    let completed = false;
    const updating = f.controller.update(input).then(value => { completed = true; return value; });
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(completed, true, 'An independent economic await cannot hold the scoped physical duty');
      return await updating;
    } finally {
      if (!completed) { finishPlanning(plan(START + 30 * MINUTE)); await updating; }
    }
  };
  let view = await timely({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(view.phase, 'identifying'); assert.equal(plannerCalls, 0);
  assert.equal(permission.until, START + 45_000); assert.equal(permission.guard(), true);
  f.advance(45_000);
  view = await timely({ enabled: true });
  assert.equal(permission, null); assert.equal(view.pauseConfirmed, true);
  assert.equal(view.owned.startAt, START + 30 * MINUTE);
  assert.equal(view.owned.pauseRequestedAt, START + 45_000);
  assert.equal(plannerCalls, 0, 'Expiry returns to the original economic hold without running a new search');
  f.identify(null);
  let completed = false;
  const ordinary = f.controller.update({ enabled: true }).then(value => { completed = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(plannerCalls, 1); assert.equal(completed, false);
  finishPlanning(plan(START + 30 * MINUTE));
  view = await ordinary;
  assert.equal(view.phase, 'paused'); assert.equal(view.owned.purpose, undefined);
  assert.equal(writes(f).length, 1, 'Ordinary economics can adopt the already confirmed return profile');
});

test('new scoped physical duties preempt an obsolete unresolved economic wait without adopting its late result', async t => {
  for (const action of ['identify', 'off', 'charge-now']) await t.test(action, async t => {
    let finishPlanning, calls = 0;
    const planning = new Promise(resolve => { finishPlanning = resolve; });
    const f = fixture({ getPlan: () => { calls++; return planning; } });
    t.after(() => f.controller.close());
    const obsolete = f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    if (action === 'identify') f.identify(probeIdentification('pausing'));
    f.controller.invalidate();
    let completed = false;
    const current = f.controller.update({ enabled: action !== 'off',
      ...(action === 'charge-now' ? { chargeNow: { connectedAt: START - MINUTE } } : {}) })
      .then(value => { completed = true; return value; });
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(completed, true, 'The old plan cannot hold an invalidating physical request');
      const view = await current;
      assert.equal(view.phase, action === 'identify' ? 'identifying' : action === 'off' ? 'off' : 'released');
      if (action === 'identify') assert.equal(view.pauseConfirmed, true);
      const before = f.controller.status(), commands = writes(f).length;
      finishPlanning(plan(START + 60 * MINUTE)); await obsolete;
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(f.controller.status(), before);
      assert.equal(writes(f).length, commands);
    } finally { finishPlanning(plan(START + 60 * MINUTE)); await Promise.all([obsolete, current]); }
  });
});

test('revoked takeover planning cannot block OFF or apply its late plan', async t => {
  let finishPlanning, requested;
  const planning = new Promise(resolve => { finishPlanning = resolve; });
  const f = fixture({ nativeTakeover: true, getPlan: (_snapshot, options) => { requested = options; return planning; } });
  t.after(() => f.controller.close());
  f.app(appState(START, false));
  const ready = await f.controller.update({ enabled: false });
  const obsolete = f.controller.update({ enabled: true, takeover: ready.takeover.token });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requested, { takeover: true });
  f.controller.invalidate();
  let completed = false;
  const off = f.controller.update({ enabled: false }).then(value => { completed = true; return value; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(completed, true);
    assert.equal((await off).phase, 'off');
    const before = f.controller.status();
    finishPlanning(plan(START + 30 * MINUTE)); await obsolete;
    assert.deepEqual(f.controller.status(), before);
    assert.equal(writes(f).length, 0); assert.equal(f.nativeCalls.length, 0);
  } finally { finishPlanning(plan(START + 30 * MINUTE)); await Promise.all([obsolete, off]); }
});

test('planning-only OCPP interruption releases economics without interrupting native profile installation', async t => {
  let finish, planning = false;
  const held = new Promise(resolve => { finish = resolve; });
  const f = fixture({ getPlan: () => { planning = true; return held; } });
  t.after(async () => { finish(plan(START + 30 * MINUTE)); await f.controller.close(); });
  const first = f.controller.update({ enabled: true });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(planning, true);
  assert.equal(f.controller.interruptPlanning(), true);
  f.identify(probeIdentification('pausing'));
  let release, entered;
  const writing = new Promise(resolve => { entered = resolve; });
  f.intercept(async (action, _payload, options, result) => {
    if (action === 'SetChargingProfile') {
      entered(); await new Promise(resolve => { release = resolve; });
      assert.equal(options.guard(), true, 'The planning hook must not revoke native preflight');
    }
    return result();
  });
  const pause = f.controller.update({ enabled: true });
  await writing;
  assert.equal(f.controller.interruptPlanning(), false);
  release(); assert.equal((await pause).pauseConfirmed, true);
  const commands = writes(f).length;
  finish(plan(START + 60 * MINUTE)); await first;
  assert.equal(writes(f).length, commands);
});

test('economic identification releases normal charging then installs only a zero profile until the economic return', async () => {
  const f = fixture();
  const economic = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  f.identify(probeIdentification());
  let view = await f.controller.update({ enabled: true });
  assert.equal(view.phase, 'identifying'); assert.equal(view.owned, null);
  assert.deepEqual(writes(f).at(-1), { action: 'ClearChargingProfile', payload: { id: economic.owned.profileId } });
  f.advance(10_000); f.identify(probeIdentification('pausing'));
  view = await f.controller.update({ enabled: true });
  assert.equal(view.pauseConfirmed, true); assert.equal(view.owned.mode, 'probe');
  assert.equal(view.owned.startAt, START + 30 * MINUTE); assert.equal(view.owned.pauseRequestedAt, START + 10_000);
  assert.equal(Object.hasOwn(view.owned, 'currentA'), false);
  assert.equal(Object.hasOwn(f.adapter.capabilities, 'identificationCurrentControl'), false);
  for (const call of writes(f).filter(row => row.action === 'SetChargingProfile'))
    assert.deepEqual(call.payload.csChargingProfiles.chargingSchedule.chargingSchedulePeriod, [{ startPeriod: 0, limit: 0 }]);
  const count = writes(f).length;
  f.identify(null); view = await f.controller.update({ enabled: true });
  assert.equal(view.phase, 'paused'); assert.equal(view.owned.purpose, undefined); assert.equal(view.owned.mode, undefined);
  assert.equal(writes(f).length, count, 'Economic waiting adopts the existing zero profile without releasing charging');
});

test('an expired or queued normal-current probe cannot release a native pause', async () => {
  for (const queued of [false, true]) {
    const f = fixture();
    await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
    f.identify(probeIdentification());
    if (queued) f.intercept((action, payload, options, result) => {
      if (action === 'ClearChargingProfile') {
        f.advance(45_000); assert.equal(options.guard(), false);
        throw Object.assign(Error('synthetic expired release'), { code: 'control-revoked' });
      }
      return result();
    });
    else f.advance(45_000);
    let view = await f.controller.update({ enabled: true });
    if (queued) {
      assert.equal(view.errorCode, 'control-revoked'); f.intercept(null);
      view = await f.controller.update({ enabled: true });
    }
    assert.equal(view.errorCode, null); assert.equal(view.pauseConfirmed, true);
    assert.equal(view.owned.mode, 'probe'); assert.equal(view.owned.startAt, START + 30 * MINUTE);
    assert.deepEqual(writes(f).at(-1).payload.csChargingProfiles.chargingSchedule.chargingSchedulePeriod, [{ startPeriod: 0, limit: 0 }]);
    assert.equal(f.profiles.size, 1, 'The same owned restriction remains in place throughout expiry handling');
  }
});

test('normal-current probe directives reject cap metadata and unsupported bounds before any write', async () => {
  for (const extra of [{ currentA: 6 }, { probeUntil: START + 6 * MINUTE }, { returnStartAt: START + 49 * 3600_000 }, { unknown: true }]) {
    const f = fixture({ identification: probeIdentification('charging', extra) });
    const view = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
    assert.equal(view.errorCode, 'invalid-plan'); assert.equal(writes(f).length, 0);
  }
});

test('native pause confirmation cannot cross a connection or transaction change after readback', async () => {
  for (const change of ['connection', 'transaction', 'unconfirmed', 'offline']) {
    const f = fixture(); let compositeReturned = false, replaced = false;
    f.intercept((_action, _payload, _options, result) => {
      const response = result(); if (_action === 'GetCompositeSchedule') compositeReturned = true; return response;
    });
    const read = f.adapter.read;
    f.adapter.read = async options => {
      if (compositeReturned && !replaced) {
        replaced = true;
        if (change === 'connection') { f.reconnect(); f.confirmed(true); }
        else if (change === 'transaction') f.transaction(8);
        else if (change === 'unconfirmed') f.confirmed(false);
        else f.connected(false);
      }
      return read(options);
    };
    const view = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
    assert.ok(replaced); assert.equal(view.errorCode, 'control-revoked', change);
    assert.equal(view.ownsInstruction, false); assert.equal(view.pauseConfirmed, false);
    assert.equal(writes(f).length, 1, 'The earlier owned profile remains a scoped restoration obligation');
  }
});

const noNativeSchedule = () => ({ enabled: 'none', delayed: null, daily: null, weekly: null, offPeak: null, tariff: null });
const stoppedApp = at => ({ ...appState(at, false), schedule: noNativeSchedule() });

test('native Use automatic confirms an economic zero profile before clearing the displayed stop', async () => {
  const f = fixture({ nativeTakeover: true }); f.app(stoppedApp(START));
  const prior = await f.controller.update({ enabled: false, plan: plan(START + 30 * MINUTE) });
  assert.equal(prior.takeover.available, true);
  const result = await f.controller.update({ enabled: true, takeover: prior.takeover.token });
  assert.equal(result.takeover.state, 'confirmed'); assert.equal(result.takeover.attemptToken, prior.takeover.token);
  assert.equal(f.nativeCalls.length, 1); assert.equal(f.nativeCalls[0].paused, true);
  assert.equal(result.manual, null); assert.equal(result.phase, 'paused');
  assert.equal(writes(f).length, 1); assert.equal(writes(f)[0].action, 'SetChargingProfile');
  const restarted = fixture({ initialState: f.stored, nativeTakeover: true }); restarted.app(result.appControl);
  await restarted.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(restarted.nativeCalls.length, 0, 'restarting never replays explicit cloud handover');
  f.advance(1000); f.app(stoppedApp(f.now));
  const later = await f.controller.update({ enabled: true }); assert.equal(later.manual.kind, 'stop');
  assert.equal(later.phase, 'yielded'); assert.equal(f.nativeCalls.length, 1);
});

test('native handover preserves timeout, cancellation and protocol failures at pause installation and confirmation', async () => {
  for (const [action, step, expectedAccepted] of [
    ['SetChargingProfile', 'takeover-pause-install', false],
    ['GetCompositeSchedule', 'takeover-pause-confirm', true],
  ]) for (const [code, message] of [
    ['ocpp-request-timeout', /command timeout/],
    ['ocpp-request-aborted', /command was cancelled/],
    ['ocpp-request-failed', /protocol error/],
  ]) {
    const f = fixture({ nativeTakeover: true }); f.app(stoppedApp(START));
    const prior = await f.controller.update({ enabled: false, plan: plan(START + 30 * MINUTE) });
    f.intercept((command, payload, options, result) => {
      if (command === action) throw Object.assign(new Error('private upstream response'), { code });
      return result();
    });
    const result = await f.controller.update({ enabled: true, takeover: prior.takeover.token });
    assert.equal(result.errorCode, code); assert.equal(result.reasonCode, step);
    assert.match(result.reason, message);
    assert.match(result.reason, action === 'SetChargingProfile' ? /could not install the planned charging pause/ : /could not confirm the planned charging pause/);
    assert.equal(result.takeover.state, 'blocked'); assert.equal(result.phase, 'unconfirmed');
    assert.equal(f.nativeCalls.length, 0, 'A failed planned pause cannot clear the existing native stop');
    assert.equal(result.snapshot.appControl.stopped, true);
    assert.equal(f.stored.pending.action, 'install'); assert.equal(f.stored.pending.accepted, expectedAccepted);
    assert.equal(f.stored.pending.instruction.transactionId, 7, 'The durable transaction-scoped obligation remains recoverable');
    assert.doesNotMatch(JSON.stringify(result), /private upstream response/);
  }
});

test('native handover sanitizes unsupported upstream codes without losing the failed step', async () => {
  for (const code of ['https://private.example.invalid/private-token', 'toString']) {
    const f = fixture({ nativeTakeover: true }); f.app(stoppedApp(START));
    const prior = await f.controller.update({ enabled: false, plan: plan(START + 30 * MINUTE) });
    f.intercept(() => { throw Object.assign(new Error('private upstream response'), { code }); });
    const result = await f.controller.update({ enabled: true, takeover: prior.takeover.token });
    assert.equal(result.errorCode, 'command-failed'); assert.equal(result.reasonCode, 'takeover-pause-install');
    assert.doesNotMatch(JSON.stringify(result), /private upstream response|private\.example|private-token|toString/);
    assert.equal(f.nativeCalls.length, 0);
  }
});

test('native handover identifies the final readback failure and retains uncertain write ownership', async () => {
  const f = fixture({ nativeTakeover: ({ appControl }) => ({ ...appControl, stopped: false, enabled: true }) });
  f.app(stoppedApp(START));
  const prior = await f.controller.update({ enabled: false, plan: plan(START + 30 * MINUTE) });
  const result = await f.controller.update({ enabled: true, takeover: prior.takeover.token });
  assert.equal(result.errorCode, 'readback-mismatch'); assert.equal(result.reasonCode, 'takeover-native-confirm');
  assert.equal(result.takeover.state, 'blocked'); assert.ok(f.stored.takeoverPending); assert.ok(f.stored.owned);
  assert.equal(f.nativeCalls.length, 1);
  const later = await f.controller.update({ enabled: true });
  assert.equal(later.errorCode, 'takeover-unconfirmed'); assert.equal(later.reasonCode, null);
  assert.equal(f.nativeCalls.length, 1, 'Uncertain handover cannot be replayed by ordinary polling');
});

for (const changed of [false, true]) test(`Use automatic ${changed ? 'rejects a newly observed different schedule' : 'retains its instruction token when a cloud schedule read is unavailable'}`, async t => {
  const f = fixture({ nativeTakeover: true });
  t.after(() => f.controller.close());
  const baseline = { ...appState(START, true), schedule: noNativeSchedule() };
  f.app(baseline);
  const prior = await f.controller.update({ enabled: false, plan: plan(START + 30 * MINUTE) });
  f.app({ ...baseline, schedule: changed ? { ...noNativeSchedule(), enabled: 'daily', daily: {
    timezone: 'UTC', periods: [{ maximumAmps: 8, startTime: '12:00:00', stopTime: '12:05:00' }] } } : null });
  const result = await f.controller.update({ enabled: true, takeover: prior.takeover.token });
  assert.equal(result.takeover.state, changed ? 'blocked' : 'confirmed');
  assert.equal(result.errorCode, changed ? 'takeover-stale' : null);
  assert.equal(f.nativeCalls.length, changed ? 0 : 1);
  assert.equal(result.pauseConfirmed, !changed);
});

test('native Use automatic permanently removes a native schedule when the plan is open', async () => {
  const f = fixture({ nativeTakeover: true });
  f.app({ ...appState(START, true), schedule: { ...noNativeSchedule(), enabled: 'daily', daily: { timezone: 'UTC',
    periods: [{ maximumAmps: 16, startTime: '10:00:00', stopTime: '12:00:00' }] } } });
  const prior = await f.controller.update({ enabled: false, plan: plan(START) });
  const result = await f.controller.update({ enabled: true, takeover: prior.takeover.token });
  assert.equal(result.takeover.state, 'confirmed'); assert.equal(result.phase, 'released');
  assert.equal(result.appControl.schedule.enabled, 'none'); assert.equal(result.manual, null);
  assert.equal(f.nativeCalls.length, 1); assert.equal(writes(f).length, 0);
});

test('native Use automatic requires current displayed evidence and a transaction for an economic delay', async () => {
  const f = fixture({ nativeTakeover: true }); f.app(stoppedApp(START));
  let prior = await f.controller.update({ enabled: false, plan: plan(START + 30 * MINUTE) });
  f.advance(1000); f.app(stoppedApp(f.now));
  let result = await f.controller.update({ enabled: true, takeover: prior.takeover.token });
  assert.equal(result.errorCode, 'takeover-stale'); assert.equal(result.takeover.state, 'blocked');
  assert.equal(f.nativeCalls.length, 0); assert.equal(writes(f).length, 0);
  f.confirmed(false); prior = await f.controller.update({ enabled: true });
  result = await f.controller.update({ enabled: true, takeover: prior.takeover.token });
  assert.equal(result.errorCode, 'transaction-unconfirmed'); assert.equal(f.nativeCalls.length, 0);
  assert.equal(writes(f).length, 0);
});

test('native Use automatic never claims success after unconfirmed cloud handover or retries a dispatch', async () => {
  const f = fixture({ nativeTakeover: () => { throw Object.assign(new Error('synthetic outage'), { code: 'readback-failed' }); } });
  f.app(stoppedApp(START));
  const prior = await f.controller.update({ enabled: false, plan: plan(START + 30 * MINUTE) });
  const result = await f.controller.update({ enabled: true, takeover: prior.takeover.token });
  assert.equal(result.takeover.state, 'blocked'); assert.equal(f.nativeCalls.length, 1);
  assert.equal(result.errorCode, 'readback-failed'); assert.equal(result.reasonCode, 'takeover-native-handover');
  assert.match(result.reason, /could not replace the previous charger instructions/);
  await f.controller.update({ enabled: true }); assert.equal(f.nativeCalls.length, 1);
});

test('automatic takes over a new physical connection and preserves a later schedule across restart', async () => {
  const f = fixture({ nativeTakeover: true });
  const schedule = at => ({ ...appState(at, true), schedule: { ...noNativeSchedule(), enabled: 'daily',
    daily: { timezone: 'UTC', periods: [{ maximumAmps: 16, startTime: '10:00:00', stopTime: '12:00:00' }] } } });
  f.app(schedule(START));
  const first = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(first.phase, 'paused'); assert.equal(first.manual, null);
  assert.equal(f.nativeCalls.length, 1); assert.equal(f.nativeCalls[0].paused, true);
  f.advance(1000); f.app(schedule(f.now));
  const later = await f.controller.update({ enabled: true });
  assert.equal(later.phase, 'yielded'); assert.equal(later.manual.kind, 'window');
  const restarted = fixture({ initialState: f.stored, nativeTakeover: true });
  restarted.advance(1000); restarted.app(schedule(restarted.now));
  const preserved = await restarted.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(preserved.phase, 'yielded'); assert.equal(restarted.nativeCalls.length, 0);
  restarted.advance(1000); restarted.snapshot({ pluggedIn: false, connectorStatus: 'Available', transactionConfirmed: false });
  await restarted.controller.update({ enabled: true });
  restarted.advance(1000); restarted.transaction(8);
  restarted.snapshot({ transactionStartedAt: restarted.now, statusAt: restarted.now });
  restarted.app(schedule(restarted.now));
  const next = await restarted.controller.update({ enabled: true });
  assert.equal(next.manual, null); assert.equal(restarted.nativeCalls.length, 1);
  assert.equal(restarted.nativeCalls[0].paused, true);
});

test('automatic pauses a recovered transaction without inventing its start time', async () => {
  const f = fixture();
  f.snapshot({ transactionStartedAt: null, transactionProvenance: 'meter-values', transactionConfirmedAt: START });
  const result = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(result.phase, 'paused'); assert.equal(result.snapshot.transactionStartedAt, null);
  assert.equal(result.session.connectedAt, START);
  assert.equal(writes(f)[0].payload.csChargingProfiles.transactionId, 7);
  f.advance(1000); f.snapshot({ pluggedIn: false, connectorStatus: 'Available', transactionConfirmed: false,
    transactionStartedAt: null, transactionProvenance: 'meter-values', transactionConfirmedAt: START });
  await f.controller.update({ enabled: true });
  f.advance(1000); f.snapshot({ transactionStartedAt: null, transactionProvenance: 'meter-values', transactionConfirmedAt: START });
  const stale = await f.controller.update({ enabled: true });
  assert.equal(stale.errorCode, 'transaction-unconfirmed', 'old recovery cannot authorize the next connection');
});

test('start authorization follows the plan before a transaction exists and is revoked on close', async () => {
  const f = fixture(); let permission = null;
  f.adapter.setStartPermission = (snapshot, options) => { permission = snapshot ? { snapshot, ...options } : null; };
  f.confirmed(false); f.snapshot({ connectorStatus: 'Preparing', transactionId: null, transactionStartedAt: null });
  const app = { ...appState(START, true), schedule: noNativeSchedule() }; f.app(app);
  await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(permission, null, 'plug-and-charge must not authorize an expensive waiting period');
  const open = { id: 'open', startAt: START, periods: [{ startAt: START, endAt: START + 20_000 }, { startAt: START + 30 * MINUTE, endAt: null }] };
  await f.controller.update({ enabled: true, plan: open });
  assert.equal(permission.until, START + 20_000); assert.equal(permission.guard(), true);
  const prior = permission; f.controller.invalidate();
  assert.equal(permission, null); assert.equal(prior.guard(), false);
  f.advance(1000); f.app({ ...app, readAt: f.now, stopped: true, stopAt: f.now });
  await f.controller.update({ enabled: true, plan: open });
  assert.equal(permission, null, 'a later native pause wins over the open automatic window');
  await f.controller.close(); assert.equal(permission, null);
});

test('a pending automatic takeover preserves the pause until transaction recovery and fences newer instructions', async () => {
  const f = fixture({ nativeTakeover: true }); f.app(stoppedApp(START)); f.confirmed(false);
  const pending = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(pending.errorCode, 'transaction-unconfirmed'); assert.ok(pending.automaticTakeover);
  assert.equal(f.nativeCalls.length, 0);
  f.advance(1000); f.app({ ...stoppedApp(START), readAt: f.now }); f.confirmed(true);
  const adopted = await f.controller.update({ enabled: true });
  assert.equal(adopted.phase, 'paused'); assert.equal(f.nativeCalls.length, 1);
  const changed = fixture({ nativeTakeover: true }); changed.app(stoppedApp(START)); changed.confirmed(false);
  await changed.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  changed.advance(1000); changed.app(stoppedApp(changed.now)); changed.confirmed(true);
  const newer = await changed.controller.update({ enabled: true });
  assert.equal(newer.automaticTakeover, null); assert.equal(changed.nativeCalls.length, 0);
});

const sessionPause = { connectedAt: START - MINUTE, requestedAt: START };

test('late physical Pause confirmation updates the public phase before a delayed witness save', async t => {
  // The runtime's authority callback itself reads controller status. Public
  // presentation must never call that callback recursively.
  const f = fixture({ hasAuthority: () => { f.controller.status(); return true; } });
  t.after(() => f.controller.close());
  f.snapshot({ statusAt: START, powerAt: START - 1 });
  const first = await f.controller.update({ enabled: true, sessionPause });
  assert.equal(first.phase, 'pause-unconfirmed');
  assert.equal(first.sessionPause.confirmed, false);
  const prior = structuredClone(f.stored), nativeWrites = writes(f).length;
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  f.saveHook(state => { if (state.pauseWitness) { entered(); return gate; } });
  f.advance(1000); f.snapshot({ statusAt: START, powerAt: f.now });
  const update = f.controller.update();
  await started;
  try {
    const view = f.controller.status();
    assert.equal(view.sessionPause.confirmed, true);
    assert.equal(view.phase, 'paused');
    assert.match(view.reason, /Paused until unplugging/);
    assert.deepEqual(f.stored, prior, 'Presentation does not complete the pending witness save');
    assert.equal(writes(f).length, nativeWrites, 'Confirmation does not repeat a native setting');
    f.authority(false);
    assert.equal(f.controller.status().phase, 'paused', 'Observed stopping does not grant command authority');
    assert.equal(writes(f).length, nativeWrites);
    f.authority(true); f.advance(61_000);
    assert.equal(f.controller.status().sessionPause.confirmed, false);
    assert.equal(f.controller.status().phase, 'pause-unconfirmed', 'A pending save cannot renew physical freshness');
  } finally { f.saveHook(null); release(); await update; }
});

test('session pause is a strict nonexpiring zero profile in the single owned slot', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  const scheduled = await f.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  const view = await f.controller.update({ sessionPause });
  assert.equal(view.sessionPause.active, true); assert.equal(view.sessionPause.confirmed, true);
  assert.equal(view.owned.profileId, scheduled.owned.profileId);
  assert.equal(view.owned.purpose, 'session-pause'); assert.equal(view.owned.startAt, null);
  const profile = writes(f).at(-1).payload.csChargingProfiles;
  assert.equal(Object.hasOwn(profile, 'validTo'), false);
  assert.equal(Object.hasOwn(profile.chargingSchedule, 'duration'), false);
  assert.deepEqual(profile.chargingSchedule.chargingSchedulePeriod, [{ startPeriod: 0, limit: 0 }]);
  assert.equal(writes(f).some(row => row.action === 'ClearChargingProfile'), false);
  assert.doesNotThrow(() => validateOcppChargingOwnershipState(f.stored));
  for (const changes of [{ startAt: START + MINUTE }, { connectedAt: START + 1 }, { purpose: 'old-pause' }, { identificationId: 'mixed' }]) {
    const invalid = structuredClone(f.stored); Object.assign(invalid.owned, changes);
    assert.throws(() => validateOcppChargingOwnershipState(invalid), /Unsupported native charging ownership/);
  }
  const standalone = ocppSessionPauseInstruction({ profileId: 1, transactionId: 7, connectedAt: START - MINUTE, now: START });
  assert.equal(standalone.startAt, null);
  f.advance(3 * 24 * 60 * MINUTE);
  const later = await f.controller.update({ enabled: false, chargeNow: { connectedAt: sessionPause.connectedAt }, plan: plan(START) });
  assert.equal(later.sessionPause.confirmed, true, 'Neither deadlines, Charge now, nor the Automatic preference expires a retained pause');
  assert.equal(writes(f).length, 2);
});

test('session pause preempts a pending economic search and does not call identification', async t => {
  let planning = 0, identifying = 0, reached;
  const pending = new Promise(resolve => { reached = resolve; });
  const f = fixture({ getPlan: () => { planning++; reached(); return new Promise(() => {}); },
    identification: () => { identifying++; return null; } });
  t.after(() => f.controller.close());
  let permission = null; f.adapter.setStartPermission = value => { permission = value; };
  const old = f.controller.update({ enabled: true }); await pending;
  const before = identifying;
  const paused = await f.controller.update({ sessionPause }); await old;
  assert.equal(paused.sessionPause.confirmed, true); assert.equal(planning, 1);
  assert.equal(identifying, before); assert.equal(permission, null);
});

test('session pause waits for transaction proof without authorizing a replacement Start', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  f.confirmed(false); let permission = null; f.adapter.setStartPermission = value => { permission = value; };
  const pending = await f.controller.update({ enabled: false, sessionPause: { connectedAt: START, requestedAt: START }, chargeNow: { connectedAt: START } });
  assert.equal(pending.sessionPause.active, true); assert.equal(pending.sessionPause.confirmed, false);
  assert.equal(pending.errorCode, 'transaction-unconfirmed'); assert.equal(permission, null); assert.equal(writes(f).length, 0);
  f.confirmed(true);
  assert.equal((await f.controller.update()).sessionPause.confirmed, true);
});

test('session pause persists through cloud loss, socket reconnect, transaction rollover, and same-version restart', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  let view = await f.controller.update({ enabled: false, sessionPause });
  const saved = structuredClone(f.stored), payload = structuredClone(view.owned.payload.csChargingProfiles);
  const restart = fixture({ initialState: saved }); t.after(() => restart.controller.close());
  restart.profiles.set(payload.chargingProfileId, payload);
  restart.advance(1000); restart.reconnect();
  view = await restart.controller.update({ enabled: false, sessionPause });
  assert.equal(view.sessionPause.active, true); assert.equal(view.sessionPause.confirmed, false);
  assert.equal(writes(restart).length, 0);
  restart.confirmed(true);
  assert.equal((await restart.controller.update()).sessionPause.confirmed, true);
  assert.equal(writes(restart).length, 0, 'Restored exact ownership is read back, without resending the profile');
  restart.advance(1000); restart.transaction(8);
  restart.snapshot({ transactionStartedAt: restart.now });
  view = await restart.controller.update();
  assert.equal(view.sessionPause.confirmed, true); assert.equal(view.session.connectedAt, sessionPause.connectedAt);
  assert.equal(view.owned.transactionId, 8);
  assert.deepEqual(writes(restart).map(row => row.action), ['ClearChargingProfile', 'SetChargingProfile']);
  assert.equal(restart.nativeCalls.length, 0, 'Cloud absence never triggers cloud recovery');
});

test('pause to Automatic replaces the same profile before any release, while Charge now clears only its owned profile', async t => {
  const f = fixture(); t.after(() => f.controller.close()); let permission = null;
  f.adapter.setStartPermission = value => { permission = value; };
  let view = await f.controller.update({ enabled: false, sessionPause });
  const id = view.owned.profileId;
  view = await f.controller.update({ enabled: true, sessionPause: null, plan: plan(START + 30 * MINUTE) });
  assert.equal(view.owned.profileId, id); assert.equal(view.owned.purpose, undefined);
  assert.equal(permission, null); assert.equal(view.pauseConfirmed, true);
  assert.deepEqual(writes(f).map(row => row.action), ['SetChargingProfile', 'SetChargingProfile']);
  await f.controller.update({ enabled: false, sessionPause });
  view = await f.controller.update({ sessionPause: null, chargeNow: { connectedAt: sessionPause.connectedAt } });
  assert.equal(view.phase, 'released'); assert.equal(view.enabled, false); assert.equal(view.owned, null);
  assert.deepEqual(writes(f).at(-1), { action: 'ClearChargingProfile', payload: { id } });
});

test('an unconfirmed pause persists with withheld Start and cannot be promoted by zero draw alone', async t => {
  const f = fixture(); t.after(() => f.controller.close()); let permission = null;
  f.adapter.setStartPermission = value => { permission = value; };
  f.intercept((action, _payload, _options, result) => {
    const reply = result();
    if (action === 'SetChargingProfile') throw Object.assign(Error('lost reply'), { code: 'ocpp-request-timeout' });
    return reply;
  });
  let view = await f.controller.update({ enabled: true, sessionPause });
  assert.equal(view.sessionPause.confirmed, false); assert.equal(view.pending.accepted, false);
  assert.equal(view.sessionPause.supersededAt, null); assert.equal(permission, null);
  f.intercept(null); f.advance(1000);
  view = await f.controller.update();
  assert.equal(view.sessionPause.confirmed, false); assert.equal(writes(f).length, 1);
  f.advance(30_000);
  assert.equal((await f.controller.update()).sessionPause.confirmed, true);
  f.advance(1000); f.physicalPause(false); f.snapshot({ powerKw: 0 });
  view = await f.controller.update();
  assert.equal(view.sessionPause.confirmed, false); assert.equal(view.sessionPause.supersededAt, null);
  assert.equal(view.owned.purpose, 'session-pause'); assert.equal(permission, null);
});

test('only a later positively observed native Resume supersedes a session pause using its original source clock', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  f.app(appState(START - 1000, false));
  let view = await f.controller.update({ enabled: false, sessionPause });
  assert.equal(view.sessionPause.confirmed, true);
  f.advance(5000); f.app({ ...appState(START + 2000, true), readAt: f.now });
  view = await f.controller.update();
  assert.equal(view.sessionPause.active, false); assert.equal(view.sessionPause.supersededAt, START + 2000);
  assert.equal(view.externalResumeAt, START + 2000); assert.equal(view.owned, null);
  const restart = fixture({ initialState: f.stored }); t.after(() => restart.controller.close()); restart.advance(6000);
  restart.app(null);
  view = await restart.controller.update({ enabled: false, sessionPause });
  assert.equal(view.sessionPause.supersededAt, START + 2000, 'Saved source evidence survives cloud loss and runtime-save retry');
  assert.equal(writes(restart).length, 0);
});

test('confirmed unplug cleans up session ownership and old intent cannot pause the next physical connection', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  const first = await f.controller.update({ enabled: false, sessionPause });
  f.advance(1000); f.transaction(null); f.confirmed(false);
  f.snapshot({ pluggedIn: false, connectorStatus: 'Available', transactionStartedAt: null });
  const unplugged = await f.controller.update();
  assert.equal(unplugged.sessionPause.active, false); assert.equal(unplugged.owned, null);
  assert.deepEqual(writes(f).at(-1).payload, { id: first.owned.profileId });
  f.advance(1000); f.transaction(8); f.confirmed(true);
  f.snapshot({ transactionStartedAt: f.now });
  const next = await f.controller.update();
  assert.equal(next.sessionPause.active, false); assert.equal(next.phase, 'off');
  assert.equal(writes(f).length, 2);
});

test('explicit Charge now takeover works while Automatic is off and bypasses an unrelated economic wait', async t => {
  let planning = 0;
  const f = fixture({ nativeTakeover: true, getPlan: () => { planning++; throw Error('must not plan'); } });
  t.after(() => f.controller.close());
  f.app(stoppedApp(START));
  const stopped = await f.controller.update({ enabled: false });
  const result = await f.controller.update({ chargeNow: { connectedAt: sessionPause.connectedAt },
    takeover: stopped.takeover.token, takeoverMode: 'charge-now' });
  assert.equal(result.takeover.state, 'confirmed'); assert.equal(result.phase, 'released'); assert.equal(result.enabled, false);
  assert.equal(result.manual, null); assert.equal(planning, 0); assert.equal(f.nativeCalls.length, 1);
});

test('failed session-pause persistence sends no native mutation and retains withdrawn Start', async t => {
  const f = fixture(); t.after(() => f.controller.close()); let permission = null;
  f.adapter.setStartPermission = value => { permission = value; };
  await f.controller.update({ enabled: true, plan: plan(START) });
  assert.notEqual(permission, null);
  f.saveError(true);
  const view = await f.controller.update({ sessionPause });
  assert.equal(view.errorCode, 'storage-failed'); assert.equal(view.sessionPause.confirmed, false);
  assert.equal(permission, null); assert.equal(writes(f).length, 0);
});

test('a positive Resume clears pause intent even when an external schedule arrives in the same observation', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  const empty = { enabled: 'none', delayed: null, daily: null, weekly: null, offPeak: null, tariff: null };
  f.app({ ...appState(START - 1000, false), schedule: empty });
  await f.controller.update({ enabled: false, sessionPause });
  f.advance(2000);
  f.app({ ...appState(f.now, true), schedule: normalizeScheduleState({ ...empty, enabled: 'delayed', delayed: {
    startTime: '18:00', timezone: 'Europe/Helsinki', maximumAmps: 16 } }) });
  const view = await f.controller.update();
  assert.equal(view.sessionPause.supersededAt, f.now); assert.equal(view.sessionPause.active, false);
  assert.equal(view.owned, null); assert.ok(['window', 'schedule'].includes(view.manual.kind));
});

test('unresolved own native Resume cannot be mistaken for an external action cancelling a newer pause', async t => {
  const initialState = initialOcppControllerState(scope);
  initialState.session = { transactionId: 7, connected: true, connectedAt: START - MINUTE, lastDisconnectedAt: null };
  initialState.appControl = appState(START - 2000, false);
  initialState.takeoverPending = { connectedAt: START - MINUTE, requestedAt: START - 1000,
    beforeSchedule: 'b'.repeat(64), afterSchedule: 'c'.repeat(64), enabledAt: START - 2000, stopAt: START - 2000, local: false };
  const f = fixture({ initialState }); t.after(() => f.controller.close());
  f.advance(1000); f.app(appState(f.now, true));
  const view = await f.controller.update({ enabled: false, sessionPause });
  assert.equal(view.sessionPause.active, true); assert.equal(view.sessionPause.confirmed, true);
  assert.equal(view.sessionPause.supersededAt, null); assert.equal(view.externalResumeAt, null);
  assert.ok(view.takeoverPending);
});

test('same-second source precision preserves original local Stop receipt for ending an earlier Charge now', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  f.advance(200);
  await f.controller.update({ enabled: false, chargeNow: { connectedAt: sessionPause.connectedAt } });
  f.advance(300);
  const stop = { transactionId: 7, at: START, receivedAt: START + 500, reason: 'Remote' };
  f.snapshot({ nativeStop: stop });
  let view = await f.controller.update();
  assert.equal(view.externalStopAt, START); assert.equal(view.manual.at, START);
  assert.deepEqual(view.externalStop, stop);
  assert.equal(ocppLocalStopAfter(view.externalStop, START + 200), true,
    'Only the existing same-source-second rule can order this original receipt after Charge now');
  f.advance(10_000);
  view = await f.controller.update();
  assert.equal(view.externalStopAt, START, 'Polling never renews the source clock');
  assert.deepEqual(view.externalStop, stop, 'Polling never renews the original receipt clock');
  const restart = fixture({ initialState: f.stored }); t.after(() => restart.controller.close());
  restart.advance(11_000);
  const restored = await restart.controller.update({ enabled: false, chargeNow: { connectedAt: sessionPause.connectedAt } });
  assert.deepEqual(restored.externalStop, stop, 'Persisted original local evidence remains available without a new source reading');
  assert.equal(ocppLocalStopAfter(restored.externalStop, START + 200), true);
});

test('buffered local Stop retains its older source time and cannot cancel a newer Charge now merely on late receipt', async t => {
  const f = fixture(); t.after(() => f.controller.close());
  f.advance(5000);
  const chargeNowAt = f.now;
  await f.controller.update({ enabled: false, chargeNow: { connectedAt: sessionPause.connectedAt } });
  f.advance(5000);
  const stop = { transactionId: 7, at: START + 1000, receivedAt: f.now, reason: 'Local' };
  f.snapshot({ nativeStop: stop });
  const view = await f.controller.update();
  assert.equal(view.manual.at, stop.at); assert.equal(view.externalStopAt, stop.at);
  assert.deepEqual(view.externalStop, stop);
  assert.equal(ocppLocalStopAfter(view.externalStop, chargeNowAt), false,
    'Later receipt outside the source second cannot relabel an old Stop as a new instruction');
  assert.doesNotThrow(() => validateOcppChargingOwnershipState(f.stored));
  const malformed = structuredClone(f.stored); malformed.manual.localStop.at += 1000;
  assert.throws(() => validateOcppChargingOwnershipState(malformed), /Unsupported native charging ownership/);
});

test('OCPP takeoverRequired includes a baseline native schedule with no manual event and excludes owned profiles', async t => {
  const f = fixture({ nativeTakeover: true }); t.after(() => f.controller.close());
  f.app({ ...appState(START, true), schedule: { ...noNativeSchedule(), enabled: 'daily', daily: { timezone: 'UTC',
    periods: [{ maximumAmps: 16, startTime: '10:00:00', stopTime: '12:00:00' }] } } });
  let view = await f.controller.update({ enabled: false, plan: plan(START) });
  assert.equal(view.manual, null); assert.equal(view.takeoverRequired, true);
  assert.equal(view.takeover.available, true);
  view = await f.controller.update({ enabled: false, chargeNow: { connectedAt: view.session.connectedAt },
    takeover: view.takeover.token, takeoverMode: 'charge-now' });
  assert.equal(view.takeover.state, 'confirmed'); assert.equal(view.takeoverRequired, false);
  assert.equal(f.nativeCalls.length, 1);
  const own = fixture(); t.after(() => own.controller.close());
  view = await own.controller.update({ enabled: true, plan: plan(START + 30 * MINUTE) });
  assert.equal(view.pauseConfirmed, true); assert.equal(view.takeoverRequired, false);
  own.advance(1000);
  view = await own.controller.update({ sessionPause: { connectedAt: view.session.connectedAt, requestedAt: own.now } });
  assert.equal(view.sessionPause.confirmed, true); assert.equal(view.takeoverRequired, false);
});
