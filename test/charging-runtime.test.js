import { readChargingRuntime, writeChargingRuntime } from '../src/charging/runtime-storage.js';
import { withReportDatabase } from './helpers/report-database.js';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChargingRuntime } from '../src/charging/runtime.js';
import { normalizeScheduleState, scheduleFingerprint, delayedScheduleFor, easeeChargerTelemetry } from '../src/charging/easee.js';
import { Store } from '../src/storage/store.js';
import { Recorder } from '../src/storage/recorder.js';
import { VoltageEstimator } from '../src/storage/voltage.js';
import { createShellyController } from '../src/charging/shelly-evse.js';
import { shellyProfile } from '../src/charging/shelly-profile.js';
import { createOcppScheduleAdapter } from '../src/charging/ocpp.js';
import { chargingPlannerInput } from '../src/charging/planner-input.js';
import { fixture as jointFixture } from './helpers/charging-joint-fixture.js';

const HOUR = 3_600_000, initialNow = Date.parse('2026-01-15T00:00:00Z');
function fixture(charging = {}, saved = {}, automatic = {}) {
  let now = initialNow;
  const association = createHash('sha256').update(JSON.stringify(['easee', undefined, undefined])).digest('hex');
  for (const [key, value] of Object.entries(saved)) if (key === 'charging:mqtt') { value.version = 7; for (const record of Object.values(value.chargers ?? {})) record.association = association; }
  const values = new Map(Object.entries(saved)), writes = [];
  const store = {
    getState: key => structuredClone(values.get(key)),
    setState(key, value) {
      if (store.fail) throw new Error('database temporarily locked');
      writes.push(key); values.set(key, structuredClone(value));
    },
  };
  withReportDatabase(store, undefined, values);
  if (values.has('charging:mqtt')) {
    const initial = values.get('charging:mqtt'); values.delete('charging:mqtt');
    writeChargingRuntime(store, 'charging:mqtt', initial);
  }
  const engine = {};
  const options = { engine, store, config: { input: 'mqtt', charging }, clock: () => now, canControl: () => true };
  const create = () => {
    const runtime = new ChargingRuntime(options);
    if (!values.has('charging:mqtt')) {
      for (const [id, enabled] of Object.entries({ charger1: false, charger2: false, ...automatic }))
        runtime.chargers[id].controls.enabled = enabled;
      runtime.refreshSettings();
    }
    runtime.setMqttStatus({connected:true,subscribed:true},'bmw');
    runtime.teslaCapture = { snapshot: () => ({ connected: true, pluggedIn: false, assignment: 'bmw' }) };
    return runtime;
  };
  return { store, values, writes, engine, config: options.config, create, setNow: value => { now = value; }, clock: () => now };
}
function fakeAdapter(clock) {
  let schedule = normalizeScheduleState({ enabled: 'none' });
  let voltageV = [230, 230, 230];
  const observed = { online: true, enabled: true, mode: 2, pluggedIn: true, manualStop: false, outputPhase: 30, powerKw: 0 };
  const limits = { circuitA: [16, 16, 16], chargerA: 16, cableA: 32,
    dynamicChargerA: 16, equalizerAvailableA: [16, 16, 16] };
  const calls = [];
  const snapshot = () => ({ schedule: structuredClone(schedule), fingerprint: scheduleFingerprint(schedule),
    controlFingerprint: 'unchanged-control', controlKnown: true, ...observed, reason: schedule.enabled === 'none' ? 0 : 54,
    readAt: clock(), modeAt: observed.modeAt ?? clock(), reasonAt: clock(), limits: structuredClone(limits),
    observations: { ...(observed.powerMeasuredAt === undefined ? {} : { 120: { at: observed.powerMeasuredAt } }),
      ...(observed.modeAt === undefined ? {} : { 109: { at: observed.modeAt } }) },
    supply: { availableCurrentA: [...limits.equalizerAvailableA], propertyCurrentA: [0, 0, 0],
      chargerCurrentA: [0, 0, 0], voltageV, observedAt: clock(), observationTimes: { voltage: [clock(), clock(), clock()] } } });
  return {
    calls,
    setSchedule(value) { schedule = normalizeScheduleState(value); },
    setObservation(value) { Object.assign(observed, value); },
    setLimits(value) { Object.assign(limits, value); },
    setVoltage(value) { voltageV = value; },
    async read() { calls.push({ kind: 'read' }); return snapshot(); },
    async installDelayed(input) {
      await input.beforeWrite?.(snapshot());
      assert.equal(input.canMutate(), true);
      assert.equal(input.startAt % 1000, 0);
      calls.push({ kind: 'install', startAt: input.startAt, maximumAmps: input.maximumAmps });
      schedule = normalizeScheduleState({ ...schedule, enabled: 'delayed', delayed: delayedScheduleFor(input, clock()) });
      return snapshot();
    },
    async clear(input) {
      assert.equal(input.canMutate(), true);
      assert.equal(input.expectedFingerprint, scheduleFingerprint(schedule));
      calls.push({ kind: 'clear' });
      schedule = normalizeScheduleState({ ...schedule, enabled: 'none' });
      return snapshot();
    },
  };
}
const preferences = { defaults: { capacityKwh: 20 } };
const prices = [20, 1, 1, 20].map((price, index) => ({ start: initialNow + index * HOUR, end: initialNow + (index + 1) * HOUR, price }));
const chargerView = (runtime, id = 'charger1') => runtime.status().chargers.find(item => item.id === id);
const editSession = (runtime, id, changes) => {
  const view = chargerView(runtime, id);
  return runtime.setChargerSettings(id, { scope: 'session', association: view.association,
    sessionId: view.request?.sessionId, revision: view.request?.revision, changes });
};
const packet = (soc, at, readingId = 'reading-1', extra = {}) => JSON.stringify({ provider: 'bmw-cardata', soc, measuredAt: at, readingId, ...extra });

test('Charge now native refusal returns to ordinary Automatic while unknown or current-limited starts retain the request', async t => {
  for (const restriction of ['charger-fault', 'charging-authorization', 'no-headroom', 'evse-command-unconfirmed']) {
    const f = fixture(), runtime = f.create(); t.after(() => runtime.close());
    const adapter = fakeAdapter(f.clock);
    await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
    await runtime.tick({ prices }); await runtime.reconcile(); runtime.tick = () => {};
    const view = chargerView(runtime);
    await runtime.chargeNow('charger1', { association: view.association, sessionId: view.request.sessionId, revision: view.request.revision });
    adapter.setObservation(restriction === 'charger-fault' ? { faulted: true, mode: 5 }
      : restriction === 'charging-authorization' ? { authorizationBlocked: true, mode: 7 }
        : restriction === 'no-headroom' ? { powerKw: 0 } : { online: false });
    await runtime.reconcile('charger1');
    const failed = ['charger-fault', 'charging-authorization'].includes(restriction);
    assert.equal(runtime.chargers.charger1.request.chargeNow === true, !failed, restriction);
    assert.equal(runtime.chargers.charger1.controls.enabled, failed, restriction);
  }
});

test('cloud date representability reaches worker inputs through real runtime views without restricting OCPP', async t => {
  for (const transport of ['cloud', 'ocpp']) {
    const f = fixture(preferences), runtime = f.create(); t.after(() => runtime.close());
    const cloud = fakeAdapter(f.clock), cloudSnapshot = await cloud.read();
    const snapshot = transport === 'cloud' ? cloudSnapshot : { ...cloudSnapshot, transport: 'ocpp',
      statusAt: initialNow, connectorStatus: 'Preparing', powerAt: initialNow, transactionConfirmed: true };
    const adapter = transport === 'cloud' ? cloud : createOcppScheduleAdapter({ scope: 'a'.repeat(64),
      readSnapshot: () => snapshot, request: () => { throw Error('No wire operation expected'); }, clock: f.clock });
    const item = runtime.chargers.charger1;
    item.adapter = adapter;
    item.controller = { status: () => ({ snapshot, phase: 'off' }), close() {} };
    const view = chargerView(runtime), worker = chargingPlannerInput({ now: initialNow, chargers: [view] }).chargers[0];
    assert.equal(view.capabilities.localClockSchedule === true, transport === 'cloud');
    assert.equal(worker.capabilities.localClockSchedule === true, transport === 'cloud');
    assert.equal(worker.capabilities.minimumPauseMs, 10 * 60_000);
  }
});

const flexibilityInput = (runtime, action = 'allow', actionId = 'test-allowance') => {
  const view = chargerView(runtime);
  return { association: view.association, sessionId: view.request.sessionId, revision: view.request.revision, action, actionId };
};
function syntheticElectricityForecast(f) {
  let available = true;
  f.engine.contract = () => ({ periods: [{ from: 0, marginCtPerKwh: 0, taxCtPerKwh: 0, vatRate: 0,
    tariff: 'day-night', transferRates: { vatIncluded: false, dayCtPerKwh: 0, nightCtPerKwh: 0,
      winterDayCtPerKwh: 0, otherCtPerKwh: 0 } }] });
  f.engine.electricityForecast = { snapshot: () => ({ enabled: true, available,
    fetchedAt: initialNow, generatedAt: initialNow, expiresAt: initialNow + 6 * HOUR,
    intervals: Array.from({ length: 48 }, (_, index) => ({ start: initialNow + index * HOUR,
      end: initialNow + (index + 1) * HOUR, spotCtPerKwh: 1, unit: 'c/kWh', vatIncluded: false,
      predicted: true, source: 'nordpool-predict-fi' })) }) };
  return value => { available = value; };
}

for (const retainedPower of [false, true])
test(`missing Tesla feed preserves unknown identity across runtime persistence, polling and restart (${retainedPower ? 'retained power proof' : 'no consumed proofs'})`, async t => {
  const f = fixture(preferences), seed = f.create(); t.after(() => seed.close());
  delete seed.teslaCapture;
  seed.persist();
  const saved = readChargingRuntime(f.store, seed.key);
  const powerProof = retainedPower ? { association: 'synthetic-previous-tesla-source', receivedAt: initialNow - 1000 } : null;
  saved.consumedTeslaPower = powerProof;
  saved.consumedTeslaCurrent = null;
  writeChargingRuntime(f.store, seed.key, saved);
  await seed.close();
  for (const restarted of [false, true]) {
    const runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
    delete runtime.teslaCapture;
    assert.equal(runtime.teslaCapture, undefined, 'The source is genuinely absent');
    assert.deepEqual(runtime.consumedTeslaPower, powerProof);
    assert.equal(runtime.consumedTeslaCurrent, null);
    await runtime.setAdapter('charger1', adapter);
    await runtime.tick({ prices }); await runtime.reconcile(); await runtime.planningFlight;
    runtime.persist();
    const stored = readChargingRuntime(f.store, runtime.key), writes = f.writes.length;
    assert.deepEqual(stored.consumedTeslaPower, powerProof);
    assert.equal(stored.consumedTeslaCurrent, null);
    assert.equal(stored.chargers.charger1.vehicleMatch, null);
    for (let poll = 0; poll < 3; poll++) {
      const view = chargerView(runtime);
      assert.notEqual(view.vehicle.state, 'identified');
      assert.equal(view.vehicle.id, null);
      assert.equal(view.vehicle.source, null);
      assert.equal(runtime.telemetry().charger1.vehicle.id, null);
    }
    assert.equal(f.writes.length, writes, 'Polling cannot persist or manufacture identity evidence');
    assert.ok(adapter.calls.every(call => call.kind === 'read'), 'Missing vehicle evidence grants no charging instruction');
    assert.equal(runtime.error, null);
    await runtime.close();
    if (!restarted) f.setNow(f.clock() + 1000);
  }
});

test('forecast-only current prices allow a worker plan to publish as the clock advances', async t => {
  const f = fixture(preferences, {}, { charger1: true }); syntheticElectricityForecast(f);
  const runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices: [] }); await runtime.reconcile();
  await runtime.planningFlight;
  const request = runtime.plannerService.request;
  let requests = 0;
  runtime.plannerService.request = async options => {
    const result = await request(options);
    if (++requests === 1) f.setNow(f.clock() + 1);
    return result;
  };
  runtime.lastEconomicSearch = null;
  await runtime.updatePlan(f.clock());
  assert.equal(requests, 1, 'Unchanged active forecast prices must not discard the completed worker result');
  assert.equal(chargerView(runtime).plan.usesForecast, true);
  assert.equal(chargerView(runtime).plan.feasible, true);
  assert.equal(runtime.error, null);
});

test('ongoing equivalent planning notifications cannot starve a completed worker result', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices }); await runtime.reconcile();
  await runtime.planningFlight;
  const requestedAt = f.clock() + 1000;
  f.setNow(requestedAt);
  const request = runtime.plannerService.request.bind(runtime.plannerService);
  let searches = 0, notifications = 0;
  runtime.plannerService.request = async options => {
    const result = await request(options);
    searches++;
    // The probe wakeup is every two seconds. Keep notifications arriving
    // during each asynchronous search, stopping only after a bounded failure
    // witness so a regressed test cannot hang indefinitely.
    if (searches <= 4) {
      const evidence = runtime.planningEvidence();
      for (let tick = 0; tick < 2; tick++) {
        f.setNow(f.clock() + 2000);
        void runtime.tick(); notifications++;
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(runtime.planningEvidence(), evidence, 'These wakeups contain no changed planning evidence');
      }
    }
    return result;
  };
  runtime.prices = prices.map(row => ({ ...row, price: row.price + 1 }));
  await runtime.updatePlan(requestedAt);
  assert.equal(searches, 1, 'The result publishes while notifications are still arriving');
  assert.equal(notifications, 2);
  assert.equal(runtime.coordination.at, requestedAt, 'The forecast retains its original calculation time');
  await runtime.planningFlight;
  assert.equal(runtime.planningRequest, null, 'Equivalent queued work finishes through cheap reuse');
  assert.equal(chargerView(runtime).plan.feasible, true);
});

for (const changed of ['control', 'source-current', 'authority', 'connection', 'price'])
test(`a planning notification cannot admit a worker result after changed ${changed} evidence`, async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices }); await runtime.reconcile();
  await runtime.planningFlight;
  const previousAt = runtime.coordination.at;
  f.setNow(f.clock() + 1000);
  const request = runtime.plannerService.request.bind(runtime.plannerService);
  let searches = 0;
  runtime.plannerService.request = async options => {
    if (options.fixedPeriods?.charger1) return request(options);
    if (++searches === 2) assert.equal(runtime.coordination.at, previousAt, 'The obsolete first result was not published');
    const result = await request(options);
    if (searches === 1) {
      const evidence = runtime.planningEvidence(), item = runtime.chargers.charger1;
      if (changed === 'control') {
        item.controls = { enabled: false, revision: item.controls.revision + 1 };
        runtime.revision++; runtime.refreshSettings();
      } else if (changed === 'authority') runtime.canControl = () => false;
      else if (changed === 'price') runtime.prices = prices.map(row => ({ ...row, price: row.price + 5 }));
      else {
        // Publish a newly observed native value through the same controller
        // snapshot consumed by runtime views; no command is authorized here.
        const status = item.controller.status.bind(item.controller);
        item.controller.status = () => {
          const observed = status();
          if (changed === 'source-current') observed.snapshot.limits.chargerA = 6;
          else observed.session = { ...observed.session, connectedAt: observed.session.connectedAt + 1 };
          return observed;
        };
      }
      assert.notEqual(runtime.planningEvidence(), evidence);
      void runtime.updatePlan(f.clock(), { background: true });
      await new Promise(resolve => setImmediate(resolve));
    }
    return result;
  };
  runtime.prices = prices.map(row => ({ ...row, price: row.price + 1 }));
  await runtime.updatePlan(f.clock());
  assert.ok(searches >= (changed === 'control' ? 1 : 2) && searches <= (changed === 'price' ? 3 : changed === 'control' ? 1 : 2), 'Changed evidence gets bounded fresh work; disabled requests need no optimizer');
  assert.equal(runtime.coordination.at, f.clock());
});

test('one-day preview and selected forecast cost stay outside published accounting and stored hourly data', async t => {
  const f = fixture(preferences, {}, { charger1: true }), setAvailable = syntheticElectricityForecast(f);
  const runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  const official = [30, 20, 20, 30].map((price, index) => ({ start: initialNow + index * HOUR,
    end: initialNow + (index + 1) * HOUR, price }));
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices: official }); await runtime.reconcile();
  let view = chargerView(runtime);
  assert.ok(view.plan.finishAt <= initialNow + 4 * HOUR); assert.equal(view.plan.usesForecast, false);
  assert.equal(runtime.getPlanningPrices().some(row => row.predicted), true);
  f.setNow(initialNow + 15 * 60_000); await runtime.reconcile();
  const preview = await runtime.previewFlexibility('charger1', { association: view.association,
    sessionId: view.request.sessionId, revision: view.request.revision });
  assert.equal(preview.comparison.available, true, preview.comparison.reason);
  assert.ok(preview.comparison.savingsCents > 100); assert.ok(preview.comparison.uncertaintyPremiumCents > 0);
  await runtime.setFlexibility('charger1', flexibilityInput(runtime));
  view = chargerView(runtime);
  assert.equal(view.plan.usesForecast, true); assert.ok(view.plan.startAt >= initialNow + 4 * HOUR);
  assert.equal(view.control.phase, 'waiting');
  assert.equal(view.sessionCost.usesForecast, true);
  assert.ok(Math.abs(view.sessionCost.totalCents - view.sessionCost.accruedCents - view.plan.costCents) < 1e-6);
  assert.ok(runtime.chargers.charger1.sessionCost.unitPriceCt >= 20, 'predictions cannot lower the accrued-cost fallback rate');
  assert.deepEqual(runtime.prices, official);
  const saved = readChargingRuntime(f.store, 'charging:mqtt');
  assert.equal(JSON.stringify(saved).includes('"predicted":true'), false, 'no prediction rows in ordinary runtime or replica state');
  assert.equal(JSON.stringify(saved).includes('decisionPriceSnapshot'), false);
  assert.equal(saved.chargers.charger1.sessionCost.prices.some(row => row.priceCtPerKwh === 1), false);
  const granted = view.deadlineAt;
  setAvailable(false); await runtime.tick({ prices: official }); await runtime.reconcile();
  assert.equal(chargerView(runtime).deadlineAt, granted, 'an outage cannot revoke authorized time');
  assert.equal(runtime.getPlanningPrices().some(row => row.predicted), false);
  assert.equal(chargerView(runtime).plan.usesForecast, false);
});

test('ordinary scheduling uses forecasts before its deadline and extra-day permission does not create their saving', async t => {
  const f = fixture({ defaults: { capacityKwh: 20, readyBy: '08:00' } }, {}, { charger1: true });
  const setAvailable = syntheticElectricityForecast(f);
  const runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  const official = [30, 20, 20, 30].map((price, index) => ({ start: initialNow + index * HOUR,
    end: initialNow + (index + 1) * HOUR, price }));
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices: official }); await runtime.reconcile();
  let view = chargerView(runtime);
  const deadline = view.deadlineAt;
  assert.equal(view.request.flexibility, undefined);
  assert.equal(view.plan.usesForecast, true);
  assert.ok(view.plan.startAt >= initialNow + 4 * HOUR);
  assert.ok(view.plan.finishAt <= deadline);
  assert.ok(view.plan.uncertaintyPremiumCents > 0);
  assert.equal(view.control.phase, 'waiting');
  assert.equal(view.sessionCost.usesForecast, true);
  assert.ok(Math.abs(view.sessionCost.totalCents - view.sessionCost.accruedCents - view.plan.costCents) < 1e-6);
  assert.ok(runtime.chargers.charger1.sessionCost.unitPriceCt >= 20);
  const comparison = (await runtime.calculateFlexibilityPreview('charger1')).comparison;
  assert.equal(comparison.available, true, comparison.reason);
  assert.ok(Math.abs(comparison.savingsCents) < 1e-6);
  assert.ok(Math.abs(comparison.riskAdjustedSavingsCents) < 1e-6);
  assert.equal(comparison.recommended, false);
  assert.ok(comparison.normalUncertaintyPremiumCents > 0);
  assert.ok(Math.abs(comparison.normalUncertaintyPremiumCents - comparison.uncertaintyPremiumCents) < 1e-6);
  await runtime.setFlexibility('charger1', flexibilityInput(runtime));
  await runtime.setFlexibility('charger1', flexibilityInput(runtime, 'cancel', 'test-cancel-allowance'));
  view = chargerView(runtime);
  assert.equal(view.deadlineAt, deadline);
  assert.equal(view.flexibility.active, false);
  assert.equal(view.plan.usesForecast, true, 'canceling extra time does not turn off forecast pricing');
  assert.equal(JSON.stringify(readChargingRuntime(f.store, 'charging:mqtt')).includes('"predicted":true'), false);
  setAvailable(false); await runtime.tick({ prices: official }); await runtime.reconcile();
  assert.equal(chargerView(runtime).deadlineAt, deadline);
  assert.equal(runtime.getPlanningPrices().some(row => row.predicted), false);
  assert.equal(chargerView(runtime).plan.usesForecast, false);
});

test('allowing one day during an open native period waits its minimum run before a confirmed forecast-driven pause', async t => {
  const f = fixture(preferences, {}, { charger1: true }); syntheticElectricityForecast(f);
  const runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  const official = [20, 30, 30, 30].map((price, index) => ({ start: initialNow + index * HOUR,
    end: initialNow + (index + 1) * HOUR, price }));
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices: official }); await runtime.reconcile();
  assert.equal(chargerView(runtime).control.phase, 'released');
  assert.ok(chargerView(runtime).control.execution?.planId, JSON.stringify({ execution: chargerView(runtime).control.execution,
    planId: chargerView(runtime).plan.id, provisional: chargerView(runtime).control.provisional }));
  await runtime.setFlexibility('charger1', flexibilityInput(runtime));
  assert.equal(chargerView(runtime).control.phase, 'active', 'the revised program continues its committed first period');
  await runtime.planningFlight;
  assert.equal(chargerView(runtime).control.execution.periods[0].startAt, initialNow);
  assert.equal(chargerView(runtime).control.execution.periods[0].endAt, initialNow + 15 * 60_000);
  assert.equal(adapter.calls.filter(call => call.kind === 'install').length, 0, 'approval cannot pause the current run early');
  f.setNow(initialNow + 15 * 60_000); await runtime.tick({ prices: official }); await runtime.reconcile();
  assert.equal(chargerView(runtime).control.phase, 'paused');
  assert.ok(chargerView(runtime).control.owned.startAt >= initialNow + 4 * HOUR);
  assert.equal(chargerView(runtime).flexibility.active, true);
});

test('an explicit extra-day allowance applies a sub-five-cent uncertainty-adjusted improvement after the minimum run', async t => {
  const f = fixture(preferences, {}, { charger1: true }); syntheticElectricityForecast(f);
  const runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  const official = [3.1, 3.1, 3.1, 3.1].map((price, index) => ({ start: initialNow + index * HOUR,
    end: initialNow + (index + 1) * HOUR, price }));
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices: official }); await runtime.reconcile();
  assert.equal(chargerView(runtime).control.phase, 'released');
  f.setNow(initialNow + 15 * 60_000); await runtime.tick({ prices: official }); await runtime.reconcile();
  const comparison = (await runtime.calculateFlexibilityPreview('charger1')).comparison;
  assert.equal(comparison.available, true); assert.equal(comparison.recommended, true);
  assert.ok(comparison.riskAdjustedSavingsCents > 0 && comparison.riskAdjustedSavingsCents < 5);
  await runtime.setFlexibility('charger1', flexibilityInput(runtime));
  assert.equal(chargerView(runtime).control.phase, 'paused');
  assert.ok(chargerView(runtime).control.owned.startAt >= initialNow + 4 * HOUR);
});

test('one-day unavailable reasons keep the worker blocker through fresh and retained API responses', async t => {
  const f = fixture(preferences, {}, { charger1: true }); syntheticElectricityForecast(f);
  const runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices }); await runtime.reconcile();
  const original = (await runtime.calculateFlexibilityPreview('charger1')).comparison;
  assert.equal(original.available, true);
  runtime.plannerService.compare = async () => ({ available: false, reason: 'extended-plan-infeasible',
    blockingReason: 'competing-load-unavailable', blockingChargerId: 'charger2' });
  const retained = await runtime.calculateFlexibilityPreview('charger1');
  assert.equal(retained.comparison.available, true);
  assert.equal(retained.refreshReason, 'competing-load-unavailable');
  delete runtime.chargers.charger1.flexibilityPreview;
  const fresh = await runtime.calculateFlexibilityPreview('charger1');
  assert.equal(fresh.comparison.available, false);
  assert.equal(fresh.comparison.blockingReason, 'competing-load-unavailable');
  assert.equal(fresh.comparison.blockingChargerId, 'charger2');
});

test('a peer or shared-priority edit fences an in-flight one-day comparison and any cached saving', async t => {
  const f = fixture(preferences, {}, { charger1: true }); syntheticElectricityForecast(f);
  const runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices }); await runtime.reconcile();
  let finish, started;
  const entered = new Promise(resolve => { started = resolve; });
  runtime.plannerService.compare = () => new Promise(resolve => { finish = resolve; started(); });
  const view = chargerView(runtime), pending = runtime.previewFlexibility('charger1', {
    association: view.association, sessionId: view.request.sessionId, revision: view.request.revision });
  await entered;
  await runtime.setSettings({ associations: Object.fromEntries(runtime.views().map(row => [row.id, row.association])),
    priority: 'charger2', revision: runtime.controls.revision });
  finish({ at: f.clock(), available: true, recommended: true, savingsCents: 999 });
  const result = await pending;
  assert.equal(result.comparison.available, false); assert.equal(result.comparison.reason, 'comparison-changed');
  assert.equal(chargerView(runtime).flexibility.preview, null);
});

test('one-day savings survive telemetry, readiness, age and failed refresh without renewing the snapshot clock', async t => {
  const f = fixture(preferences, {}, { charger1: true }), setAvailable = syntheticElectricityForecast(f);
  const runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices }); await runtime.reconcile(); await runtime.planningFlight;

  const original = (await runtime.calculateFlexibilityPreview('charger1')).comparison;
  assert.equal(original.available, true);
  const controlStatus = runtime.controlStatus.bind(runtime);
  let pending = false;
  runtime.controlStatus = id => {
    const control = controlStatus(id);
    if (id === 'charger1') {
      control.snapshot.supply.voltageV[0] += .1;
      control.snapshot.supply.propertyCurrentA[0] += .01;
      control.snapshot.supply.chargerCurrentA[0] += .01;
      control.takeover.token = 'synthetic-new-readback-token';
      if (pending) control.pending = { kind: 'current-readback' };
    }
    return control;
  };
  assert.deepEqual(chargerView(runtime).flexibility.preview, original);
  pending = true;
  let result = await runtime.calculateFlexibilityPreview('charger1');
  assert.deepEqual(result.comparison, original);
  assert.equal(result.refreshReason, 'control-unavailable');
  pending = false;
  f.setNow(initialNow + 6 * 60_000); await runtime.reconcile(); await runtime.planningFlight;
  assert.deepEqual(chargerView(runtime).flexibility.preview, original, 'no five-minute display expiry');
  setAvailable(false); await runtime.updatePlan();
  result = await runtime.calculateFlexibilityPreview('charger1');
  const partial = result.comparison;
  assert.equal(partial.available, true, 'published slots can still compare both plans during a forecast outage');
  assert.equal(partial.priceCoverage, 'partial');
  assert.equal(partial.at, f.clock());
  assert.equal(partial.normalCostCents, original.normalCostCents);
  assert.equal(partial.deferredCostCents, original.deferredCostCents);
  f.setNow(f.clock() + 1000);
  runtime.prices = []; await runtime.updatePlan();
  result = await runtime.calculateFlexibilityPreview('charger1');
  assert.deepEqual(result.comparison, partial, 'loss of all prices retains the explicitly dated estimate');
  assert.equal(result.refreshReason, 'price-coverage-unavailable');
  assert.equal(chargerView(runtime).flexibility.preview.at, partial.at);
  setAvailable(true);
  runtime.prices = prices.map(row => ({ ...row, price: row.price + 10 }));
  assert.deepEqual(chargerView(runtime).flexibility.preview, partial, 'market refresh does not blank the previous result');
  await runtime.updatePlan();
  const replacement = (await runtime.calculateFlexibilityPreview('charger1')).comparison;
  assert.equal(replacement.available, true);
  assert.equal(replacement.at, f.clock());
  assert.notEqual(replacement.normalCostCents, original.normalCostCents);
  assert.deepEqual(chargerView(runtime).flexibility.preview, replacement);
});

test('a temporary missing native session retains the dated comparison without granting live authority', async t => {
  const f = fixture(preferences, {}, { charger1: true }); syntheticElectricityForecast(f);
  const runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices }); await runtime.reconcile();

  const before = chargerView(runtime), original = (await runtime.calculateFlexibilityPreview('charger1')).comparison;
  assert.equal(original.available, true);
  const controller = runtime.chargers.charger1.controller, controlStatus = controller.status.bind(controller);
  controller.status = () => { const control = controlStatus(); return { ...control, snapshot: { ...control.snapshot, online: false } }; };
  const unavailable = chargerView(runtime);
  assert.equal(unavailable.request, null, 'Live session actions remain fenced during loss of native evidence');
  assert.equal(unavailable.flexibility.eligible, false);
  assert.equal(unavailable.flexibility.comparisonScope, before.flexibility.comparisonScope);
  assert.deepEqual(unavailable.flexibility.preview, original);
  assert.deepEqual((await runtime.calculateFlexibilityPreview('charger1')).comparison, original);
  controller.status = controlStatus;
  assert.deepEqual(chargerView(runtime).flexibility.preview, original);
  adapter.setObservation({ pluggedIn: false, mode: 1 }); await runtime.reconcile();
  assert.equal(chargerView(runtime).flexibility.preview, null, 'Confirmed unplug fences the previous comparison');
});

test('telemetry and bare request revisions cannot starve an in-flight estimate or authorize a stale action', async t => {
  const f = fixture(preferences, {}, { charger1: true }); syntheticElectricityForecast(f);
  const runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices }); await runtime.reconcile();

  const staleAction = flexibilityInput(runtime), compare = runtime.plannerService.compare.bind(runtime.plannerService);
  let entered, finish;
  const started = new Promise(resolve => { entered = resolve; }), held = new Promise(resolve => { finish = resolve; });
  runtime.plannerService.compare = async (...args) => {
    const result = await compare(...args); entered(); await held; return result;
  };
  const pending = runtime.calculateFlexibilityPreview('charger1'); await started;
  const controlStatus = runtime.controlStatus.bind(runtime);
  runtime.controlStatus = id => {
    const control = controlStatus(id);
    if (id === 'charger1') {
      control.snapshot.supply.voltageV[0] += .1;
      control.snapshot.supply.chargerCurrentA[0] += .01;
      control.takeover.token = 'synthetic-later-readback-token';
    }
    return control;
  };
  runtime.chargers.charger1.request.revision++;
  f.setNow(initialNow + 500); finish();
  const result = await pending;
  assert.equal(result.comparison.available, true);
  assert.equal(result.comparison.at, initialNow, 'the worker snapshot retains its original source time');
  assert.deepEqual(chargerView(runtime).flexibility.preview, result.comparison);
  await assert.rejects(runtime.setFlexibility('charger1', staleAction), /changed/);
  assert.equal(chargerView(runtime).flexibility.active, false);
});

test('an old in-flight comparison cannot borrow a replacement connection estimate or its deadlines', async t => {
  const f = fixture(preferences, {}, { charger1: true }); syntheticElectricityForecast(f);
  const runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices }); await runtime.reconcile();

  const original = structuredClone(chargerView(runtime));
  const compare = runtime.plannerService.compare.bind(runtime.plannerService);
  let finish, entered;
  const started = new Promise(resolve => { entered = resolve; });
  runtime.plannerService.compare = () => new Promise(resolve => { finish = resolve; entered(); });
  const pending = runtime.calculateFlexibilityPreview('charger1'); await started;
  runtime.plannerService.compare = compare;
  f.setNow(initialNow + 1000); adapter.setObservation({ mode: 1, pluggedIn: false }); await runtime.reconcile();
  f.setNow(initialNow + 2000); adapter.setObservation({ mode: 2, pluggedIn: true }); await runtime.reconcile();
  await editSession(runtime, 'charger1', { readyBy: '08:00' });
  const replacement = await runtime.calculateFlexibilityPreview('charger1');
  assert.equal(replacement.comparison.available, true);
  assert.notEqual(chargerView(runtime).request.sessionId, original.request.sessionId);
  assert.notEqual(replacement.comparison.normalReadyByAt, original.flexibility.normalReadyByAt);
  finish({ available: true, at: initialNow, savingsCents: 100 });
  const result = await pending;
  assert.equal(result.comparison.available, false);
  assert.equal(result.comparison.reason, 'comparison-changed');
  assert.equal(result.comparison.normalReadyByAt, original.flexibility.normalReadyByAt);
  assert.equal(result.comparison.deferredReadyByAt, original.flexibility.deferredReadyByAt);
  assert.equal(result.flexibility.normalReadyByAt, original.flexibility.normalReadyByAt);
  assert.equal(result.flexibility.preview, null);
  assert.equal(result.flexibility.eligible, false);
  assert.deepEqual(chargerView(runtime).flexibility.preview, replacement.comparison,
    'rejecting the old request preserves the new connection cache');
});

async function settleComparisons(runtime) {
  for (let i = 0; i < 10; i++) {
    await runtime.planningFlight;
    await new Promise(resolve => setImmediate(resolve));
    await runtime.flexibilityFlight;
    if (!runtime.flexibilityScheduled && !runtime.flexibilityFlight) return;
  }
  assert.fail('Automatic cost comparisons did not settle');
}

test('automatic one-day comparisons reuse meaningful inputs without hidden minute refreshes', async t => {
  const f = fixture(preferences, {}, { charger1: true }); syntheticElectricityForecast(f);
  const runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  const compare = runtime.plannerService.compare.bind(runtime.plannerService); let calls = 0;
  runtime.plannerService.compare = (...args) => { calls++; return compare(...args); };
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices }); await runtime.reconcile();
  await settleComparisons(runtime);
  assert.equal(chargerView(runtime).flexibility.preview?.available, true);
  const initialCalls = calls;
  for (const minutes of [1, 2, 6]) {
    f.setNow(initialNow + minutes * 60_000); await runtime.tick(); await runtime.reconcile(); await settleComparisons(runtime);
  }
  assert.equal(calls, initialCalls, 'Unchanged numerical inputs and age alone create no work');
  const first = await runtime.previewFlexibility('charger1', requestScope(chargerView(runtime)));
  assert.equal(first.comparison.available, true); assert.equal(calls, initialCalls);
  f.setNow(f.clock() + 60_000); await runtime.tick(); await runtime.reconcile();
  const next = await runtime.previewFlexibility('charger1', requestScope(chargerView(runtime)));
  assert.equal(next.comparison.available, true); assert.equal(calls, initialCalls);
});

test('one-day comparisons update automatically after allow and cancel and show the actual approved plan', async t => {
  const f = fixture(preferences, {}, { charger1: true }); syntheticElectricityForecast(f);
  const runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices }); await runtime.reconcile();
  await settleComparisons(runtime);
  assert.equal(chargerView(runtime).flexibility.preview.available, true);
  await runtime.setFlexibility('charger1', flexibilityInput(runtime));
  await settleComparisons(runtime);
  assert.equal(chargerView(runtime).flexibility.active, true);
  const active = chargerView(runtime).flexibility.preview;
  assert.equal(active.available, true);
  assert.deepEqual(active.deferredPeriods, chargerView(runtime).plan.periods, 'The approved comparison is the actual retained program');
  await runtime.setFlexibility('charger1', flexibilityInput(runtime, 'cancel', 'cancel-same-comparison'));
  await settleComparisons(runtime);
  assert.equal(chargerView(runtime).flexibility.preview.available, true);
  await editSession(runtime, 'charger1', { minimumSoc: 85 });
  assert.equal(chargerView(runtime).flexibility.preview, null, 'a different charging request cannot inherit the comparison');
});

test('an allowed day keeps its saving through a restart too late to compare the earlier deadline again', async t => {
  const f = fixture(preferences, {}, { charger1: true }); syntheticElectricityForecast(f);
  const published = Array.from({ length: 48 }, (_, index) => ({ start: initialNow + index * HOUR,
    end: initialNow + (index + 1) * HOUR, price: index < 8 ? 20 : 5 }));
  const adapter = fakeAdapter(f.clock);
  let runtime = f.create(); t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices: published }); await runtime.reconcile();
  await settleComparisons(runtime);
  await runtime.setFlexibility('charger1', flexibilityInput(runtime));
  await settleComparisons(runtime);
  const { preview, checkpointAt } = chargerView(runtime).flexibility;
  assert.equal(preview.available, true); assert.ok(preview.savingsCents > 0);
  const restart = async () => {
    await runtime.close(); runtime = f.create();
    await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices: published }); await runtime.reconcile();
    await settleComparisons(runtime);
  };
  f.setNow(checkpointAt - 15 * 60_000);
  for (let count = 0; count < 2; count++) {
    await restart();
    const { flexibility } = chargerView(runtime);
    assert.equal(flexibility.active, true);
    assert.deepEqual(flexibility.preview, preview, 'the dated estimate keeps its original time');
    assert.equal(flexibility.refreshReason, 'insufficient-time');
  }
  await editSession(runtime, 'charger1', { minimumSoc: 85 });
  await restart();
  assert.equal(chargerView(runtime).flexibility.preview, null, 'a changed request cannot inherit the saved estimate');
});

test('canceling a one-day allowance during its running first period replaces later pauses to meet the restored deadline', async t => {
  const f = fixture(preferences, {}, { charger1: true }); syntheticElectricityForecast(f);
  const runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  const official = [0, 30, 30, 30].map((price, index) => ({ start: initialNow + index * HOUR,
    end: initialNow + (index + 1) * HOUR, price }));
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices: official }); await runtime.reconcile();
  const baseline = chargerView(runtime).deadlineAt;
  f.setNow(initialNow + 15 * 60_000); await runtime.reconcile();
  await runtime.setFlexibility('charger1', flexibilityInput(runtime));
  let view = chargerView(runtime);
  assert.equal(view.control.execution.periods.length, 2);
  assert.ok(view.control.execution.periods[1].startAt >= baseline);
  assert.ok(view.control.execution.periods[0].endAt > f.clock());
  await runtime.setFlexibility('charger1', flexibilityInput(runtime, 'cancel', 'cancel-during-first-period'));
  view = chargerView(runtime);
  assert.equal(view.deadlineAt, baseline); assert.equal(view.flexibility.active, false);
  assert.equal(view.plan.feasible, true); assert.ok(view.plan.finishAt <= baseline);
  assert.ok(view.control.execution.periods.every(period => period.startAt < baseline),
    'no old beyond-deadline pause remains in the native execution');
});

test('one-day flexibility is durable, revision-fenced, consumes exactly once through restart and retains the promoted deadline', async t => {
  const f = fixture(preferences, {}, { charger1: true });
  f.engine.electricityForecast = { snapshot: () => ({ enabled: true, available: false, status: 'unavailable' }) };
  let runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices }); await runtime.reconcile();
  const original = chargerView(runtime).deadlineAt, input = flexibilityInput(runtime);
  assert.equal(chargerView(runtime).flexibility.eligible, true);
  await runtime.setFlexibility('charger1', input);
  let view = chargerView(runtime);
  assert.equal(view.deadlineAt, original + 24 * HOUR); assert.equal(view.flexibility.active, true);
  assert.equal(view.defaults.readyBy, '06:00'); assert.equal(view.settings.readyBy, '06:00');
  const revision = view.request.revision;
  await runtime.setFlexibility('charger1', input);
  assert.equal(chargerView(runtime).request.revision, revision);
  await assert.rejects(runtime.setFlexibility('charger1', { ...input, actionId: 'different-click' }), /changed/);
  await assert.rejects(runtime.setFlexibility('charger1', flexibilityInput(runtime, 'allow', 'stacked')), error => {
    assert.match(error.message, /already allowed.*Review the active allowance/);
    assert.doesNotMatch(error.message, /already-allowed|unavailable \(/);
    return true;
  });
  assert.equal(readChargingRuntime(f.store, 'charging:mqtt').chargers.charger1.request.deadlineAt, original + 24 * HOUR);
  await runtime.close(); f.setNow(original + HOUR); runtime = f.create(); adapter = fakeAdapter(f.clock);
  assert.equal(runtime.chargers.charger1.request.deadlineAt, original + 24 * HOUR);
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices: [] }); await runtime.reconcile();
  view = chargerView(runtime);
  assert.equal(view.flexibility.active, false); assert.equal(view.flexibility.normalReadyByAt, original + 24 * HOUR);
  assert.equal(view.deadlineAt, original + 24 * HOUR); assert.equal(view.flexibility.eligible, true);
  assert.equal(view.request.flexibility.lastTransition.action, 'consume');
  const consumedRevision = view.request.revision;
  await runtime.tick({ prices: [] }); assert.equal(chargerView(runtime).request.revision, consumedRevision);
  f.setNow(original + 25 * HOUR); await runtime.tick({ prices: [] }); await runtime.reconcile();
  assert.equal(chargerView(runtime).deadlineAt, original + 24 * HOUR);
  assert.equal(chargerView(runtime).flexibility.eligible, false);
  assert.equal(chargerView(runtime).flexibility.reason, 'ready-by-passed');
});

test('one-day permission rollback, explicit edit, charge-now precedence, replica fencing and unplug scope remain independent', async t => {
  const f = fixture(preferences, {}, { charger1: true });
  f.engine.electricityForecast = { snapshot: () => ({ enabled: true, available: false }) };
  const runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.tick({ prices }); await runtime.reconcile();
  const original = structuredClone(chargerView(runtime).request), input = flexibilityInput(runtime);
  f.store.fail = true;
  await assert.rejects(runtime.setFlexibility('charger1', input), /locked/);
  assert.deepEqual(chargerView(runtime).request, original);
  f.store.fail = false;
  runtime.canControl = () => false;
  await assert.rejects(runtime.setFlexibility('charger1', input), { code: 'STORAGE_WRITE_STALE' });
  runtime.canControl = () => true;
  await runtime.setFlexibility('charger1', input);
  await runtime.setFlexibility('charger1', flexibilityInput(runtime, 'cancel', 'test-cancel'));
  assert.equal(chargerView(runtime).deadlineAt, original.deadlineAt);
  await runtime.setFlexibility('charger1', flexibilityInput(runtime, 'allow', 'test-second'));
  await editSession(runtime, 'charger1', { readyBy: '08:00' });
  assert.equal(chargerView(runtime).request.flexibility, undefined);
  assert.equal(chargerView(runtime).deadlineAt, initialNow + 6 * HOUR);
  const fresh = chargerView(runtime);
  await runtime.chargeNow('charger1', { association: fresh.association, sessionId: fresh.request.sessionId,
    revision: fresh.request.revision });
  assert.equal(chargerView(runtime).flexibility.eligible, false);
  assert.equal(chargerView(runtime).flexibility.reason, 'charge-now');
  f.setNow(initialNow + 60_000); adapter.setObservation({ mode: 1, pluggedIn: false }); await runtime.reconcile();
  f.setNow(initialNow + 120_000); adapter.setObservation({ mode: 2, pluggedIn: true }); await runtime.reconcile();
  assert.equal(chargerView(runtime).request.flexibility, undefined);
  await assert.rejects(runtime.setFlexibility('charger1', input), /changed/);
});

test('Charger 2 voltage cannot fill the shared startup estimate or Charger 1 readings', async t => {
  const f = fixture(), runtime = f.create(); t.after(() => runtime.close());
  const voltage = value => ({value,available:true,measuredAt:f.clock(),source:'shelly-evse'});
  runtime.chargers.charger2.adapter = { normalize: () => ({providerConnected:true,
    voltageV:voltage(241),phaseVoltageV:voltage([241,237,229])}) };
  await runtime.tick({prices});
  assert.deepEqual(runtime.coordination.assumptions.voltage.voltageV,[null,null,null]);
  assert.equal(chargerView(runtime).values.voltageV.available,false);
  assert.equal(chargerView(runtime,'charger2').values.voltageV.value,241,'own live reading remains local');
});

test('published voltage survives restart and live voltage changes do not rewrite the waiting plan or session log', async t => {
  const f = fixture(preferences, {}, { charger1: true });
  const database = new Store(':memory:');
  let at = initialNow - HOUR;
  const recorder = new Recorder(database, { clock: () => at });
  const estimator = new VoltageEstimator(database, { recorder, input: 'mqtt', clock: () => at });
  for (; at <= initialNow; at += 60_000) [228, 230, 232].forEach((value, phase) => estimator.ingest({
    source: 'easee', device: 'synthetic-meter', signal: `property_voltage_l${phase + 1}`, value, unit: 'V',
    sourceTime: at, receivedAt: at, quality: [], raw: { voltageMapping: 'phase-neutral' },
  }));
  f.values.set('voltage:estimate:mqtt', database.getState('voltage:estimate:mqtt'));
  database.close();
  let runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile(); await runtime.planningFlight;
  runtime.tick({ prices }); await runtime.reconcile(); await runtime.planningFlight;
  const original = structuredClone(chargerView(runtime).plan.periods);
  const planCount = () => runtime.sessionDiagnostics.status().chargers.find(row => row.id === 'charger1').current.counts.plans;
  const plansBefore = planCount();
  assert.ok(plansBefore > 0);
  for (const voltage of [225, 234, 228, 239]) {
    adapter.setVoltage([voltage, voltage + 1, voltage + 2]);
    await runtime.reconcile(); await runtime.planningFlight; runtime.tick({ prices });
    assert.deepEqual(chargerView(runtime).plan.periods, original);
    assert.equal(chargerView(runtime).values.voltageV.value, voltage + 1, 'Live status remains an actual reading');
    assert.deepEqual(runtime.coordination.assumptions.voltage.voltageV, [228, 230, 232]);
  }
  assert.equal(planCount(), plansBefore);
  runtime.close(); runtime = f.create(); adapter = fakeAdapter(f.clock); adapter.setVoltage([240, 240, 240]);
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile(); await runtime.planningFlight;
  runtime.tick({ prices }); await runtime.reconcile(); await runtime.planningFlight;
  assert.deepEqual(chargerView(runtime).plan.periods, original);
  assert.deepEqual(runtime.coordination.assumptions.voltage.voltageV, [228, 230, 232]);
});

const priceOutlook = values => values.map((price, index) => ({ start: initialNow + index * HOUR,
  end: initialNow + (index + 1) * HOUR, price }));
async function activePriceFixture(t, values = [5, 50, 10, 50], elapsedMinutes = 30) {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile(); await runtime.planningFlight;
  runtime.tick({ prices: priceOutlook(values) }); await runtime.reconcile(); await runtime.planningFlight;
  const original = structuredClone(chargerView(runtime).control.execution);
  f.setNow(initialNow + elapsedMinutes * 60_000);
  adapter.setObservation({ mode: 3 });
  runtime.readEnergy = () => ({ gridKwh: 5, coveredMs: f.clock() - initialNow,
    continuousSince: initialNow, lastMeasuredAt: f.clock() });
  await runtime.reconcile(); await runtime.planningFlight;
  return { ...f, runtime, adapter, original };
}

test('new overnight prices pause an active period and replan only the remaining recorded energy', async t => {
  const { runtime, adapter, original, clock } = await activePriceFixture(t, [5, 50, 10]);
  assert.equal(original.periods.length, 2);
  const before = chargerView(runtime);
  runtime.tick({ prices: priceOutlook([5, 50, 10, 1]) }); await runtime.reconcile();
  const after = chargerView(runtime);
  assert.equal(after.control.phase, 'pause-unconfirmed');
  assert.equal(after.control.owned.startAt, initialNow + 3 * HOUR);
  assert.equal(after.plan.deadlineAt, original.deadlineAt);
  assert.equal(after.plan.requiredGridKwh, before.requiredGridKwh);
  assert.equal(after.plan.creditedGridKwh, 5);
  assert.deepEqual(after.control.execution.periods[0], { startAt: initialNow, endAt: clock() });
  assert.notEqual(after.control.execution.planId, original.planId);
  adapter.setObservation({ mode: 2 }); await runtime.reconcile();
  assert.equal(chargerView(runtime).control.phase, 'paused');
  assert.equal(adapter.calls.filter(call => call.kind === 'install').length, 1);
});

test('new cheaper prices can pause the final automatic period before its target and deadline', async t => {
  const { runtime, adapter, original } = await activePriceFixture(t, [5, 5, 50, 50]);
  assert.equal(original.periods.length, 1);
  assert.equal(chargerView(runtime).control.released, true);
  runtime.tick({ prices: priceOutlook([5, 5, 50, 1]) }); await runtime.reconcile();
  const after = chargerView(runtime);
  assert.equal(after.control.released, false);
  assert.equal(after.control.phase, 'pause-unconfirmed');
  assert.equal(after.control.owned.startAt, initialNow + 3 * HOUR);
  assert.equal(adapter.calls.filter(call => call.kind === 'install').length, 1);
});

test('a joint service correction can release an installed delay before its first open period', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter);
  runtime.tick({ prices: priceOutlook([50, 50, 5, 5]) });
  await runtime.reconcile(); await runtime.planningFlight;
  const before = chargerView(runtime);
  assert.ok(before.control.owned.startAt >= initialNow + 2 * HOUR);
  assert.equal(before.control.execution.planId, before.plan.id);

  f.setNow(initialNow + HOUR);
  adapter.setLimits({ circuitA: [6, 6, 6], chargerA: 6, equalizerAvailableA: [6, 6, 6] });
  await runtime.reconcile(); await runtime.planningFlight;
  const after = chargerView(runtime);
  assert.equal(after.control.phase, 'provisional');
  assert.equal(after.control.owned, null);
  assert.equal(after.control.execution, null);
  assert.equal(after.plan.reason, 'insufficient-time');
  assert.equal(after.plan.feasible, false);
  f.setNow(f.clock() + 60_000);
  adapter.setObservation({ mode: 3, powerKw: 4.14 });
  await runtime.reconcile(); await runtime.planningFlight;
  assert.equal(chargerView(runtime).control.phase, 'provisional');
  assert.deepEqual(adapter.calls.filter(call => call.kind !== 'read').map(call => call.kind), ['install', 'clear']);
});

test('the speculative replan hurdle follows forecast energy in either alternative, not unused outlook prices', async t => {
  for (const exposure of ['neither', 'adopted', 'candidate']) await t.test(exposure, async t => {
    const f = await activePriceFixture(t, [5, 5, 50, 50]);
    const { runtime, adapter, original } = f;
    syntheticElectricityForecast(f);
    const snapshot = f.engine.electricityForecast.snapshot;
    f.engine.electricityForecast.snapshot = () => ({ ...snapshot(), intervals: snapshot().intervals.map(row => ({
      ...row, spotCtPerKwh: exposure === 'adopted' ? 3.5 : 2.5,
    })) });
    const next = exposure === 'adopted' ? priceOutlook([5, 5, 50, 5]).slice(2)
      : exposure === 'candidate' ? priceOutlook([5, 5, 50]) : priceOutlook([5, 5, 50, 4.5]);
    let candidate;
    const request = runtime.plannerService.request;
    runtime.plannerService.request = async options => {
      const result = await request(options);
      if (!options.fixedPeriods.charger1) candidate = structuredClone(result.plans.charger1);
      return result;
    };
    const remaining = chargerView(runtime).requiredGridKwh;
    assert.ok(remaining * .5 > 0 && remaining * .5 < 5, 'the improvement is positive but below the speculative hurdle');
    await runtime.tick({ prices: next }); await runtime.reconcile();
    const after = chargerView(runtime);
    assert.equal(candidate.usesForecast, exposure === 'candidate');
    assert.ok(runtime.getPlanningPrices().some(row => row.predicted && row.start >= original.deadlineAt),
      'every case also contains unused predictions beyond the deadline');
    assert.equal(after.control.execution.planId, original.planId);
    assert.equal(after.control.released, true, 'Every ongoing economic replacement needs more than five cents');
    assert.equal(after.plan.usesForecast, exposure === 'adopted');
    assert.equal(adapter.calls.filter(call => call.kind === 'install').length, 0);
  });
});

test('unchanged economics, dearer slots and missing coverage do not interrupt active charging', async t => {
  for (const change of ['metadata', 'elapsed', 'dearer', 'missing', 'infeasible']) await t.test(change, async t => {
    const { runtime, adapter, original } = await activePriceFixture(t, [5, 5, 50, 50]);
    let next = priceOutlook([5, 5, 50, 50]);
    if (change === 'metadata') next = next.flatMap(row => [
      { ...row, end: row.start + HOUR / 2, fetchedAt: 123 },
      { ...row, start: row.start + HOUR / 2, fetchedAt: 456 }]).reverse();
    if (change === 'elapsed') next[0] = { ...next[0], start: initialNow + HOUR / 2 };
    if (change === 'dearer') next[3].price = 100;
    if (change === 'tiny-saving') next[3].price = 4.9999;
    if (change === 'missing') next = [];
    if (change === 'infeasible') next = [{ start: initialNow + 3 * HOUR, end: initialNow + 3 * HOUR + 60_000, price: 1 }];
    runtime.tick({ prices: next }); await runtime.reconcile();
    assert.equal(chargerView(runtime).control.execution.planId, original.planId);
    assert.equal(chargerView(runtime).control.released, true);
    assert.equal(adapter.calls.filter(call => call.kind !== 'read').length, 0);
  });
});

test('price-driven pauses wait for a minimum running period without losing the new outlook', async t => {
  const { runtime, adapter, setNow } = await activePriceFixture(t, [5, 5, 50, 50], 5);
  runtime.tick({ prices: priceOutlook([5, 5, 50, 1]) }); await runtime.reconcile();
  assert.equal(chargerView(runtime).control.phase, 'active');
  assert.equal(chargerView(runtime).control.execution.periods[0].startAt, initialNow);
  assert.equal(chargerView(runtime).control.execution.periods[0].endAt, initialNow + 15 * 60_000);
  assert.equal(adapter.calls.filter(call => call.kind === 'install').length, 0);
  assert.equal(runtime.boundaryAt, initialNow + 15 * 60_000);
  setNow(initialNow + 15 * 60_000); runtime.tick(); await runtime.reconcile();
  assert.equal(chargerView(runtime).control.phase, 'pause-unconfirmed');
  assert.equal(adapter.calls.filter(call => call.kind === 'install').length, 1);
});

test('failed price pauses are discarded when prices, completion or retry time invalidate them', async t => {
  for (const reason of ['prices', 'target', 'short-gap', 'deadline']) await t.test(reason, async t => {
    const { runtime, adapter, original, setNow } = await activePriceFixture(t, [5, 5, 50, 50]);
    const install = adapter.installDelayed;
    adapter.installDelayed = async () => { throw new Error('offline'); };
    runtime.tick({ prices: priceOutlook([5, 5, 50, 1]) }); await runtime.reconcile();
    assert.equal(chargerView(runtime).control.phase, 'unconfirmed');
    assert.equal(chargerView(runtime).control.execution.planId, original.planId);
    adapter.installDelayed = install;
    if (reason === 'prices') runtime.tick({ prices: priceOutlook([5, 5, 50, 100]) });
    if (reason === 'target') runtime.readEnergy = () => ({ gridKwh: 20 });
    if (reason === 'short-gap') setNow(initialNow + 3 * HOUR - 5 * 60_000);
    if (reason === 'deadline') setNow(initialNow + 4 * HOUR);
    await runtime.reconcile();
    assert.equal(chargerView(runtime).control.released, true);
    assert.equal(chargerView(runtime).control.execution.planId, original.planId);
    assert.equal(adapter.calls.filter(call => call.kind === 'install').length, 0);
  });
});

test('ready-by editing preserves one explicit connection deadline through price changes', async t => {
  const { runtime } = await activePriceFixture(t);
  await editSession(runtime, 'charger1', {readyBy:'07:00'});
  const request=structuredClone(chargerView(runtime).request);
  assert.equal(request.deadlineAt,initialNow+5*HOUR);
  runtime.tick({prices:priceOutlook([5,50,10,1])});await runtime.reconcile();
  assert.equal(chargerView(runtime).request.deadlineAt,request.deadlineAt);
});

for (const changes of [{ readyBy: '10:00' }, { minimumSoc: 95 }, { manualSoc: 0 }, { capacityKwh: 40 },
  { readyBy: '10:00', minimumSoc: 95, manualSoc: 0, capacityKwh: 40 }])
test(`active session edits reach the accepted joint program: ${JSON.stringify(changes)}`, async t => {
  const f = await activePriceFixture(t, [5, 50, 10, 50, 1, 1, 1, 1]);
  syntheticElectricityForecast(f);
  await editSession(f.runtime, 'charger1', changes);
  await f.runtime.planningFlight;
  await f.runtime.reconcile();
  const view = chargerView(f.runtime), coordination = f.runtime.status().coordination;
  assert.equal(view.control.execution.deadlineAt, view.deadlineAt, 'the controller must accept the current request deadline');
  const remaining = rows => rows.filter(row => row.endAt === null || row.endAt > f.clock())
    .map(row => ({ ...row, startAt: Math.max(f.clock(), row.startAt) }));
  assert.deepEqual(remaining(coordination.adopted.plans.charger1.periods), remaining(coordination.proposed.plans.charger1.periods),
    'a request revision must not leave a different accepted program behind');
  assert.equal(coordination.adopted.plans.charger1.requiredGridKwh, view.requiredGridKwh);
  assert.equal(view.forecast.requiredGridKwh, view.requiredGridKwh);
  assert.equal(view.request.flexibility, undefined, 'ordinary edits do not create an extra-day grant');
  const request = structuredClone(view.request);
  await f.runtime.close();
  const restarted = f.create(); t.after(() => restarted.close());
  await restarted.setAdapter('charger1', f.adapter);
  await restarted.tick({ prices: priceOutlook([5, 50, 10, 50, 1, 1, 1, 1]) });
  await restarted.reconcile(); await restarted.planningFlight;
  assert.deepEqual(chargerView(restarted).request, request);
  assert.equal(chargerView(restarted).control.execution.deadlineAt, view.deadlineAt);
});

test('a ready-by edit updates controller authority even when the same periods remain cheapest', async t => {
  const f = await activePriceFixture(t, Array(8).fill(5));
  const before = structuredClone(chargerView(f.runtime).control.execution);
  const writes = f.adapter.calls.filter(call => call.kind !== 'read').length;
  await editSession(f.runtime, 'charger1', { readyBy: '10:00' });
  const view = chargerView(f.runtime);
  assert.equal(view.control.execution.deadlineAt, view.deadlineAt);
  assert.notEqual(view.control.execution.planId, before.planId);
  assert.deepEqual(view.control.execution.periods, before.periods, 'a deadline update does not invent a pause');
  assert.equal(f.adapter.calls.filter(call => call.kind !== 'read').length, writes);
});

test('an unconfirmed edited request is adopted after restart without repeating the edit', async t => {
  const f = await activePriceFixture(t, [5, 50, 10, 50, 1, 1, 1, 1]);
  const install = f.adapter.installDelayed;
  f.adapter.installDelayed = async () => { throw Error('synthetic unavailable charger'); };
  await editSession(f.runtime, 'charger1', { readyBy: '10:00', minimumSoc: 90 });
  const request = structuredClone(chargerView(f.runtime).request);
  assert.notEqual(chargerView(f.runtime).control.execution.deadlineAt, request.deadlineAt);
  await f.runtime.close();
  f.adapter.installDelayed = install;
  const restarted = f.create(); t.after(() => restarted.close());
  await restarted.setAdapter('charger1', f.adapter);
  await restarted.tick({ prices: priceOutlook([5, 50, 10, 50, 1, 1, 1, 1]) });
  await restarted.reconcile(); await restarted.planningFlight;
  const view = chargerView(restarted);
  assert.deepEqual(view.request, request);
  assert.equal(view.control.execution.deadlineAt, request.deadlineAt);
  assert.equal(view.control.execution.planId, view.plan.id);
});

test('target completion, original deadline and manual priority prevent price-driven pauses', async t => {
  for (const reason of ['target', 'deadline', 'manual']) await t.test(reason, async t => {
    const { runtime, adapter, setNow } = await activePriceFixture(t, [5, 5, 50, 50]);
    if (reason === 'target') runtime.readEnergy = () => ({ gridKwh: 20 });
    if (reason === 'deadline') setNow(initialNow + 4 * HOUR);
    if (reason === 'manual') {
      adapter.setSchedule({ enabled: 'daily', daily: { timezone: 'UTC', periods: [{ startTime: '00:00', stopTime: '03:00', maximumAmps: 16 }] } });
      await runtime.reconcile();
    }
    runtime.tick({ prices: priceOutlook([5, 5, 50, 1, 1, 1]) }); await runtime.reconcile();
    assert.equal(adapter.calls.filter(call => call.kind !== 'read').length, 0);
    if (reason === 'manual') assert.equal(chargerView(runtime).control.phase, 'yielded');
    else assert.equal(chargerView(runtime).control.released, true);
  });
});

test('a changed outlook after restart can revise saved active execution and unchanged prices do not rewrite it', async t => {
  const { runtime, adapter, create, original } = await activePriceFixture(t, [5, 5, 50, 50]);
  await runtime.close();
  const restarted = create(); t.after(() => restarted.close());
  restarted.readEnergy = () => ({ gridKwh: 5 });
  await restarted.setAdapter('charger1', adapter);
  restarted.tick({ prices: priceOutlook([5, 5, 50, 1]) }); await restarted.reconcile();
  const revised = chargerView(restarted);
  assert.notEqual(revised.control.execution.planId, original.planId);
  adapter.setObservation({ mode: 2 });
  restarted.tick({ prices: priceOutlook([5, 5, 50, 1]).reverse() }); await restarted.reconcile();
  assert.equal(adapter.calls.filter(call => call.kind === 'install').length, 1);
  assert.equal(chargerView(restarted).control.owned.startAt, initialNow + 3 * HOUR);
});

test('BMW live plug and charging evidence received before the first Easee poll identifies after the matching stop', async t => {
  const f = fixture(), runtime = f.create(); t.after(() => runtime.close());
  const topic = runtime.configuration.vehicles.bmw.mqttTopic;
  const measuredAt = initialNow - 5_000;
  f.setNow(initialNow - 3_000);
  runtime.receiveSoc(topic, packet(60, measuredAt, 'bmw-start', {
    atHome: true, pluggedIn: true, charging: true,
    fields: Object.fromEntries(['atHome', 'pluggedIn', 'charging'].map(key =>
      [key, { measuredAt, readingId: `${key}-start` }])),
  }));
  f.setNow(initialNow);
  const adapter = fakeAdapter(f.clock);
  adapter.setObservation({ mode: 3, modeAt: measuredAt });
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  assert.equal(chargerView(runtime).control.session.connectedAt, initialNow);
  assert.deepEqual(runtime.chargers.charger1.vehicleEvidence.chargingTimes, [measuredAt]);
  assert.equal(chargerView(runtime).vehicle.state, 'identifying', 'A start remains pending until stop confirmation');
  assert.equal(chargerView(runtime).vehicle.id, null);
  f.setNow(initialNow + 60_000);
  const stoppedAt = initialNow + 55_000;
  adapter.setObservation({ mode: 2, modeAt: stoppedAt }); await runtime.reconcile();
  runtime.receiveSoc(topic, JSON.stringify({ provider: 'bmw-cardata', charging: false,
    fields: { charging: { measuredAt: stoppedAt, readingId: 'bmw-stop' } } }));
  assert.equal(chargerView(runtime).vehicle.id, 'bmw');
  assert.equal(chargerView(runtime).values.soc.value, 60);
  assert.deepEqual(runtime.chargers.charger1.vehicleEvidence.stoppedTimes, [stoppedAt]);
  assert.equal(adapter.calls.some(call => call.kind !== 'read'), false);
});

test('cached disconnected polls arriving after BMW plugs in preserve its source-time connection evidence across restart', async t => {
  const f = fixture(), original = f.create(); t.after(() => original.close());
  const adapter = fakeAdapter(f.clock), topic = original.configuration.vehicles.bmw.mqttTopic;
  const disconnectedAt = initialNow - 60_000;
  adapter.setObservation({ pluggedIn: false, mode: 1, modeAt: disconnectedAt, disconnectedAt });
  f.setNow(initialNow - 5_000);
  await original.setAdapter('charger1', adapter); await original.reconcile();
  f.setNow(initialNow + 1_000);
  original.receiveSoc(topic, packet(60, initialNow, 'bmw-before-cloud', {
    atHome: true, pluggedIn: true, charging: true,
    fields: Object.fromEntries(['atHome', 'pluggedIn', 'charging'].map(key =>
      [key, { measuredAt: initialNow, readingId: `${key}-before-cloud` }])),
  }));
  f.setNow(initialNow + 4_000); await original.reconcile();
  assert.equal(chargerView(original).control.session.lastDisconnectedAt, disconnectedAt);
  await original.close();
  f.setNow(initialNow + 30_000);
  const runtime = f.create(); t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  assert.equal(chargerView(runtime).control.session.lastDisconnectedAt, disconnectedAt);
  f.setNow(initialNow + 64_000);
  adapter.setObservation({ pluggedIn: true, mode: 3, modeAt: initialNow + 3_000, disconnectedAt: null });
  await runtime.reconcile();
  assert.equal(chargerView(runtime).control.session.connectedAt, f.clock());
  assert.deepEqual(runtime.chargers.charger1.vehicleEvidence.chargingTimes, [initialNow + 3_000]);
  f.setNow(initialNow + 120_000);
  const stoppedAt = initialNow + 115_000;
  adapter.setObservation({ mode: 2, modeAt: stoppedAt }); await runtime.reconcile();
  runtime.receiveSoc(topic, JSON.stringify({ provider: 'bmw-cardata', charging: false,
    fields: { charging: { measuredAt: stoppedAt, readingId: 'bmw-after-cloud-stop' } } }));
  assert.equal(chargerView(runtime).vehicle.id, 'bmw');
  assert.equal(chargerView(runtime).control.session.lastDisconnectedAt, disconnectedAt);
  assert.equal(adapter.calls.some(call => call.kind !== 'read'), false);
});

test('disconnect boundaries fall back conservatively for unknown or future clocks and never rewind', async t => {
  const f = fixture(), runtime = f.create(); t.after(() => runtime.close());
  const adapter = fakeAdapter(f.clock);
  adapter.setObservation({ pluggedIn: false, mode: 1, disconnectedAt: initialNow + 60_000 });
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  assert.equal(chargerView(runtime).control.session.lastDisconnectedAt, initialNow, 'A future source clock falls back to receipt');
  f.setNow(initialNow + 10_000);
  adapter.setObservation({ disconnectedAt: initialNow - 60_000 }); await runtime.reconcile();
  assert.equal(chargerView(runtime).control.session.lastDisconnectedAt, initialNow, 'An older cached event cannot undo the fallback');
  f.setNow(initialNow + 20_000);
  adapter.setObservation({ disconnectedAt: null }); await runtime.reconcile();
  assert.equal(chargerView(runtime).control.session.lastDisconnectedAt, f.clock(), 'A missing source clock also falls back to receipt');
});

test('BMW polling tolerance cannot borrow an earlier connection across disconnect, unknown telemetry and restart', async t => {
  for (const timestamped of [false, true]) await t.test(timestamped ? 'source clock' : 'receipt fallback', async t => {
    const f = fixture(), original = f.create(); t.after(() => original.close());
    const adapter = fakeAdapter(f.clock), topic = original.configuration.vehicles.bmw.mqttTopic;
    const disconnectedAt = initialNow + (timestamped ? 20_000 : 30_000);
    adapter.setObservation({ mode: 3, modeAt: initialNow });
    await original.setAdapter('charger1', adapter); await original.reconcile();
    original.receiveSoc(topic, packet(60, initialNow, 'previous-connection', {
      atHome: true, pluggedIn: true, charging: true,
      fields: Object.fromEntries(['atHome', 'pluggedIn', 'charging'].map(key =>
        [key, { measuredAt: initialNow, readingId: `${key}-previous` }])),
    }));
    f.setNow(initialNow + 30_000);
    adapter.setObservation({ pluggedIn: false, mode: 1, modeAt: disconnectedAt, disconnectedAt: timestamped ? disconnectedAt : null }); await original.reconcile();
    assert.equal(chargerView(original).control.session.lastDisconnectedAt, disconnectedAt);
    await original.close();
    f.setNow(initialNow + 40_000);
    adapter.setObservation({ pluggedIn: null, mode: null, controlKnown: false });
    const runtime = f.create(); t.after(() => runtime.close());
    await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
    assert.equal(chargerView(runtime).control.session.lastDisconnectedAt, disconnectedAt);
    f.setNow(initialNow + 60_000);
    adapter.setObservation({ pluggedIn: true, mode: 3, modeAt: initialNow, controlKnown: true }); await runtime.reconcile();
    assert.deepEqual(runtime.chargers.charger1.vehicleEvidence.chargingTimes, [], 'Cached mode from the previous connection is excluded');
    adapter.setObservation({ modeAt: initialNow + 55_000 }); await runtime.reconcile();
    assert.deepEqual(runtime.chargers.charger1.vehicleEvidence.chargingTimes, [initialNow + 55_000]);
    f.setNow(initialNow + 90_000);
    adapter.setObservation({ mode: 2, modeAt: initialNow + 85_000 }); await runtime.reconcile();
    runtime.receiveSoc(topic, JSON.stringify({ provider: 'bmw-cardata', charging: false,
      fields: { charging: { measuredAt: initialNow + 85_000, readingId: 'later-stop' } } }));
    const current = chargerView(runtime);
    assert.equal(current.vehicle.state, 'identifying');
    assert.equal(current.vehicle.id, null, 'Unconsumed BMW events before the disconnect cannot match the new car');
    assert.equal(current.identification.connectedAt, current.control.session.connectedAt);
    assert.equal(current.identification.candidate, null, 'The previous connection supplies no active-test candidate');
    assert.equal(runtime.vehicleFeeds.bmw.consumedPlugId, null);
    assert.equal(chargerView(runtime).control.session.lastDisconnectedAt, disconnectedAt);
  });
});

test('configuration defaults and automatic readings survive restart without a saved settings source', async t => {
  const f = fixture({ defaults: { capacityKwh: 62, readyBy: '08:00', manualSoc: 46 } }), runtime = f.create();
  t.after(() => runtime.close());
  runtime.receiveSoc(runtime.configuration.vehicles.bmw.mqttTopic, packet(30, initialNow - HOUR));
  const restarted = f.create(); t.after(() => restarted.close());
  assert.equal(restarted.settings.chargers.charger1.capacityKwh, 62);
  assert.equal(restarted.settings.chargers.charger2.capacityKwh, 62);
  assert.equal(chargerView(restarted).values.soc.value, 46);
  assert.equal(restarted.vehicleFeeds.bmw.reading.measuredAt, initialNow - HOUR);
  assert.equal(readChargingRuntime(f.store, 'charging:mqtt').settings, undefined);
  f.config.charging.defaults.manualSoc = 51;
  const reconfigured = f.create(); t.after(() => reconfigured.close());
  assert.equal(chargerView(reconfigured).values.soc.value, 51);
  assert.equal(reconfigured.status().timezone, 'Europe/Helsinki');
});

test('MQTT replay does not rewrite state and unknown-clock observations recover to known measurement times', async () => {
  const f = fixture(), runtime = f.create();
  runtime.receiveSoc(runtime.configuration.vehicles.bmw.mqttTopic, packet(30, null));
  const before = f.writes.length;
  runtime.receiveSoc(runtime.configuration.vehicles.bmw.mqttTopic, packet(30, null));
  assert.equal(f.writes.length, before);
  f.setNow(initialNow + HOUR);
  runtime.receiveSoc(runtime.configuration.vehicles.bmw.mqttTopic, packet(45, initialNow, 'reading-2'));
  assert.equal(runtime.vehicleFeeds.bmw.reading.soc, 45);
  assert.equal(runtime.vehicleFeeds.bmw.reading.measuredAt, initialNow);
  runtime.receiveSoc(runtime.configuration.vehicles.bmw.mqttTopic, packet(90, initialNow - 1, 'reading-old'));
  assert.equal(runtime.vehicleFeeds.bmw.reading.soc, 45);
  await runtime.close();
  assert.equal(runtime.receiveSoc(runtime.configuration.vehicles.bmw.mqttTopic, packet(80, initialNow + HOUR, 'reading-after-close')), false);
});

test('vehicle MQTT distinguishes transport reception, retained context and invalid readings without refreshing battery clocks', async t => {
  const f = fixture(), runtime = f.create(); t.after(() => runtime.close());
  const topic = runtime.configuration.vehicles.bmw.mqttTopic;
  runtime.setMqttStatus({ connected: true, subscribed: false, reason: 'awaiting-subscription' }, 'bmw');
  assert.equal(runtime.status().vehicleFeeds.find(feed => feed.id === 'bmw').reception.brokerConnected, true);
  assert.equal(runtime.status().vehicleFeeds.find(feed => feed.id === 'bmw').reception.subscriptionStatus, 'pending');
  runtime.setMqttStatus({ connected: true, subscribed: true, reason: null }, 'bmw');
  const reading = packet(51, initialNow - HOUR, 'bmw-reading', { provider: 'bmw-cardata', chargeLimitSoc: 80 });
  runtime.receiveSoc(topic, reading, { retain: true });
  let mqtt = runtime.status().vehicleFeeds.find(feed => feed.id === 'bmw').reception;
  assert.equal(mqtt.provider, 'bmw-cardata'); assert.equal(mqtt.subscriptionStatus, 'subscribed');
  assert.equal(mqtt.lastRetainedAt, initialNow); assert.equal(mqtt.lastLiveAt, null);
  const automatic = structuredClone(runtime.vehicleFeeds.bmw.reading), writes = f.writes.length;
  f.setNow(initialNow + 60_000);
  runtime.receiveSoc(topic, reading, { dup: true });
  mqtt = runtime.status().vehicleFeeds.find(feed => feed.id === 'bmw').reception;
  assert.equal(mqtt.lastMessageAt, f.clock()); assert.equal(mqtt.lastLiveAt, f.clock()); assert.equal(mqtt.lastValidAt, f.clock());
  assert.deepEqual(runtime.vehicleFeeds.bmw.reading, automatic);
  assert.equal(f.writes.length, writes, 'A repeated report confirms reception without rewriting the measurement');
  f.setNow(initialNow + 120_000);
  runtime.receiveSoc(topic, '{malformed');
  mqtt = runtime.status().vehicleFeeds.find(feed => feed.id === 'bmw').reception;
  assert.equal(mqtt.subscribed, true); assert.equal(mqtt.reason, 'awaiting-report'); assert.equal(mqtt.invalidReason, 'malformed-json');
  assert.equal(mqtt.available, false, 'Retained and DUP packets do not establish a live bridge heartbeat');
  assert.equal(mqtt.lastLiveAt, f.clock()); assert.equal(mqtt.lastValidAt, initialNow + 60_000);
  runtime.receiveSoc(topic, reading);
  assert.equal(runtime.status().vehicleFeeds.find(feed => feed.id === 'bmw').reception.invalidReason, null, 'A valid duplicate recovers payload health');
  runtime.setMqttStatus({ connected: false, subscribed: false, reason: 'mqtt-disconnected' });
  assert.equal(runtime.status().vehicleFeeds.find(feed => feed.id === 'bmw').reception.subscriptionStatus, 'disconnected');
  const restarted = f.create(); t.after(() => restarted.close());
  mqtt = restarted.status().vehicleFeeds.find(feed => feed.id === 'bmw').reception;
  assert.equal(mqtt.provider, 'bmw-cardata', 'Provider identity survives restart with its saved reading');
  assert.equal(mqtt.brokerConnected, true, 'Fixture explicitly reconnects the new runtime'); assert.equal(mqtt.lastLiveAt, null); assert.equal(mqtt.lastRetainedAt, null);
  assert.equal(mqtt.lastMessageAt, null, 'Saved measurements do not imply reception in this process');
});

test('BMW duplicate publications preserve measurement clocks and invalid providers cannot replace them', async t => {
  const f = fixture(), runtime = f.create(); t.after(() => runtime.close());
  const topic = runtime.configuration.vehicles.bmw.mqttTopic;
  const reading = packet(51, initialNow - HOUR, 'original-reading', { chargeLimitSoc: 80, usableCapacityKwh: 72 });
  runtime.receiveSoc(topic, reading);
  const original = structuredClone(runtime.vehicleFeeds.bmw.reading);
  f.setNow(initialNow + HOUR);
  runtime.receiveSoc(topic, JSON.stringify({ ...JSON.parse(reading), provider: 'bmw-cardata' }));
  assert.deepEqual(runtime.vehicleFeeds.bmw.reading, { ...original, provider: 'bmw-cardata' });
  assert.equal(runtime.status().vehicleFeeds.find(feed => feed.id === 'bmw').reception.provider, 'bmw-cardata');
  const restarted = f.create(); t.after(() => restarted.close());
  assert.equal(restarted.status().vehicleFeeds.find(feed => feed.id === 'bmw').reception.provider, 'bmw-cardata');
  runtime.receiveSoc(topic, packet(55, f.clock(), 'next-reading', { provider: 'invented-provider' }));
  assert.equal(runtime.status().vehicleFeeds.find(feed => feed.id === 'bmw').reception.invalidReason, 'invalid-provider');
  assert.equal(runtime.status().vehicleFeeds.find(feed => feed.id === 'bmw').reception.provider, 'bmw-cardata');
  assert.deepEqual(runtime.vehicleFeeds.bmw.reading, { ...original, provider: 'bmw-cardata' });
});

test('unassigned automatic SoC never overrides configured generic defaults', async t => {
  const f = fixture({ defaults: { manualSoc: 47 } }), runtime = f.create(); t.after(() => runtime.close());
  runtime.receiveSoc(runtime.configuration.vehicles.bmw.mqttTopic, packet(65, initialNow));
  assert.equal(chargerView(runtime).values.soc.value, 47);
  assert.equal(chargerView(runtime).values.soc.source, 'manual-fallback');
  await assert.rejects(editSession(runtime, 'charger1', { manualSoc: 55 }), /connection changed/);
  await assert.rejects(runtime.setChargerSettings('charger1', { manualSoc: 55 }), /configuration/);
  f.setNow(initialNow + 24 * HOUR); runtime.tick();
  assert.equal(chargerView(runtime).values.soc.value, 47);
});

test('configuration topic changes invalidate persisted vehicle readings without assigning them to a charger', async () => {
  const f = fixture({ defaults: { manualSoc: 49 } }), runtime = f.create();
  const oldTopic = runtime.configuration.vehicles.bmw.mqttTopic;
  runtime.receiveSoc(oldTopic, packet(31, initialNow));
  await runtime.close();
  f.config.charging = { ...f.config.charging, vehicles: { bmw: { mqttTopic: 'stmq/test/replacement-vehicle' } } };
  const restarted = f.create();
  assert.equal(restarted.vehicleFeeds.bmw.reading, null);
  assert.equal(chargerView(restarted).values.soc.value, 49);
  assert.equal(chargerView(restarted).values.soc.source, 'manual-fallback');
  assert.equal(restarted.receiveSoc(oldTopic, packet(95, initialNow)), false);
  assert.equal(restarted.receiveSoc(restarted.configuration.vehicles.bmw.mqttTopic, packet(54, initialNow)), true);
  assert.equal(chargerView(restarted).values.soc.value, 49);
  assert.equal(chargerView(restarted).configuration.efficiency, .925);
  assert.deepEqual(restarted.mqttRoutes().map(route => route.topic), ['stmq/test/replacement-vehicle']);
  await restarted.close();
});

test('failed persistence rolls session overrides and automatic readings back', async () => {
  const f = fixture(), runtime = f.create();
  await runtime.setAdapter('charger1', fakeAdapter(f.clock)); await runtime.reconcile();
  await editSession(runtime, 'charger1', { manualSoc: 43 });
  const topic = runtime.configuration.vehicles.bmw.mqttTopic;
  runtime.receiveSoc(topic, packet(31, initialNow));
  const original = structuredClone(runtime.vehicleFeeds.bmw.reading);
  f.store.fail = true;
  await assert.rejects(editSession(runtime, 'charger1', { manualSoc: 60 }), /locked/);
  assert.equal(chargerView(runtime).settings.manualSoc, 43);
  assert.equal(runtime.settings.chargers.charger1.manualSoc, 20);
  await assert.rejects(editSession(runtime, 'charger1', { capacityKwh: 63 }), /locked/);
  assert.equal(runtime.settings.chargers.charger1.capacityKwh, 74);
  f.setNow(initialNow + 1);
  assert.throws(() => runtime.receiveSoc(topic, packet(45, initialNow + 1, 'reading-new')), /locked/);
  assert.deepEqual(runtime.vehicleFeeds.bmw.reading, original);
  assert.equal(chargerView(runtime).values.soc.value, 43);
  f.store.fail = false;
  await runtime.close();
});

test('adapter startup reads ownership before an outlook and does not release a waiting session from an empty startup price array', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  runtime.setAdapter('charger1', adapter);
  await runtime.reconcile();
  assert.equal(runtime.chargers.charger1.plan, null);
  assert.equal(chargerView(runtime).control.released, false);
  assert.ok(adapter.calls.every(call => call.kind === 'read'));
  runtime.tick({ prices });
  await runtime.reconcile();
  assert.equal(runtime.chargers.charger1.plan.state, 'waiting');
  assert.equal(chargerView(runtime).control.phase, 'waiting');
  assert.equal(adapter.calls.filter(call => call.kind === 'install').length, 1);
  assert.equal(runtime.chargers.charger1.plan.startAt, initialNow + HOUR);
});

test('dashboard OFF relinquishes the owned schedule even when forecast work fails and persists after reload', async t => {
  const f = fixture(structuredClone(preferences), {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); runtime.tick({ prices }); await runtime.reconcile();
  assert.equal(chargerView(runtime).control.phase, 'waiting');
  runtime.updatePlan = () => { throw new Error('forecast history temporarily unavailable'); };
  const displayed = chargerView(runtime);
  await runtime.setControl('charger1', { association: displayed.association, revision: displayed.controls.revision, enabled: false });
  await runtime.close();
  const restarted = f.create(); t.after(() => restarted.close());
  restarted.updatePlan = () => { throw new Error('forecast history temporarily unavailable'); };
  await restarted.setAdapter('charger1', adapter); await restarted.reconcile();
  assert.equal(chargerView(restarted).control.phase, 'off');
  assert.equal(chargerView(restarted).control.handoverConfirmed, true);
  assert.equal(adapter.calls.filter(call => call.kind === 'clear').length, 1);
});

test('forecast failure cannot block confirmed release times or independent charger readback', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  runtime.tick({ prices }); await runtime.reconcile();
  const confirmed = chargerView(runtime).control.owned;
  assert.ok(confirmed?.startAt > initialNow);
  const beforeReads = adapter.calls.filter(call => call.kind === 'read').length;
  runtime.updatePlan = async () => { throw new Error('forecast unavailable'); };
  runtime.allocationContext = () => { throw new Error('second-charger forecast unavailable'); };
  f.setNow(confirmed.startAt);
  runtime.tick({ force: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(adapter.calls.filter(call => call.kind === 'read').length > beforeReads, 'Periodic reconciliation continues after a planning failure');
  assert.equal(chargerView(runtime).control.phase, 'released');
  assert.equal(chargerView(runtime).control.errorCode, null, 'A forecast error is not an EVSE read failure');
  assert.equal(runtime.status().error, 'charging-planning-unavailable');
  adapter.setObservation({ pluggedIn: false, mode: 1 });
  runtime.tick({ force: true }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(chargerView(runtime).control.phase, 'disconnected');
  assert.equal(chargerView(runtime).control.owned, null);
});

test('a released connected session retains its open permission while accepting an edited deadline', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  runtime.setAdapter('charger1', adapter);
  await runtime.reconcile();
  runtime.tick({ prices });
  await runtime.reconcile();
  const installed = structuredClone(runtime.chargers.charger1.plan);
  f.setNow(installed.startAt);
  await runtime.reconcile();
  assert.equal(chargerView(runtime).control.released, true);
  assert.equal(chargerView(runtime).values.scheduledStartAt.value, installed.startAt,
    'The owned delayed occurrence cannot roll forward to tomorrow after its release');
  runtime.receiveSoc(runtime.configuration.vehicles.bmw.mqttTopic, packet(90, installed.startAt, 'reading-now'));
  await editSession(runtime, 'charger1', { readyBy: '08:00' });
  const current = chargerView(runtime);
  assert.deepEqual(current.control.execution.periods, installed.periods, 'A deadline edit does not invent a physical pause');
  assert.equal(current.plan.deadlineAt, current.deadlineAt);
  assert.equal(current.control.execution.deadlineAt, current.deadlineAt);
  assert.notEqual(current.control.execution.planId, installed.id);
  assert.equal(chargerView(runtime).values.soc.value, 20, 'An unidentified feed cannot change this session');
  assert.equal(adapter.calls.filter(call => call.kind === 'install').length, 1);
  assert.equal(current.control.released, true);
  assert.equal(current.control.snapshot.schedule.enabled, 'none', 'The expired owned delay is cleared without adding a pause');
});

test('configured control reports off or unavailable before an adapter is attached', async t => {
  const off = fixture().create(), enabled = fixture(preferences, {}, { charger1: true }).create();
  t.after(async () => { await off.close(); await enabled.close(); });
  assert.equal(chargerView(off).control.phase, 'off');
  assert.equal(chargerView(enabled).control.phase, 'unavailable');
});

test('plan identity survives pending replans and runtime restart, and changes after an explicit new deadline', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  runtime.tick({ prices }); await runtime.reconcile();
  const id = runtime.chargers.charger1.plan.id;
  assert.match(id, /^[0-9a-f-]{36}$/); assert.equal(chargerView(runtime).control.owned.planId, id);
  runtime.receiveSoc(runtime.configuration.vehicles.bmw.mqttTopic, packet(20, initialNow, 'new-soc'));
  await runtime.reconcile(); assert.equal(runtime.chargers.charger1.plan.id, id);
  const restarted = f.create();
  assert.equal(restarted.chargers.charger1.plan.id, id); await restarted.close();
  await editSession(runtime, 'charger1', { readyBy: '07:00' });
  assert.notEqual(runtime.chargers.charger1.plan.id, id);
});

test('manual window handback replans from newer SoC before issuing a release based on the old start', async t => {
  const settings = { ...preferences, defaults: { capacityKwh: 30, manualSoc: 0 } };
  const f = fixture(settings, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  const outlook = [20, 3, 20, 1].map((price, index) => ({ start: initialNow + index * HOUR, end: initialNow + (index + 1) * HOUR, price }));
  runtime.tick({ prices: outlook }); await runtime.reconcile();
  const originalStart = runtime.chargers.charger1.plan.startAt;
  assert.ok(originalStart < initialNow + 2 * HOUR);
  adapter.setSchedule({ enabled: 'daily', daily: { timezone: 'UTC', periods: [{ startTime: '00:15', stopTime: '02:00', maximumAmps: 16 }] } });
  f.setNow(initialNow + HOUR / 2); await runtime.reconcile();
  adapter.setObservation({ mode: 3 }); await runtime.reconcile();
  assert.equal(chargerView(runtime).control.phase, 'yielded');
  runtime.chargers.charger1.vehicleMatch = { id: 'bmw', vehicleAssociation: runtime.vehicleFeeds.bmw.association, scope: runtime.chargers.charger1.request.scope, association: runtime.chargers.charger1.association, connectedAt: chargerView(runtime).control.session.connectedAt, matchedAt: f.clock(), revision: ++runtime.revision };
  runtime.receiveSoc(runtime.configuration.vehicles.bmw.mqttTopic, packet(85, f.clock(), 'manual-window-result'));
  assert.equal(runtime.chargers.charger1.plan.startAt, originalStart, 'The active manual session keeps its original plan context');
  f.setNow(initialNow + 2 * HOUR); adapter.setObservation({ mode: 2 });
  runtime.tick(); await runtime.reconcile();
  assert.equal(runtime.chargers.charger1.plan.startAt, initialNow + 2 * HOUR, 'Achieved target has no further price delay');
  assert.equal(chargerView(runtime).control.phase, 'released');
  assert.equal(adapter.calls.filter(call => call.kind === 'clear').length, 1);
});

test('adapter replacement waits for an in-flight confirmed write before loading ownership', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  let release, started;
  const begun = new Promise(resolve => { started = resolve; });
  const install = adapter.installDelayed;
  adapter.installDelayed = async input => {
    const result = await install(input); started();
    await new Promise(resolve => { release = resolve; });
    return result;
  };
  runtime.tick({ prices }); const writing = runtime.reconcile(); await begun;
  const old = runtime.chargers.charger1.controller;
  const replacement = runtime.setAdapter('charger1', adapter);
  await Promise.resolve(); assert.equal(runtime.chargers.charger1.controller, old);
  release(); await writing; await replacement; await runtime.reconcile();
  assert.notEqual(runtime.chargers.charger1.controller, old);
  assert.equal(chargerView(runtime).control.phase, 'waiting');
  assert.equal(adapter.calls.filter(call => call.kind === 'install').length, 1);
});

test('runtime close drains an outstanding adapter replacement without creating a new controller', async () => {
  const f = fixture(), runtime = f.create(), adapter = fakeAdapter(f.clock);
  let release, started;
  const begun = new Promise(resolve => { started = resolve; });
  const read = adapter.read;
  adapter.read = async () => { started(); await new Promise(resolve => { release = resolve; }); return read(); };
  await runtime.setAdapter('charger1', adapter); await begun;
  const old = runtime.chargers.charger1.controller;
  const replace = runtime.setAdapter('charger1', fakeAdapter(f.clock));
  const closing = runtime.close();
  release(); await replace; await closing;
  assert.equal(runtime.chargers.charger1.controller, old);
  const count = f.writes.length;
  await Promise.resolve(); assert.equal(f.writes.length, count);
});

test('a disconnected charger has no schedule and a later plug-in uses the new readiness deadline', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  adapter.setObservation({ pluggedIn: false, mode: 1 });
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile(); await runtime.planningFlight;
  runtime.tick({ prices }); await runtime.reconcile(); await runtime.planningFlight;
  const parked = structuredClone(runtime.chargers.charger1.plan);
  assert.equal(chargerView(runtime).control.phase, 'disconnected');
  assert.equal(adapter.calls.filter(call => call.kind === 'install').length, 0);
  f.setNow(initialNow + 48 * HOUR);
  const nextPrices = prices.map(row => ({ ...row, start: row.start + 48 * HOUR, end: row.end + 48 * HOUR }));
  runtime.tick({ prices: nextPrices });
  adapter.setObservation({ pluggedIn: true, mode: 2 });
  await runtime.reconcile(); await runtime.planningFlight;
  assert.notEqual(runtime.chargers.charger1.plan.id, parked.id);
  assert.equal(runtime.chargers.charger1.plan.deadlineAt, parked.deadlineAt + 48 * HOUR);
  assert.equal(chargerView(runtime).control.phase, 'waiting');
  assert.equal(chargerView(runtime).control.owned.startAt, initialNow + 49 * HOUR);
});

test('OFF with current association ownership reports unconfirmed handover', async () => {
  const f = fixture(), runtime = f.create();
  runtime.chargers.charger1.ownershipAdmitted=true;
  f.values.set(runtime.ownershipKey('charger1'), { version: 5, owned: { planId: 'prior-plan' } });
  assert.equal(chargerView(runtime).control.handoverConfirmed, false);
  await runtime.close();
});

test('session API rejects permanent settings, connections and efficiency', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  for (const patch of [{ enabled: false }, { mqtt: { topic: 'stmq/test/new' } }, { efficiency: .8 }, { priority: 'charger2' }]) {
    await assert.rejects(editSession(runtime, 'charger1', patch), /Invalid session field/);
    await assert.rejects(runtime.setChargerSettings('charger1', patch), /configuration/);
  }
  assert.equal(typeof runtime.setSettings, 'function');
  assert.equal(runtime.settings.chargers.charger1.enabled, true);
});

test('unconfigured connections and invalid charger identifiers cannot accept session edits', async t => {
  const f = fixture({}, {}, { charger2: true }), runtime = f.create(); t.after(() => runtime.close());
  assert.equal(chargerView(runtime,'charger2').control.phase,'unavailable');
  await assert.rejects(editSession(runtime, 'charger2', { manualSoc: 56 }), /connection changed/);
  await assert.rejects(runtime.setChargerSettings('missing', { scope: 'session', changes: {} }), /Unknown charger/);
  assert.equal(runtime.settings.chargers.charger1.enabled, false);
  assert.equal(runtime.settings.chargers.charger2.enabled, true);
  assert.throws(() => fixture({ chargers: { charger2: { mqttTopic: 'invalid/topic' } } }).create(), /Invalid Shelly EVSE configuration/);
});

test('first adapter attachment uses freshly read fixed limits when prices are already available', async t => {
  const f = fixture({ ...preferences, defaults: { capacityKwh: 20, manualSoc: 40 } }, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  adapter.setLimits({ chargerA: 14, cableA: 20, equalizerAvailableA: [6, 8, 7] });
  runtime.tick({ prices });
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  assert.equal(chargerView(runtime).control.phase, 'waiting');
  const install = adapter.calls.find(call => call.kind === 'install');
  assert.ok(install, 'Fresh startup observations make an eligible native schedule concrete');
  assert.equal(install.maximumAmps, 14, 'Native ceiling is read from charger/cable, not a missing earlier snapshot or instantaneous Equalizer allowance');
});

test('offline Easee state cannot revive its last raw connection through a legacy alias', async t => {
  const f = fixture(), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  assert.equal(chargerView(runtime).values.connected.value, true);
  adapter.setObservation({ online: false, controlKnown: false });
  await runtime.reconcile();
  assert.equal(chargerView(runtime).values.connected.available, false);
  assert.equal(chargerView(runtime).values.connected.value, null);
});

test('current OCPP and Shelly controllers retain independent plans and current-format ownership', async t => {
  const f = await jointFixture(t);
  const currentCommands = [];
  f.runtime.chargers.charger1.adapter.setCurrent = async currentA => currentCommands.push(currentA);
  await f.automatic('charger1', true); await f.automatic('charger2', true);
  await f.connect('charger1'); await f.connect('charger2');
  await f.edit('charger1', { capacityKwh: 20 });
  await f.edit('charger2', { capacityKwh: 10, readyBy: '05:00' });
  f.advance(3 * 60_000); await f.plan();
  const first = f.view('charger1'), second = f.view('charger2');
  assert.equal(first.plan.state, 'waiting'); assert.equal(second.plan.state, 'waiting');
  assert.notEqual(first.plan.id, second.plan.id);
  assert(second.plan.deadlineAt < first.plan.deadlineAt);
  const own1 = f.store.getState(f.runtime.ownershipKey('charger1'));
  const own2 = f.store.getState(f.runtime.ownershipKey('charger2'));
  assert.equal(own1.execution.planId, first.plan.id);
  assert.equal(own2.execution.planId, second.plan.id);
  assert.equal(own1.owned.transactionId, first.control.snapshot.transactionId);
  assert.equal(own2.association, second.association);
  assert.equal(own2.ownedPause, true);
  assert.deepEqual(currentCommands, [], 'Joint coordination leaves native Equalizer current control intact');
  assert.equal(second.values.phases.value, 3);
  assert.equal(second.values.connected.value, true, 'Unknown vehicle evidence keeps the confirmed peer in the joint forecast');
  assert.equal(f.runtime.settings.chargers.charger1.enabled, true);
  assert.equal(f.runtime.settings.chargers.charger2.enabled, true);
  await assert.rejects(f.edit('charger2', { enabled: false }), /Invalid session field/);
});

test('a second plug with unavailable current preserves BMW price scheduling and uses an unapplied maximum-current plan', async t => {
  const f = fixture({ defaults: { capacityKwh: 10, manualSoc: 20, minimumSoc: 80, readyBy: '06:00' },
    vehicles: { bmw: { defaults: { capacityKwh: 10 } } },
    chargers: { charger2: { enabled: true, deviceId: 'synthetic-unknown-current', topicPrefix: 'test/unknown-current',
      maximumCurrentA: 16, limiterEnabled: false } } }, {}, { charger1: true, charger2: true });
  const runtime = f.create(), firstAdapter = fakeAdapter(f.clock), commands = [];
  t.after(() => runtime.close());
  let connectedAt = null, currentA = null;
  const field = value => ({ value, available: value !== null, source: 'shelly-evse', measuredAt: f.clock(), receivedAt: f.clock() });
  const secondAdapter = {
    association: runtime.chargers.charger2.association,
    config: shellyProfile(runtime.configuration.chargers.charger2),
    capabilities: { scheduling: true, currentControl: false, externalLoadBalancing: false },
    snapshot: () => ({ association: secondAdapter.association, generation: 1, transport: 'shelly-evse',
      online: true, readAt: f.clock(), pluggedIn: connectedAt !== null, controlReady: false, identificationReady: false,
      error: 'evse-control-unavailable', nativeScheduleActive: false,
      session: { connected: connectedAt !== null, connectedAt, sessionId: connectedAt === null ? null : 'synthetic-second-session' },
      fields: { start_charging: field(true), work_state: field(connectedAt === null ? 'charger_free' : 'charger_wait'),
        ...(currentA === null ? {} : { current_limit: field(currentA) }) } }),
    normalize: () => ({ providerConnected: true, source: 'shelly-evse', connected: field(connectedAt !== null),
      currentA: field(currentA), maximumCurrentA: field(null), charging: field(false), powerKw: field(0),
      voltageV: field(230), capabilities: secondAdapter.capabilities }),
    refresh: async () => {},
    rpc: async (...args) => { commands.push(args); throw new Error('An unavailable charger must not receive commands'); },
    createController: options => createShellyController({ ...options, adapter: secondAdapter }),
  };
  await runtime.setAdapter('charger1', firstAdapter);
  await runtime.setAdapter('charger2', secondAdapter);
  await runtime.reconcile();
  // This regression starts after identification; its independent matcher is
  // covered elsewhere. Preserve the real connection and vehicle-feed scope.
  const firstItem = runtime.chargers.charger1;
  firstItem.vehicleMatch = { id: 'bmw', vehicleAssociation: runtime.vehicleFeeds.bmw.association,
    scope: firstItem.request.scope, association: firstItem.association,
    connectedAt: chargerView(runtime).control.session.connectedAt, matchedAt: f.clock(), revision: ++runtime.revision };
  runtime.tick({ prices }); await runtime.reconcile();
  const before = chargerView(runtime);
  assert.equal(before.vehicle.id, 'bmw');
  assert.equal(before.plan.feasible, true);
  assert.equal(before.control.phase, 'waiting');
  assert(before.plan.startAt >= initialNow + HOUR);
  const initialReleases = firstAdapter.calls.filter(call => call.kind === 'clear').length;

  f.setNow(initialNow + 60_000); connectedAt = f.clock();
  runtime.tick({ prices, force: true }); await runtime.reconcile();
  const first = chargerView(runtime), second = chargerView(runtime, 'charger2');
  assert.equal(first.vehicle.id, 'bmw');
  assert.equal(first.plan.feasible, true); assert.equal(first.plan.provisional, false);
  assert.equal(first.plan.state, 'waiting'); assert.equal(first.control.phase, 'waiting');
  assert(first.plan.startAt >= initialNow + HOUR);
  assert.equal(firstAdapter.calls.filter(call => call.kind === 'clear').length, initialReleases);
  assert.equal(second.values.currentA.available, false);
  assert.equal(second.values.maximumCurrentA.available, false, 'The configured maximum is not a reported measurement');
  assert.equal(second.plan.feasible, true); assert.equal(second.plan.provisional, false);
  assert.equal(second.plan.state, 'waiting');
  assert.deepEqual(second.plan.assumptions, [{ code: 'maximum-available-current', maximumCurrentA: 16, source: 'configured-maximum' }]);
  assert.equal(second.control.phase, 'unavailable'); assert.equal(second.control.execution, null);
  assert.deepEqual(commands, [], 'The production controller does not apply a forecast without readiness');

  f.setNow(initialNow + 2 * 60_000); currentA = 6;
  runtime.tick({ prices, force: true }); await runtime.reconcile();
  const observed = chargerView(runtime, 'charger2');
  assert.equal(observed.values.currentA.value, 6);
  assert.deepEqual(observed.plan.assumptions, []);
  assert(observed.plan.allocations.some(row => row.currentA === 6));
  assert(observed.plan.allocations.every(row => row.currentA <= 6));
  assert.equal(chargerView(runtime).plan.feasible, true);
  assert.equal(chargerView(runtime).control.phase, 'waiting');
  assert.deepEqual(commands, []);
});

test('retained active Charger 2 periods refresh assumptions when current becomes known and unavailable again', async t => {
  const f = fixture({ defaults: { capacityKwh: 10, manualSoc: 20, minimumSoc: 80, readyBy: '06:00' },
    chargers: { charger2: { enabled: true, deviceId: 'synthetic-retained-current', topicPrefix: 'test/retained-current',
      maximumCurrentA: 16, limiterEnabled: false } } }, {}, { charger2: true });
  const runtime = f.create(), firstAdapter = fakeAdapter(f.clock), secondAdapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  let currentA = null;
  firstAdapter.setObservation({ pluggedIn: false, mode: 1 });
  secondAdapter.capabilities = { scheduling: true, currentControl: false, externalLoadBalancing: false };
  secondAdapter.normalize = snapshot => ({ connected: snapshot.pluggedIn, currentA, maximumCurrentA: null,
    voltageV: 230, charging: false, powerKw: 0, providerConnected: true, capabilities: secondAdapter.capabilities });
  secondAdapter.createController = ({ adapter, getPlan }) => {
    const state = { phase: 'off', released: false, execution: null, snapshot: null, session: { connected: true, connectedAt: initialNow } };
    return { status: () => structuredClone(state), close: async () => {}, async update({ enabled }) {
      state.snapshot = await adapter.read();
      const plan = await getPlan();
      if (!enabled || !plan?.periods?.length) return;
      state.execution = { planId: plan.id, periods: structuredClone(plan.periods), finalStartAt: plan.finalStartAt, deadlineAt: plan.deadlineAt };
      state.released = plan.periods.some(row => row.startAt <= f.clock() && (row.endAt === null || row.endAt > f.clock()));
      state.phase = state.released ? 'released' : 'waiting';
    } };
  };
  await runtime.setAdapter('charger1', firstAdapter);
  await runtime.setAdapter('charger2', secondAdapter);
  await runtime.reconcile(); runtime.tick({ prices }); await runtime.reconcile();
  const initial = chargerView(runtime, 'charger2');
  assert.equal(initial.plan.state, 'waiting');
  assert.equal(initial.plan.assumptions[0].maximumCurrentA, 16);
  f.setNow(initial.plan.startAt + 60_000);
  runtime.tick({ prices }); await runtime.reconcile();
  const active = chargerView(runtime, 'charger2');
  assert.equal(active.control.phase, 'released');
  const periods = structuredClone(active.plan.periods), planId = active.plan.id;
  for (const [reading, expectedAssumptions] of [[6, []], [null, [{ code: 'maximum-available-current', maximumCurrentA: 16, source: 'configured-maximum' }]]]) {
    currentA = reading; f.setNow(f.clock() + 60_000);
    runtime.tick({ prices, force: true }); await runtime.reconcile();
    const view = chargerView(runtime, 'charger2');
    assert.equal(view.control.phase, 'released');
    assert.equal(view.plan.id, planId, 'A current observation does not replace retained charging permission');
    assert.deepEqual(view.plan.periods, periods);
    assert.deepEqual(view.plan.assumptions, expectedAssumptions);
    assert.deepEqual(view.forecast.assumptions, expectedAssumptions);
  }
});

test('an uncertain second connection with no reported schedule creates no competing reservation', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  runtime.teslaCapture = { snapshot: () => ({ connected: true, assignment: 'auto', pluggedIn: null, atHome: true }) };
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  f.setNow(initialNow + 3 * 60_000);
  runtime.tick({ prices }); await runtime.reconcile();
  const first = chargerView(runtime), second = chargerView(runtime, 'charger2');
  assert.equal(second.values.connected.available, false);
  assert.equal(second.values.currentA.available, false);
  assert.equal(second.forecast.state, 'none');
  assert.equal(first.plan.state, 'waiting'); assert.equal(first.control.phase, 'waiting');
  assert.equal(first.plan.startAt, initialNow + HOUR);
});

test('disabling a configured MQTT source retains configured defaults without old vehicle data', async t => {
  const f = fixture({ defaults: { manualSoc: 53 } }), runtime = f.create(); t.after(() => runtime.close());
  const oldTopic = runtime.configuration.vehicles.bmw.mqttTopic;
  runtime.receiveSoc(oldTopic, packet(76, initialNow, 'automatic-value', { usableCapacityKwh: 66, chargeLimitSoc: 90 }));
  assert.equal(chargerView(runtime).values.soc.value, 53);
  f.config.charging = { ...f.config.charging, vehicles: { bmw: { mqttTopic: null } } };
  const restarted = f.create(); t.after(() => restarted.close());
  const view = chargerView(restarted);
  assert.equal(view.values.soc.value, 53); assert.equal(view.values.soc.source, 'manual-fallback');
  assert.equal(view.values.capacityKwh.value, 74); assert.equal(view.values.minimumSoc.value, 80);
  assert.equal(restarted.vehicleFeeds.bmw.reading, null);
  assert.deepEqual(restarted.mqttRoutes(), []); assert.equal(restarted.receiveSoc(oldTopic, packet(91, initialNow)), false);
});

test('inactive Easee schedule caches cannot move the owned delayed occurrence to tomorrow', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile(); runtime.tick({ prices }); await runtime.reconcile();
  const owned = structuredClone(chargerView(runtime).control.owned);
  f.setNow(owned.startAt);
  adapter.setSchedule({ ...owned.schedule, daily: { timezone: 'UTC',
    periods: [{ startTime: '03:00', stopTime: '04:00', maximumAmps: 16 }] } });
  await runtime.reconcile();
  const view = chargerView(runtime);
  assert.equal(view.control.phase, 'released'); assert.equal(view.control.manual, null);
  assert.equal(view.values.scheduledStartAt.value, owned.startAt);
  assert.equal(adapter.calls.filter(call => call.kind === 'install').length, 1);
});

test('new installations use common 20% defaults and reject retired saved preferences', async t => {
  const f = fixture(), runtime = f.create(); t.after(() => runtime.close());
  assert.deepEqual(runtime.status().chargers.map(charger => charger.values.soc.value), [20, 20]);
  f.values.set('charging:mqtt', { version: 5, settings: {} });
  assert.throws(() => f.create(), /Unsupported or incomplete charging state/);
});

test('measured energy lowers the remaining requirement once and survives restart without crediting the outage', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  adapter.setObservation({ powerKw: 6, powerMeasuredAt: initialNow, mode: 3 });
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  const raw = chargerView(runtime).requiredGridKwh;
  runtime.readEnergy = () => ({ gridKwh: .1, coveredMs: 60_000, continuousSince: initialNow, lastMeasuredAt: initialNow + 60_000 });
  f.setNow(initialNow + 60_000); adapter.setObservation({ powerMeasuredAt: f.clock() });
  await runtime.reconcile();
  const progress = chargerView(runtime).progress;
  assert.ok(Math.abs(progress.creditedGridKwh - .1) < 1e-9);
  assert.ok(Math.abs(chargerView(runtime).requiredGridKwh - (raw - .1)) < 1e-9);
  assert.equal(chargerView(runtime).values.soc.value, 20);
  await runtime.updatePlan(); await runtime.updatePlan();
  assert.deepEqual(chargerView(runtime).progress, progress, 'Repeated status and planning reads cannot double-credit a sample');
  await runtime.close();
  f.setNow(initialNow + 3 * HOUR); adapter.setObservation({ powerMeasuredAt: f.clock() });
  const restarted = f.create(); t.after(() => restarted.close());
  await restarted.setAdapter('charger1', adapter); await restarted.reconcile();
  assert.equal(chargerView(restarted).progress.creditedGridKwh, progress.creditedGridKwh);
  adapter.setObservation({ pluggedIn: false, mode: 1, powerKw: 0 }); await restarted.reconcile();
  assert.equal(chargerView(restarted).progress.creditedGridKwh, 0);
});

test('native periods pause at their boundary, preserve the active period through a ready-by edit and leave the final release open', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  const outlook = [1, 50, 2, 50, 50].map((price, index) => ({ start: initialNow + index * HOUR,
    end: initialNow + (index + 1) * HOUR, price }));
  runtime.tick({ prices: outlook }); await runtime.reconcile();
  const original = structuredClone(chargerView(runtime).control.execution);
  assert.equal(original.periods.length, 2);
  assert.equal(chargerView(runtime).control.phase, 'active');
  assert.equal(chargerView(runtime).control.released, false);
  assert.equal(runtime.boundaryAt, original.periods[0].endAt);
  f.setNow(initialNow + HOUR / 2);
  adapter.setObservation({ mode: 3 }); await runtime.reconcile();
  runtime.receiveSoc(runtime.configuration.vehicles.bmw.mqttTopic, packet(45, f.clock(), 'first-period-progress'));
  await editSession(runtime, 'charger1', { readyBy: '07:00' });
  assert.deepEqual(chargerView(runtime).control.execution.periods, original.periods);
  assert.equal(chargerView(runtime).plan.deadlineAt, initialNow + 5 * HOUR);
  assert.equal(chargerView(runtime).control.execution.deadlineAt, initialNow + 5 * HOUR);
  f.setNow(original.periods[0].endAt); adapter.setObservation({ mode: 2 });
  await runtime.reconcile();
  const paused = chargerView(runtime);
  assert.equal(paused.control.phase, 'paused');
  assert.equal(paused.control.released, false);
  assert.equal(paused.plan.deadlineAt, initialNow + 5 * HOUR);
  assert.notEqual(paused.control.execution.planId, original.planId);
  assert.equal(paused.control.owned.startAt, initialNow + 2 * HOUR);
  assert.equal(runtime.boundaryAt, paused.control.owned.startAt);
  f.setNow(initialNow + 2 * HOUR); adapter.setObservation({ mode: 3 });
  await runtime.reconcile();
  assert.equal(chargerView(runtime).control.phase, 'released');
  const writes = adapter.calls.filter(call => call.kind !== 'read').length;
  f.setNow(initialNow + 7 * HOUR); adapter.setObservation({ mode: 2 });
  await runtime.reconcile();
  assert.equal(chargerView(runtime).control.released, true);
  assert.equal(adapter.calls.filter(call => call.kind !== 'read').length, writes);
});

test('manual handback crossing ready-by preserves the original overdue connection deadline', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile(); await runtime.planningFlight;
  runtime.tick({ prices: [...prices, ...prices.map(row => ({ ...row, start: row.start + 24 * HOUR, end: row.end + 24 * HOUR }))] });
  await runtime.reconcile(); await runtime.planningFlight;
  adapter.setSchedule({ enabled: 'daily', daily: { timezone: 'UTC', periods: [{ startTime: '01:00', stopTime: '04:00', maximumAmps: 16 }] } });
  f.setNow(initialNow + HOUR / 2); await runtime.reconcile(); await runtime.planningFlight;
  const manual = chargerView(runtime).control.manual;
  assert.equal(manual.resumeAt, initialNow + 4 * HOUR);
  assert.equal(manual.windowEndAt, manual.cycleEndsAt, 'An exact window/deadline tie also ends the cycle');
  f.setNow(manual.resumeAt - 10);
  const read = adapter.read;
  adapter.read = async () => { f.setNow(f.clock() + 25); return read(); };
  await runtime.reconcile(); await runtime.planningFlight;
  assert.equal(chargerView(runtime).control.manual, null);
  assert.equal(chargerView(runtime).plan.deadlineAt, initialNow + 4 * HOUR);
  const newDeadline = chargerView(runtime).plan.deadlineAt;
  await runtime.updatePlan();
  assert.equal(chargerView(runtime).plan.deadlineAt, newDeadline, 'The consumed handback marker cannot roll the deadline twice');
});

test('a connection first seen after restart replaces the saved disconnected deadline', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  adapter.setObservation({ pluggedIn: false, mode: 1 });
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  runtime.tick({ prices }); await runtime.close();
  f.setNow(initialNow + 48 * HOUR); adapter.setObservation({ pluggedIn: true, mode: 2 });
  const restarted = f.create(); t.after(() => restarted.close());
  restarted.tick({ prices: prices.map(row => ({ ...row, start: row.start + 48 * HOUR, end: row.end + 48 * HOUR })) });
  await restarted.setAdapter('charger1', adapter); await restarted.reconcile();
  assert.equal(chargerView(restarted).plan.deadlineAt, initialNow + 52 * HOUR);
  assert.equal(chargerView(restarted).control.phase, 'waiting');
});

test('a fully observed zero-power period replans remaining energy once at the gap', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  adapter.setObservation({ powerKw: 0, powerMeasuredAt: initialNow });
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile(); await runtime.planningFlight;
  runtime.tick({ prices: [1, 50, 2, 50].map((price, index) => ({ start: initialNow + index * HOUR,
    end: initialNow + (index + 1) * HOUR, price })) });
  await runtime.reconcile(); await runtime.planningFlight;
  runtime.readEnergy = () => ({ gridKwh: 0, coveredMs: f.clock() - initialNow, continuousSince: initialNow, lastMeasuredAt: f.clock() });
  const original = structuredClone(chargerView(runtime).plan);
  assert.equal(original.periods[0].endAt, initialNow + HOUR);
  for (let minute = 1; minute <= 60; minute++) {
    f.setNow(initialNow + minute * 60_000); adapter.setObservation({ powerMeasuredAt: f.clock() });
    await runtime.reconcile(); await runtime.planningFlight;
  }
  const revised = chargerView(runtime).plan;
  assert.equal(chargerView(runtime).progress.creditedGridKwh, 0);
  assert.equal(chargerView(runtime).progress.basis.continuousSince, initialNow);
  assert.equal(revised.id, original.id, 'Equivalent remaining permission keeps the accepted identity');
  assert.ok(revised.feasible, 'The retained future period still supplies the complete request');
  assert.equal(revised.requiredGridKwh, original.requiredGridKwh, 'The observed lack of delivery leaves the full requirement to schedule');
  await runtime.reconcile(); await runtime.planningFlight;
  assert.equal(chargerView(runtime).plan.id, revised.id, 'Repeated gap polls do not keep replacing the same plan');
});

test('vehicle timer changes during a pause revise the remaining confirmed periods without waiting for new prices or energy', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  const timer = { value: null, available: false };
  adapter.normalize = snapshot => ({ ...easeeChargerTelemetry(snapshot, { now: f.clock() }), vehicleNotBefore: { ...timer } });
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile(); await runtime.planningFlight;
  runtime.tick({ prices: priceOutlook([1, 50, 2, 50]) }); await runtime.reconcile(); await runtime.planningFlight;
  const original = structuredClone(chargerView(runtime).control.execution);
  assert.equal(original.periods.length, 2);
  const runningPlan = structuredClone(chargerView(runtime).plan);
  Object.assign(timer, { value: initialNow + 2.5 * HOUR, available: true });
  await runtime.updatePlan();
  const { allocations: oldAllocation, intervals: oldResources, ...runningInstruction } = runningPlan;
  const { allocations: liveAllocation, intervals: liveResources, ...currentInstruction } = chargerView(runtime).plan;
  assert.deepEqual(currentInstruction, runningInstruction, 'A changed vehicle timer does not rewrite an already active instruction');
  assert(liveAllocation.every(row => row.start >= timer.value || row.powerKw === 0), 'The resource forecast respects the newly observed vehicle timer');
  Object.assign(timer, { value: null, available: false });
  f.setNow(initialNow + HOUR); adapter.setObservation({ mode: 2 });
  runtime.readEnergy = () => ({ gridKwh: 11.04, coveredMs: HOUR,
    continuousSince: initialNow, lastMeasuredAt: initialNow + HOUR });
  await runtime.reconcile(); await runtime.planningFlight; await runtime.reconcile(); await runtime.planningFlight;
  const paused = structuredClone(chargerView(runtime).plan);
  assert.equal(paused.startAt, initialNow + 2 * HOUR);
  assert.equal(chargerView(runtime).control.phase, 'paused');
  Object.assign(timer, { value: initialNow + 2.5 * HOUR, available: true });
  await runtime.updatePlan();
  const revised = chargerView(runtime).plan;
  assert.notEqual(revised.id, paused.id);
  assert.ok(revised.startAt >= timer.value, 'The new car timer must constrain the remaining start even though price and energy inputs did not change');
  await runtime.reconcile(); await runtime.planningFlight;
  assert.equal(chargerView(runtime).control.owned.startAt, revised.startAt);
  const confirmed = chargerView(runtime).control.execution;
  assert.deepEqual(confirmed.periods[0], original.periods[0], 'The completed period remains in execution history');
  Object.assign(timer, { available: false });
  await runtime.updatePlan();
  assert.equal(chargerView(runtime).plan.startAt, initialNow + 2 * HOUR, 'Removing the timer allows the cheaper earlier remaining start again');
});

test('the next wakeup includes an earlier proposed start while its native update is pending', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  runtime.tick({ prices }); await runtime.reconcile();
  const confirmed = chargerView(runtime).control.owned.startAt;
  const proposed = initialNow + 20_000;
  runtime.chargers.charger1.plan = { ...runtime.chargers.charger1.plan,
    startAt: proposed, periods: [{ startAt: proposed, endAt: null }] };
  runtime.scheduleWakeup();
  assert.equal(runtime.boundaryAt, proposed);
  assert.ok(runtime.boundaryAt < confirmed);
});

test('archive preparation is nonblocking, permits only provisional charging and then installs the ready forecast', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  const finishes = [];
  runtime.historyService = { request: () => new Promise(resolve => { finishes.push(resolve); }), close() {} };
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  runtime.tick({ prices }); await runtime.reconcile();
  assert.equal(chargerView(runtime).control.phase, 'provisional');
  assert.equal(chargerView(runtime).control.released, false);
  assert.equal(chargerView(runtime).forecast.feasible, null);
  assert.equal(runtime.status().coordination.assumptions.householdReference.loading, true);
  assert.equal(runtime.status().coordination.assumptions.householdReference.noHistory, false);
  for (const finish of finishes) finish([]); await new Promise(resolve => setImmediate(resolve)); await runtime.reconcile();
  assert.equal(runtime.status().coordination.assumptions.householdReference.loading, false);
  assert.equal(chargerView(runtime).control.phase, 'waiting');
  assert.equal(chargerView(runtime).forecast.feasible, true);
});

test('recovery selection invalidates ready household forecasts and fences an older in-flight result', async t => {
  const f = fixture(), runtime = f.create(), finishes = [];
  runtime.historyService = { request: () => new Promise(resolve => { finishes.push(resolve); }), close() {} };
  t.after(() => runtime.close());
  await runtime.updatePlan();
  assert.equal(finishes.length, 1);
  const oldRows = [];
  f.store.db.prepare('UPDATE history_selection SET generation=? WHERE id=1').run('synthetic-reverted');
  finishes[0](oldRows);
  await new Promise(resolve => setImmediate(resolve));
  await runtime.planningFlight;
  assert.notEqual(runtime.household, oldRows, 'a result from before publication never becomes the current forecast');
  assert.equal(runtime.historyReady, false);
  assert.equal(finishes.length, 2, 'the completed stale request immediately schedules the selected history');
  const currentRows = [];
  finishes[1](currentRows);
  await new Promise(resolve => setImmediate(resolve));
  await runtime.planningFlight;
  assert.deepEqual(runtime.household, currentRows);
  assert.notEqual(runtime.household, currentRows, 'the published forecast owns its immutable source snapshot');
  assert.equal(Object.isFrozen(runtime.household), true);
  assert.equal(runtime.historyReady, true);
  f.store.db.prepare('UPDATE history_selection SET generation=? WHERE id=1').run('synthetic-restored');
  await runtime.updatePlan();
  assert.equal(finishes.length, 3, 'restoring refreshes history without waiting five minutes or changing the deadline');
  assert.equal(runtime.historyReady, false, 'planning waits for a reference built from the new selection');
  assert.notEqual(runtime.household, currentRows);
  finishes[2]([]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runtime.historyReady, true);
});

test('clock reversal withdraws future household forecasts and fences older same-key requests', async t => {
  const f = fixture(), runtime = f.create(), finishes = [];
  runtime.historyService = { request: () => new Promise(resolve => { finishes.push(resolve); }), close() {} };
  t.after(() => runtime.close());
  await runtime.updatePlan();
  assert.equal(finishes.length, 1);
  f.setNow(initialNow - 60_000); await runtime.updatePlan();
  assert.equal(finishes.length, 2, 'Rollback supersedes an unfinished request even with the same forecast input key');
  finishes[0]([]); await new Promise(resolve => setImmediate(resolve));
  assert.equal(runtime.historyReady, false);
  assert.equal(runtime.historyFlights.size, 1, 'The old completion cannot remove its newer replacement marker');
  finishes[1]([]); await new Promise(resolve => setImmediate(resolve));
  await runtime.planningFlight;
  assert.equal(runtime.historyReady, true);
  assert.equal(runtime.historyAt, f.clock());
  f.setNow(initialNow - 120_000); await runtime.updatePlan();
  assert.equal(finishes.length, 3, 'A ready future forecast is withdrawn immediately after another reversal');
  assert.equal(runtime.historyReady, false);
  finishes[2]([]); await new Promise(resolve => setImmediate(resolve));
  await runtime.planningFlight;
  assert.equal(runtime.historyAt, f.clock());
});

test('household forecast callbacks settle safely after the database closes before the runtime', async t => {
  for (const outcome of ['completed', 'failed']) await t.test(outcome, async t => {
    const store = new Store(':memory:');
    const runtime = new ChargingRuntime({ store, engine: {}, config: { input: 'mqtt', charging: {} }, clock: () => initialNow });
    let finish, fail, ticks = 0;
    runtime.historyService = { request: () => new Promise((resolve, reject) => { finish = resolve; fail = reject; }), close() {} };
    t.after(async () => { await runtime.close(); if (store.db.isOpen) store.close(); });
    await runtime.updatePlan();
    runtime.tick = () => { ticks++; };
    store.close();
    assert.equal(runtime.closed, false, 'database closure can precede runtime disposal');
    if (outcome === 'completed') finish([]);
    else fail(new Error('Synthetic forecast failure'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(runtime.historyReady, false, 'a closed source never publishes a forecast');
    assert.equal(runtime.historyError, null, 'a late result cannot access finalized source statements');
    assert.equal(runtime.historyFlights.size, 0);
    assert.equal(ticks, 0, 'cleanup cannot request another control tick against the closed database');
  });
});

test('household forecast completion rechecks the current connection after writer startup', async t => {
  for (const outcome of ['completed', 'failed']) await t.test(outcome, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'stmq-history-writer-start-'));
    const store = new Store(join(directory, 'fixture.sqlite'));
    const runtime = new ChargingRuntime({ store, engine: {}, config: { input: 'mqtt', charging: {} }, clock: () => initialNow });
    await runtime.historyService.close();
    let finish, fail;
    runtime.historyService = { request: () => new Promise((resolve, reject) => { finish = resolve; fail = reject; }), close() {} };
    t.after(async () => { await runtime.close(); await store.close(); rmSync(directory, { recursive: true, force: true }); });
    await runtime.updatePlan();
    const initialConnection = store.db;
    await store.startWriter();
    assert.notEqual(store.db, initialConnection);
    assert.equal(initialConnection.isOpen, false);
    if (outcome === 'completed') finish([]);
    else fail(new Error('Synthetic forecast failure after connection replacement'));
    await new Promise(resolve => setImmediate(resolve));
    await runtime.planningFlight;
    assert.equal(runtime.historyReady, outcome === 'completed');
    assert.equal(runtime.historyError, outcome === 'failed' ? 'household-history-unavailable' : null);
    assert.equal(runtime.historyFlights.size, 0);
  });
});

test('restarting with a confirmed delayed start does not briefly release it while archive history warms', async t => {
  const f = fixture(preferences, {}, { charger1: true }), original = f.create(), adapter = fakeAdapter(f.clock);
  await original.setAdapter('charger1', adapter); original.tick({ prices }); await original.reconcile();
  const ownedStart = chargerView(original).control.owned.startAt;
  await original.close();
  const restarted = f.create(); t.after(() => restarted.close());
  restarted.historyService = { request: () => new Promise(() => {}), close() {} };
  restarted.tick({ prices });
  const clears = adapter.calls.filter(call => call.kind === 'clear').length;
  await restarted.setAdapter('charger1', adapter); await restarted.reconcile();
  assert.equal(chargerView(restarted).control.phase, 'waiting');
  assert.equal(chargerView(restarted).control.owned.startAt, ownedStart);
  assert.equal(adapter.calls.filter(call => call.kind === 'clear').length, clears);
  assert.equal(chargerView(restarted).forecast.feasible, null);
});

test('temporary incomplete charger connection readings preserve the physical connection identity', async t => {
  const f = fixture(), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  const connectedAt = chargerView(runtime).control.session.connectedAt;
  f.setNow(initialNow + 60_000); adapter.setObservation({ pluggedIn: null, controlKnown: false });
  await runtime.reconcile();
  assert.equal(chargerView(runtime).control.session.connectedAt, connectedAt);
  f.setNow(initialNow + 120_000); adapter.setObservation({ pluggedIn: true, controlKnown: true });
  await runtime.reconcile(); assert.equal(chargerView(runtime).control.session.connectedAt, connectedAt);
});

test('a matched BMW quick unplug ends the old schedule even when every Easee poll remains connected', async t => {
  const f = fixture({ defaults: { capacityKwh: 20, manualSoc: 60, minimumSoc: 85 } }, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  runtime.setMqttStatus({ connected: true, subscribed: true }, 'bmw');
  const topic = runtime.configuration.vehicles.bmw.mqttTopic;
  const fact = (key, value, at) => runtime.receiveSoc(topic, JSON.stringify({ provider: 'bmw-cardata', [key]: value,
    fields: { [key]: { measuredAt: at, readingId: `${key}-${at}` } } }));
  adapter.setObservation({ mode: 3, modeAt: initialNow });
  await runtime.setAdapter('charger1', adapter);
  runtime.receiveSoc(topic, packet(60, initialNow, 'initial-bmw', { chargeLimitSoc: 85,
    atHome: true, pluggedIn: true, charging: true, fields: Object.fromEntries(['atHome', 'pluggedIn', 'charging'].map(key =>
      [key, { measuredAt: initialNow, readingId: `${key}-initial` }])) }));
  await runtime.reconcile();
  f.setNow(initialNow + 60_000); adapter.setObservation({ mode: 2, modeAt: f.clock() });
  fact('charging', false, f.clock()); await runtime.reconcile();
  assert.equal(chargerView(runtime).vehicle.id, 'bmw');
  runtime.tick({ prices }); await editSession(runtime, 'charger1', { capacityKwh: 20, manualSoc: 60, minimumSoc: 85 });
  await editSession(runtime, 'charger1', { minimumSoc: 100 });
  const old = chargerView(runtime);
  assert.equal(old.control.phase, 'waiting'); assert(old.control.owned);
  const clearCount = adapter.calls.filter(call => call.kind === 'clear').length;

  const unplugAt = initialNow + 5 * 60_000;
  f.setNow(unplugAt); fact('pluggedIn', false, unplugAt);
  await runtime.reconcile();
  assert.equal(chargerView(runtime).control.snapshot.pluggedIn, true, 'Raw Easee never reports the short unplug');
  assert.equal(chargerView(runtime).control.session.connected, false, 'The known BMW unplug supplies the missing boundary');
  assert.equal(chargerView(runtime).control.session.lastDisconnectedAt, unplugAt);
  assert.equal(runtime.chargers.charger1.vehicleDisconnect.measuredAt, unplugAt);
  assert.equal(chargerView(runtime).targetSelection, null);
  assert.equal(adapter.calls.filter(call => call.kind === 'clear').length, clearCount + 1);

  const replugAt = unplugAt + 16_000;
  f.setNow(replugAt); adapter.setObservation({ mode: 2, modeAt: replugAt - 7000 });
  fact('pluggedIn', true, replugAt); await runtime.reconcile();
  const replugged = chargerView(runtime);
  assert.equal(replugged.control.session.connectedAt, replugAt);
  assert.equal(replugged.control.phase, 'identifying');
  assert.equal(replugged.identification.reason, 'waiting-for-charging');
  const replugAttempt = structuredClone(runtime.chargers.charger1.identification);
  assert.ok(replugAttempt.probe, 'Fresh native connection evidence admits one bounded start before metering');
  assert.equal(replugAttempt.action, 'allow'); assert.equal(replugAttempt.chargePowerKw, null);
  assert.equal(replugAttempt.probe.startedAt, replugAt);
  assert.equal(adapter.calls.filter(call => call.kind === 'clear').length, clearCount + 2,
    "The bounded probe releases only the new connection's economic delay");
  assert.equal(replugged.vehicle.id, null, 'A new connection must still identify its vehicle');
  assert.equal(runtime.chargers.charger1.targetState, null);

  const startAt = replugAt + 2000;
  f.setNow(startAt); adapter.setObservation({ mode: 3, modeAt: startAt, powerKw: 7, powerMeasuredAt: startAt });
  fact('charging', true, startAt); await runtime.reconcile();
  assert.equal(chargerView(runtime).vehicle.state, 'identifying');
  f.setNow(startAt + 1000); await runtime.reconcile();
  const identification = chargerView(runtime);
  assert.equal(runtime.chargers.charger1.identification.probe.deadlineAt, replugAttempt.probe.deadlineAt,
    'The first measured draw cannot renew the startup allowance');
  assert.equal(identification.control.phase, 'identifying');
  assert.equal(identification.control.owned.purpose, 'identification');
  assert.equal(identification.control.owned.identificationConnectedAt, replugAt);
  assert(identification.control.owned.startAt <= f.clock() + 150_000, 'Identification uses a short expiring pause immediately');
  const stopAt = f.clock() + 20_000;
  f.setNow(stopAt); adapter.setObservation({ mode: 2, modeAt: stopAt, powerKw: 0, powerMeasuredAt: stopAt });
  fact('charging', false, stopAt); await runtime.reconcile();
  assert.equal(chargerView(runtime).vehicle.id, 'bmw');
  assert.equal(chargerView(runtime).control.phase, 'waiting');
  assert.equal(chargerView(runtime).values.minimumSoc.value, 85);
  assert.equal(chargerView(runtime).values.minimumSoc.source, 'bmw-cardata');
  assert.equal(adapter.calls.filter(call => call.kind === 'clear').length, clearCount + 2,
    'The old session is cleared once, then the new economic delay is released for its bounded probe');
});

const requestScope = view => ({ association: view.association, sessionId: view.request.sessionId, revision: view.request.revision });
const takeoverScope = view => ({ ...requestScope(view), controlRevision: view.controls.revision,
  takeoverToken: view.control.takeover.token });

async function takeoverFixture(t) {
  const f = fixture(preferences), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  runtime.tick({ prices }); await runtime.reconcile(); runtime.tick = () => {};
  const controller = runtime.chargers.charger1.controller, status = controller.status.bind(controller), update = controller.update.bind(controller);
  const calls = [], takeover = { available: true, token: 'synthetic-native-instruction', reason: null };
  let during = async () => {}, confirmation = 'confirmed', confirmedToken = null, planningRevision = null;
  controller.status = () => ({ ...status(), takeover: structuredClone(takeover), planningRevision });
  controller.update = async input => {
    if (!input.takeover) return update(input);
    calls.push(structuredClone(input));
    await during(input);
    planningRevision = input.controlsRevision;
    Object.assign(takeover, { state: confirmation, attemptToken: confirmedToken ?? input.takeover });
    return controller.status();
  };
  return { ...f, runtime, adapter, controller, calls, takeover,
    setDuring: value => { during = value; }, setResult: (state, token = null) => { confirmation = state; confirmedToken = token; } };
}

test('Charge now requires the displayed native instruction and leaves Automatic unchanged', async t => {
  const f = await takeoverFixture(t), status = f.controller.status;
  f.controller.status = () => ({ ...status(), manual: null, takeoverRequired: true });
  const before = structuredClone(chargerView(f.runtime)), scope = takeoverScope(before);
  for (const input of [requestScope(before), { ...scope, takeoverToken: 'synthetic-newer-native-instruction' },
    { ...scope, controlRevision: scope.controlRevision + 1 }]) {
    await assert.rejects(f.runtime.chargeNow('charger1', input), /instruction changed/);
    assert.deepEqual(chargerView(f.runtime).request, before.request);
    assert.equal(f.calls.length, 0);
  }
  let persisted;
  f.setDuring(() => { persisted = readChargingRuntime(f.store, 'charging:mqtt').chargers.charger1; });
  await f.runtime.chargeNow('charger1', scope);
  assert.equal(persisted.request.chargeNow, true);
  assert.equal(persisted.request.chargeNowAt, f.clock());
  assert.deepEqual(persisted.controls, before.controls);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].takeoverMode, 'charge-now');
  assert.equal(f.calls[0].enabled, false);
  assert.equal(f.calls[0].takeover, scope.takeoverToken);
  assert.equal(f.runtime.chargers.charger1.takeoverAttempt, undefined);
});

test('Charge now cannot report unconfirmed or replaced native takeover as success', async t => {
  for (const [state, token] of [['pending', null], ['blocked', null], ['confirmed', 'earlier-attempt']]) {
    const f = await takeoverFixture(t); f.setResult(state, token);
    await assert.rejects(f.runtime.chargeNow('charger1', takeoverScope(chargerView(f.runtime))), /unconfirmed/);
    assert.equal(f.runtime.chargers.charger1.takeoverAttempt, undefined);
    assert.equal(f.calls.length, 1);
    assert.equal(chargerView(f.runtime).controls.enabled, false);
  }
});

test('app Pause cannot bypass native takeover when a baseline instruction has no manual record', async t => {
  const f = await takeoverFixture(t), item = f.runtime.chargers.charger1, status = f.controller.status;
  item.request.pause = { requestedAt: f.clock() };
  f.controller.status = () => ({ ...status(), manual: null, takeoverRequired: true });
  const view = chargerView(f.runtime), { takeoverToken, ...scope } = takeoverScope(view);
  await assert.rejects(f.runtime.useAutomatic('charger1', scope), /instruction changed/);
  assert.deepEqual(item.request.pause, view.request.pause);
  assert.equal(item.controls.enabled, false);
  assert.equal(f.calls.length, 0);
  await f.runtime.useAutomatic('charger1', { ...scope, takeoverToken });
  assert.equal(item.request.pause, undefined);
  assert.equal(item.controls.enabled, true);
  assert.equal(f.calls[0].takeover, takeoverToken);
});

test('Use automatic rejects stale displayed scope or native instruction before persistence and dispatch', async t => {
  const f = await takeoverFixture(t), scope = takeoverScope(chargerView(f.runtime));
  const before = structuredClone(readChargingRuntime(f.store, 'charging:mqtt')), writes = f.writes.length;
  for (const changes of [{ association: 'another-charger' }, { sessionId: 'another-connection' },
    { revision: scope.revision + 1 }, { controlRevision: scope.controlRevision + 1 },
    { takeoverToken: 'fixture-newer-instruction' }, { takeoverToken: '' }, { unexpected: true }]) {
    await assert.rejects(f.runtime.useAutomatic('charger1', { ...scope, ...changes }), /changed|displayed/);
    assert.deepEqual(readChargingRuntime(f.store, 'charging:mqtt'), before);
    assert.equal(f.writes.length, writes); assert.equal(f.calls.length, 0);
  }
});

test('Use automatic admits an already received observation before checking the original displayed scope', async t => {
  for (const reason of ['evse-input-persistence-pending', 'evse-source-time-pending']) {
    const f = await takeoverFixture(t), scope = takeoverScope(chargerView(f.runtime));
    f.takeover.available = false; f.takeover.reason = 'evse-control-unavailable';
    let waits = 0;
    f.adapter.snapshot = () => ({ commandBlockReason: reason });
    f.adapter.waitForInputAdmission = async ({ signal }) => {
      assert.equal(signal.aborted, false); waits++;
      f.takeover.available = true; f.takeover.reason = null;
      return true;
    };
    await f.runtime.useAutomatic('charger1', scope);
    assert.equal(waits, 1); assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].takeover, scope.takeoverToken);
  }
});

test('waiting for received charger input cannot renew a stale action or bypass an unavailable charger', async t => {
  for (const change of ['request', 'connection', 'controls', 'instruction', 'authority', 'timeout']) {
    const f = await takeoverFixture(t), scope = takeoverScope(chargerView(f.runtime));
    const item = f.runtime.chargers.charger1, writes = f.writes.length;
    f.adapter.snapshot = () => ({ commandBlockReason: 'evse-input-persistence-pending' });
    f.adapter.waitForInputAdmission = async () => {
      if (change === 'request') item.request.revision++;
      if (change === 'connection') item.request.sessionId = 'replacement-session';
      if (change === 'controls') item.controls.revision++;
      if (change === 'instruction') f.takeover.token = 'synthetic-newer-native-instruction';
      if (change === 'authority') f.runtime.canControl = () => false;
      if (change === 'timeout') { f.takeover.available = false; f.takeover.reason = 'evse-control-unavailable'; }
      return change !== 'timeout';
    };
    await assert.rejects(f.runtime.useAutomatic('charger1', scope), /changed|authority|unavailable|no longer belongs/i);
    assert.equal(f.writes.length, writes); assert.equal(f.calls.length, 0);
    assert.equal(item.takeoverAttempt, undefined);
  }
});

test('Use automatic durably enables Automatic and clears Charge now with one scoped confirmed takeover', async t => {
  const f = await takeoverFixture(t);
  await f.runtime.chargeNow('charger1', requestScope(chargerView(f.runtime)));
  const before = chargerView(f.runtime), scope = takeoverScope(before);
  assert.equal(before.controls.enabled, false); assert.equal(before.request.chargeNow, true);
  let persisted;
  f.setDuring(() => { persisted = structuredClone(readChargingRuntime(f.store, 'charging:mqtt').chargers.charger1); });
  await f.runtime.useAutomatic('charger1', scope);
  assert.equal(persisted.controls.enabled, true); assert.equal(persisted.request.chargeNow, undefined);
  assert.equal(persisted.controls.revision, scope.controlRevision + 1);
  assert.equal(persisted.request.revision, scope.revision + 1);
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].takeover, scope.takeoverToken);
  assert.equal(f.calls[0].enabled, true); assert.equal(f.calls[0].chargeNow, null);
  assert.equal(Object.hasOwn(f.calls[0], 'resume'), false, 'explicit native takeover has its own controller path');
  assert.equal(f.runtime.chargers.charger1.takeoverAttempt, undefined);
  const saved = JSON.stringify(readChargingRuntime(f.store, 'charging:mqtt').chargers);
  assert.equal(saved.includes(scope.takeoverToken), false, 'native takeover permission is never replayed from runtime state');
});

test('Use automatic persistence failure rolls back automatic permission and Charge now without dispatch', async t => {
  const f = await takeoverFixture(t);
  await f.runtime.chargeNow('charger1', requestScope(chargerView(f.runtime)));
  const before = structuredClone(chargerView(f.runtime)), scope = takeoverScope(before);
  f.store.fail = true;
  await assert.rejects(f.runtime.useAutomatic('charger1', scope), /locked/);
  f.store.fail = false;
  const after = chargerView(f.runtime);
  assert.deepEqual(after.controls, before.controls); assert.deepEqual(after.request, before.request);
  assert.equal(f.calls.length, 0); assert.equal(f.runtime.chargers.charger1.takeoverAttempt, undefined);
});

test('Use automatic plans beyond the superseded native timer without changing published native evidence', async t => {
  const f = await takeoverFixture(t);
  f.adapter.setSchedule({ enabled: 'daily', daily: { timezone: 'UTC',
    periods: [{ startTime: '03:00', stopTime: '04:00', maximumAmps: 16 }] } });
  f.adapter.setObservation({ manualStop: true, stopped: true });
  await f.runtime.reconcile('charger1');
  const before = chargerView(f.runtime);
  assert.equal(before.telemetry.manualStop, true);
  const published = { manual: before.control.manual, schedule: before.control.snapshot.schedule,
    start: before.values.scheduledStartAt, end: before.values.scheduledEndAt };
  let planned;
  f.setDuring(input => {
    planned = structuredClone(input.plan);
    const during = chargerView(f.runtime);
    assert.deepEqual({ manual: during.control.manual, schedule: during.control.snapshot.schedule,
      start: during.values.scheduledStartAt, end: during.values.scheduledEndAt }, published);
    assert.equal(during.telemetry.manualStop, true, 'a candidate cannot manufacture native handover evidence');
  });
  await f.runtime.useAutomatic('charger1', takeoverScope(before));
  assert.equal(planned.feasible, true);
  assert.equal(planned.startAt, initialNow + HOUR, 'candidate follows cheaper periods instead of the old 03:00 timer');
  assert.notEqual(planned.state, 'manual-stop');
});

test('Use automatic requires a fresh confirmed result for the exact displayed instruction', async t => {
  for (const [state, token] of [['pending', null], ['blocked', null], ['confirmed', 'earlier-attempt']]) {
    const f = await takeoverFixture(t); f.setResult(state, token);
    await assert.rejects(f.runtime.useAutomatic('charger1', takeoverScope(chargerView(f.runtime))), /not been confirmed/);
    assert.equal(f.runtime.chargers.charger1.takeoverAttempt, undefined);
    assert.equal(f.calls.length, 1);
  }
});

test('a newer session or automatic edit revokes an awaited Use automatic result', async t => {
  for (const change of ['request', 'automatic', 'connection']) {
    const f = await takeoverFixture(t), item = f.runtime.chargers.charger1;
    let entered, release;
    const waiting = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
    f.setDuring(async () => { entered(); await gate; });
    const pending = f.runtime.useAutomatic('charger1', takeoverScope(chargerView(f.runtime)));
    const rejected = assert.rejects(pending, /changed during takeover/);
    await waiting;
    // Model the accepted newer edit at the persistence boundary while the
    // controller command is awaited; its own reconcile waits on this flight.
    if (change === 'request') item.request.revision++;
    if (change === 'automatic') { item.controls.enabled = false; item.controls.revision++; f.runtime.refreshSettings(); }
    if (change === 'connection') {
      f.setNow(f.clock() + 1000);
      const status = f.controller.status.bind(f.controller);
      f.controller.status = () => { const observed = status(); return { ...observed,
        session: { ...observed.session, connectedAt: f.clock() } }; };
    }
    await f.runtime.write(() => f.runtime.persist()); f.runtime.invalidateCommands(); release(); await rejected;
    assert.equal(item.takeoverAttempt, undefined);
    if (change === 'automatic') assert.equal(item.controls.enabled, false);
  }
});

test('Charge now OFF never acknowledges native manual priority or sends explicit takeover', async t => {
  for (const mode of ['stop', 'schedule']) {
    const f = await takeoverFixture(t);
    await f.runtime.setControl('charger1', automaticScope(f.runtime));
    await f.runtime.chargeNow('charger1', requestScope(chargerView(f.runtime)));
    f.setNow(initialNow + 1000);
    if (mode === 'stop') f.adapter.setObservation({ enabled: false, stopped: true, manualStop: true });
    else f.adapter.setSchedule({ enabled: 'daily', daily: { timezone: 'UTC',
      periods: [{ startTime: '03:00', stopTime: '04:00', maximumAmps: 16 }] } });
    await f.runtime.reconcile('charger1');
    const mutations = f.adapter.calls.filter(row => row.kind !== 'read').length;
    await f.runtime.resume('charger1', requestScope(chargerView(f.runtime)));
    const view = chargerView(f.runtime);
    assert.equal(view.request.chargeNow, undefined);
    if (mode === 'stop') assert.equal(view.control.snapshot.stopped, true);
    else { assert.equal(view.control.snapshot.schedule.enabled, 'daily'); assert.ok(view.control.manual); }
    assert.equal(f.calls.length, 0, 'ordinary Charge now OFF has no native takeover token');
    assert.equal(f.adapter.calls.filter(row => row.kind !== 'read').length, mutations);
    assert.notEqual(view.control.phase, 'released');
  }
});

test('Charge now OFF enables Automatic for the same request with one committed state transition', async t => {
  const f = fixture(preferences), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); runtime.tick({ prices }); await runtime.reconcile();
  await runtime.chargeNow('charger1', requestScope(chargerView(runtime)));
  const before = chargerView(runtime), input = requestScope(before);
  assert.equal(before.settings.enabled, false);
  assert.equal(before.request.chargeNow, true);
  f.store.fail = true;
  await assert.rejects(runtime.resume('charger1', input), /database temporarily locked/);
  assert.equal(chargerView(runtime).settings.enabled, false);
  assert.equal(chargerView(runtime).request.chargeNow, true);
  assert.equal(chargerView(runtime).request.revision, input.revision);
  f.store.fail = false;
  await runtime.resume('charger1', input);
  const after = chargerView(runtime);
  assert.equal(after.settings.enabled, true);
  assert.equal(after.request.chargeNow, undefined);
  assert.equal(after.controls.revision, before.controls.revision + 1);
  assert.equal(after.request.revision, before.request.revision + 1);
  assert.equal(after.control.phase, 'waiting');
});

test('Charge now OFF rejects unscoped, replaced and superseded requests without altering the current instruction', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); runtime.tick({ prices }); await runtime.reconcile();
  await runtime.chargeNow('charger1', requestScope(chargerView(runtime)));
  const before = chargerView(runtime), input = requestScope(before);
  const writes = adapter.calls.filter(row => row.kind !== 'read').length;
  for (const stale of [{}, { ...input, association: 'replaced-equipment' },
    { ...input, sessionId: 'previous-connection' }, { ...input, revision: input.revision - 1 }]) {
    await assert.rejects(runtime.resume('charger1', stale));
    const after = chargerView(runtime);
    assert.equal(after.request.chargeNow, true);
    assert.equal(after.request.revision, before.request.revision);
    assert.deepEqual(after.controls, before.controls);
    assert.equal(adapter.calls.filter(row => row.kind !== 'read').length, writes);
  }
  await runtime.resume('charger1', input);
  assert.equal(chargerView(runtime).request.chargeNow, undefined);
});

test('Charge Now removes the automatic delay immediately and automatic handover restores scheduling', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); runtime.tick({ prices }); await runtime.reconcile();
  assert.equal(chargerView(runtime).control.phase, 'waiting');
  const defaults = structuredClone(runtime.settings);
  await runtime.chargeNow('charger1', requestScope(chargerView(runtime)));
  assert.equal(chargerView(runtime).request.chargeNow, true);
  assert.equal(chargerView(runtime).control.phase, 'released');
  assert.equal(chargerView(runtime).control.snapshot.schedule.enabled, 'none');
  assert.equal(adapter.calls.filter(row => row.kind === 'clear').length, 1);
  runtime.tick({ prices: priceOutlook([100, 1, 1, 1]) }); await runtime.reconcile();
  assert.equal(adapter.calls.filter(row => row.kind === 'install').length, 1, 'Cheaper prices cannot reclaim the session');
  await runtime.resume('charger1', requestScope(chargerView(runtime)));
  assert.equal(chargerView(runtime).request.chargeNow, undefined);
  assert.equal(chargerView(runtime).control.phase, 'waiting');
  assert.equal(adapter.calls.filter(row => row.kind === 'install').length, 2);
  assert.deepEqual(runtime.settings, defaults);
  assert.equal(readChargingRuntime(f.store, 'charging:mqtt').settings, undefined);
});

test('Charge Now and value overrides survive only the same physical connection across restart', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); runtime.tick({ prices }); await runtime.reconcile();
  await editSession(runtime, 'charger1', { capacityKwh: 31, manualSoc: 37, minimumSoc: 90, readyBy: '07:00' });
  await runtime.chargeNow('charger1', requestScope(chargerView(runtime)));
  const previous = chargerView(runtime); await runtime.close();
  const restarted = f.create(); t.after(() => restarted.close());
  await restarted.setAdapter('charger1', adapter); await restarted.reconcile();
  assert.equal(chargerView(restarted).request.chargeNow, true);
  assert.equal(chargerView(restarted).settings.capacityKwh, 31);
  assert.equal(chargerView(restarted).request.sessionId, previous.request.sessionId);
  f.setNow(initialNow + 60_000); adapter.setObservation({ pluggedIn: false, mode: 1 }); await restarted.reconcile();
  assert.equal(chargerView(restarted).request, null);
  f.setNow(initialNow + 120_000); adapter.setObservation({ pluggedIn: true, mode: 2 }); await restarted.reconcile();
  assert.equal(chargerView(restarted).request.chargeNow, undefined);
  assert.deepEqual(chargerView(restarted).request.overrides, {});
  assert.equal(chargerView(restarted).settings.capacityKwh, 20);
  await assert.rejects(restarted.chargeNow('charger1', requestScope(previous)), /connection changed/);
});

test('Charge Now rejects stale edits and failed persistence before issuing a command', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); runtime.tick({ prices }); await runtime.reconcile();
  const old = requestScope(chargerView(runtime));
  await editSession(runtime, 'charger1', { minimumSoc: 81 });
  await assert.rejects(runtime.chargeNow('charger1', old), /connection changed/);
  const request = requestScope(chargerView(runtime));
  const count = adapter.calls.filter(row => row.kind !== 'read').length;
  f.store.fail = true;
  await assert.rejects(runtime.chargeNow('charger1', request), /locked/);
  f.store.fail = false;
  assert.equal(chargerView(runtime).request.chargeNow, undefined);
  assert.equal(chargerView(runtime).request.revision, request.revision);
  assert.equal(adapter.calls.filter(row => row.kind !== 'read').length, count);
});

test('Charge Now works without forecasts while preserving native stops and faults', async t => {
  for (const blocked of [null, 'stop', 'fault']) await t.test(blocked ?? 'forecast unavailable', async t => {
    const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
    t.after(() => runtime.close());
    await runtime.setAdapter('charger1', adapter); runtime.tick({ prices }); await runtime.reconcile();
    runtime.updatePlan = () => { throw new Error('history unavailable'); };
    if (blocked === 'stop') adapter.setObservation({ enabled: false, stopped: true });
    if (blocked === 'fault') adapter.setObservation({ faulted: true, mode: 5 });
    await runtime.chargeNow('charger1', requestScope(chargerView(runtime)));
    assert.equal(adapter.calls.filter(row => row.kind === 'clear').length, blocked ? 0 : 1);
    if (blocked) assert.notEqual(chargerView(runtime).control.phase, 'released');
    else assert.equal(chargerView(runtime).control.phase, 'released');
  });
});

test('saved sessions cannot smuggle permanent settings over configuration on restart', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(); t.after(() => runtime.close());
  await runtime.setAdapter('charger1', fakeAdapter(f.clock)); await runtime.reconcile();
  const saved = structuredClone(readChargingRuntime(f.store, 'charging:mqtt'));
  for (const overrides of [{ enabled: false }, { priority: 'charger2' }, { capacityProfile: 'tesla' }]) {
    const invalid = structuredClone(saved); invalid.chargers.charger1.request.overrides = overrides;
    const key = 'charging:mqtt:runtime:charger/charger1/request';
    f.store.setState(key, { value: invalid.chargers.charger1.request });
    assert.throws(() => f.create(), /Unsupported saved charging session/);
    assert.deepEqual(f.store.getState(key), { value: invalid.chargers.charger1.request }, 'Malformed state is rejected without rewriting it');
  }
});

test('new native manual windows use the effective session ready-by without rewriting defaults', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock);
  t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); runtime.tick({ prices }); await runtime.reconcile();
  await editSession(runtime, 'charger1', { readyBy: '08:00' });
  adapter.setObservation({ enabled: false, stopped: true }); await runtime.reconcile();
  assert.equal(chargerView(runtime).control.manual.cycleEndsAt, initialNow + 6 * HOUR);
  assert.equal(runtime.settings.chargers.charger1.readyBy, '06:00');
});


const automaticScope = (runtime, id = 'charger1', enabled = true) => {
  const view = chargerView(runtime, id);
  return { association: view.association, revision: view.controls.revision, enabled };
};
const priorityScope = (runtime, priority = 'charger2') => ({ priority, revision: runtime.status().controls.revision,
  associations: Object.fromEntries(runtime.status().chargers.map(view => [view.id, view.association])) });

test('charging dashboard history commits only meaningful choices and rolls back with a failed event write', async t => {
  const f = fixture(), runtime = f.create(); t.after(() => runtime.close());
  const events = () => f.store.db.prepare("SELECT payload FROM events WHERE type='charging-control-changed' ORDER BY id")
    .all().map(row => JSON.parse(row.payload));
  await runtime.setControl('charger1', automaticScope(runtime));
  await runtime.setSettings(priorityScope(runtime));
  assert.deepEqual(events(), [
    { input: 'mqtt', chargerId: 'charger1', action: 'automatic', enabled: true },
    { input: 'mqtt', chargerId: null, action: 'priority', priority: 'charger2' },
  ]);
  await runtime.setControl('charger1', automaticScope(runtime));
  await runtime.setSettings(priorityScope(runtime));
  assert.equal(events().length, 2, 'Saving unchanged choices does not add another event');
  const previous = structuredClone(runtime.status().chargers.find(row => row.id === 'charger1').controls);
  const event = f.store.event;
  f.store.event = () => { throw new Error('Synthetic event persistence failure'); };
  await assert.rejects(runtime.setControl('charger1', automaticScope(runtime, 'charger1', false)), /persistence failure/);
  f.store.event = event;
  assert.deepEqual(runtime.status().chargers.find(row => row.id === 'charger1').controls, previous);
  assert.equal(events().length, 2, 'A failed event cannot leave a committed dashboard choice');
});

test('automatic charging and shared priority persist independently of configured four-value defaults', async t => {
  const f = fixture({ defaults: { manualSoc: 30, minimumSoc: 75, capacityKwh: 55, readyBy: '07:00' } });
  const runtime = f.create(); t.after(() => runtime.close());
  const configured = structuredClone(f.config.charging);
  await runtime.setControl('charger1', automaticScope(runtime));
  const priorities = [], observe = runtime.sessionDiagnostics.observe.bind(runtime.sessionDiagnostics);
  runtime.sessionDiagnostics.observe = (chargers, now, coordination) => {
    priorities.push([coordination?.priority, coordination?.proposed?.priority, coordination?.adopted?.priority]);
    return observe(chargers, now, coordination);
  };
  await runtime.setSettings(priorityScope(runtime));
  assert.deepEqual(priorities[0], ['charger2', 'balanced', 'balanced'], 'Observers see the new selection before its models catch up');
  assert.deepEqual(priorities.at(-1), ['charger2', 'charger2', 'charger2']);
  assert.equal(runtime.settings.chargers.charger1.enabled, true);
  assert.equal(runtime.settings.priority, 'charger2');
  assert.deepEqual(f.config.charging, configured);
  await runtime.close();
  f.config.charging.defaults.manualSoc = 45;
  const restarted = f.create(); t.after(() => restarted.close());
  assert.equal(restarted.settings.chargers.charger1.enabled, true);
  assert.equal(restarted.settings.chargers.charger2.enabled, false);
  assert.equal(restarted.settings.priority, 'charger2');
  assert.equal(restarted.settings.chargers.charger1.manualSoc, 45);
  assert.deepEqual(Object.keys(readChargingRuntime(f.store, 'charging:mqtt').chargers.charger1.controls).sort(), ['enabled', 'revision']);
});

test('a replacement charger inherits neither automatic enablement nor shared priority authority', async t => {
  const f = fixture(), runtime = f.create(); t.after(() => runtime.close());
  await runtime.setControl('charger1', automaticScope(runtime));
  await runtime.setSettings(priorityScope(runtime));
  const oldAutomatic = automaticScope(runtime), oldPriority = priorityScope(runtime);
  await runtime.close();
  f.config.connections = { easee: { charger_id: 'different-synthetic-charger' } };
  const replaced = f.create(); t.after(() => replaced.close());
  assert.equal(replaced.settings.chargers.charger1.enabled, false);
  assert.equal(replaced.settings.priority, 'balanced');
  await assert.rejects(replaced.setControl('charger1', oldAutomatic), /controls changed/);
  await assert.rejects(replaced.setSettings(oldPriority), /controls changed/);
});

test('dashboard control changes reject stale revisions and roll back failed durable writes', async t => {
  const f = fixture(), runtime = f.create(); t.after(() => runtime.close());
  const initial = automaticScope(runtime);
  await runtime.setControl('charger1', initial);
  await assert.rejects(runtime.setControl('charger1', initial), /controls changed/);
  const priority = priorityScope(runtime); await runtime.setSettings(priority);
  await assert.rejects(runtime.setSettings(priority), /controls changed/);
  const before = structuredClone(runtime.settings), automatic = automaticScope(runtime, 'charger1', false), shared = priorityScope(runtime, 'charger1');
  f.store.fail = true;
  await assert.rejects(runtime.setControl('charger1', automatic), /locked/);
  await assert.rejects(runtime.setSettings(shared), /locked/);
  f.store.fail = false;
  assert.deepEqual(runtime.settings, before);
  assert.equal(chargerView(runtime).controls.revision, automatic.revision);
  assert.equal(runtime.status().controls.revision, shared.revision);
  for (const input of [{ ...automatic, manualSoc: 42 }, { ...automatic, enabled: 'yes' }])
    await assert.rejects(runtime.setControl('charger1', input), /Invalid automatic/);
  await assert.rejects(runtime.setSettings({ ...shared, defaults: {} }), /Only charging priority/);
});

test('malformed current dashboard controls and retired charging state fail before mutation', async t => {
  const f = fixture(), runtime = f.create(); t.after(() => runtime.close());
  await runtime.setControl('charger1', automaticScope(runtime));
  const saved = structuredClone(readChargingRuntime(f.store, 'charging:mqtt'));
  const manifest = f.store.getState('charging:mqtt');
  const cases = [
    ['charging:mqtt', { ...manifest, version: 6 }],
    ['charging:mqtt', { ...manifest, settings: {} }],
    ['charging:mqtt', { ...manifest, mystery: true }],
    ['charging:mqtt:runtime:root/controls', { value: { ...saved.controls, enabled: true } }],
    ['charging:mqtt:runtime:root/controls', { value: { ...saved.controls, priority: 'unknown' } }],
    ['charging:mqtt:runtime:root/controls', { value: { ...saved.controls, revision: -1 } }],
    ['charging:mqtt:runtime:charger/charger1/controls', { value: { enabled: true, revision: 0, minimumSoc: 100 } }],
  ];
  for (const [key, state] of cases) {
    const original = f.store.getState(key);
    f.store.setState(key, state); const writes = f.writes.length;
    assert.throws(() => f.create(), /Unsupported (saved charging controls|(?:or incomplete )?charging state)/);
    assert.equal(f.writes.length, writes);
    assert.deepEqual(f.store.getState(key), state);
    f.store.setState(key, original);
  }
});

test('Charge Now works with automatic OFF across restart without enabling automatic or requiring forecast inputs', async t => {
  const f = fixture(preferences), runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  assert.equal(chargerView(runtime).control.phase, 'off');
  runtime.updatePlan = async () => { throw new Error('forecast unavailable'); };
  await runtime.chargeNow('charger1', requestScope(chargerView(runtime)));
  assert.equal(runtime.settings.chargers.charger1.enabled, false);
  assert.equal(chargerView(runtime).control.phase, 'released');
  assert.equal(runtime.hasAutomaticControl(), true);
  await runtime.close();
  const restarted = f.create(); t.after(() => restarted.close());
  await restarted.setAdapter('charger1', adapter); await restarted.reconcile();
  assert.equal(chargerView(restarted).request.chargeNow, true);
  assert.equal(chargerView(restarted).control.phase, 'released');
  assert.equal(restarted.settings.chargers.charger1.enabled, false);
  restarted.tick({ prices }); await restarted.reconcile();
  await restarted.setControl('charger1', automaticScope(restarted));
  assert.equal(chargerView(restarted).request.chargeNow, undefined);
  assert.equal(restarted.settings.chargers.charger1.enabled, true);
  assert.equal(chargerView(restarted).control.phase, 'waiting');
  assert.equal(chargerView(restarted).control.released, false);
});


test('enabling automatic replans a previous release while preserving native manual schedules', async t => {
  for (const native of [false, true]) await t.test(native ? 'native schedule' : 'previous release', async t => {
    const f = fixture(preferences), runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
    await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
    if (native) {
      adapter.setSchedule({ enabled: 'daily', daily: { timezone: 'UTC',
        periods: [{ startTime: '03:00', stopTime: '04:00', maximumAmps: 16 }] } });
      await runtime.reconcile();
    } else {
      await runtime.chargeNow('charger1', requestScope(chargerView(runtime)));
      await runtime.setControl('charger1', automaticScope(runtime, 'charger1', false));
    }
    runtime.tick({ prices }); await runtime.reconcile();
    const writes = adapter.calls.filter(row => row.kind !== 'read').length;
    await runtime.setControl('charger1', automaticScope(runtime));
    if (native) {
      assert.equal(chargerView(runtime).control.phase, 'yielded');
      assert.equal(chargerView(runtime).control.snapshot.schedule.enabled, 'daily');
      assert.equal(adapter.calls.filter(row => row.kind !== 'read').length, writes);
    } else assert.equal(chargerView(runtime).control.phase, 'waiting');
  });
});


test('accepted automatic replan survives an unavailable first read and restart', async t => {
  const f = fixture(preferences), runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  await runtime.chargeNow('charger1', requestScope(chargerView(runtime)));
  const read = adapter.read;
  adapter.read = async () => { throw new Error('temporarily offline'); };
  await runtime.setControl('charger1', automaticScope(runtime));
  assert.equal(runtime.settings.chargers.charger1.enabled, true);
  assert.equal(chargerView(runtime).control.released, false);
  await runtime.close(); adapter.read = read;
  const restarted = f.create(); t.after(() => restarted.close());
  restarted.tick({ prices });
  await restarted.setAdapter('charger1', adapter); await restarted.reconcile();
  assert.equal(chargerView(restarted).control.phase, 'waiting');
  assert.equal(chargerView(restarted).control.released, false);
});

test('a pending durable automatic replan survives interruption before controller admission', async t => {
  const f = fixture(preferences), runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); await runtime.reconcile();
  await runtime.chargeNow('charger1', requestScope(chargerView(runtime)));
  runtime.reconcile = async () => {};
  await runtime.setControl('charger1', automaticScope(runtime));
  assert.equal(readChargingRuntime(f.store, 'charging:mqtt').chargers.charger1.replan, true);
  await runtime.close();
  const restarted = f.create(); t.after(() => restarted.close());
  restarted.tick({ prices });
  await restarted.setAdapter('charger1', adapter); await restarted.reconcile();
  assert.equal(chargerView(restarted).control.phase, 'waiting');
  assert.equal(readChargingRuntime(f.store, 'charging:mqtt').chargers.charger1.replan, false);
});


test('absent new controls in current state default OFF and Balanced without importing old display preferences or losing native cleanup', async t => {
  const f = fixture(preferences, {}, { charger1: true }), runtime = f.create(), adapter = fakeAdapter(f.clock); t.after(() => runtime.close());
  await runtime.setAdapter('charger1', adapter); runtime.tick({ prices }); await runtime.reconcile();
  await editSession(runtime, 'charger1', { minimumSoc: 90 });
  const original = chargerView(runtime);
  assert.equal(original.control.phase, 'waiting'); assert(original.control.owned);
  await runtime.close();
  const saved = structuredClone(readChargingRuntime(f.store, 'charging:mqtt'));
  delete saved.controls;
  for (const item of Object.values(saved.chargers)) { delete item.controls; delete item.replan; }
  saved.view.settings.priority = 'charger2'; saved.view.settings.chargers.charger1.enabled = true;
  writeChargingRuntime(f.store, 'charging:mqtt', saved);
  const restarted = f.create(); t.after(() => restarted.close());
  assert.equal(restarted.settings.chargers.charger1.enabled, false);
  assert.equal(restarted.settings.priority, 'balanced');
  assert.equal(restarted.chargers.charger1.request.overrides.minimumSoc, 90);
  await restarted.setAdapter('charger1', adapter); await restarted.reconcile();
  assert.equal(chargerView(restarted).control.phase, 'off');
  assert.equal(chargerView(restarted).control.handoverConfirmed, true);
  assert.equal(chargerView(restarted).request.sessionId, original.request.sessionId);
  assert.equal(chargerView(restarted).settings.minimumSoc, 90);
  assert.equal(adapter.calls.filter(row => row.kind === 'clear').length, 1);
});


for (const saving of [.99, 1, 1.01]) test(`waiting joint program replacement with ${saving} cents improvement`, async t => {
  const f=fixture({defaults:{capacityKwh:10,readyBy:'06:00'}},{},{charger1:true});
  const runtime=f.create(),adapter=fakeAdapter(f.clock);t.after(()=>runtime.close());
  await runtime.setAdapter('charger1',adapter);await runtime.tick({prices:priceOutlook([20,1,20,2])});await runtime.reconcile();
  const before=chargerView(runtime),id=before.control.execution.planId,energy=before.requiredGridKwh;
  await runtime.tick({prices:priceOutlook([20,1,20,1-saving/energy])});await runtime.reconcile();
  const after=chargerView(runtime);
  if(saving<=1)assert.equal(after.control.execution.planId,id,'At or below the one-cent hurdle the accepted identity stays');
  else {assert.notEqual(after.control.execution.planId,id);assert.ok(after.control.owned.startAt>=initialNow+3*HOUR);}
});

for (const saving of [4.99,5,5.01]) test(`ongoing joint program replacement with ${saving} cents improvement`,async t=>{
  const {runtime,adapter,original}=await activePriceFixture(t,[5,5,50,50]);
  const energy=chargerView(runtime).requiredGridKwh;
  await runtime.tick({prices:priceOutlook([5,5,50,5-saving/energy])});await runtime.reconcile();
  const after=chargerView(runtime);
  if(saving<=5)assert.equal(after.control.execution.planId,original.planId,'At or below the five-cent hurdle native charging continues');
  else {assert.notEqual(after.control.execution.planId,original.planId);assert.equal(after.control.phase,'pause-unconfirmed');}
});
