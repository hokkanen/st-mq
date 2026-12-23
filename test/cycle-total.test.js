import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/storage/store.js';
import { CycleTracker } from '../src/app/cycles.js';
import { CycleRecordReader } from '../src/app/cycle-record.js';
import { assessCycle, recordCycleTotals } from '../src/app/cycle-evaluation.js';
import { cycleTotal, recordedCycleSaving } from '../src/control/cycle-total.js';
import { chooseCycle, forecastIntervals } from '../src/control/planner.js';
import { exploreHeatingPlan } from '../src/control/heating-explorer.js';
import { initialAdaptiveModel } from '../src/control/adaptive-learning.js';
import { heatingExplorerFixture, EXPLORER_NOW } from './helpers/heating-explorer-fixture.js';

const START = Date.parse('2026-01-01T00:00:00Z'), HOUR = 3_600_000, STEP = HOUR / 12;
const PLANT = { heatPumpCompressorKw: 3, circulationKw: 0, auxRatedKw: 9 };
const price = at => at < START + 4 * HOUR ? 40 : 10;

/** An invented four-hour reduction in cold weather. `roomError` is how far the
 * real house departs per hour from what the model expects of it, whatever the
 * heating does; `duty` is the compressor's recorded activity. */
function run(t, { hours = 10, roomError = 0, duty = at => at < START + 4 * HOUR ? 0 : .6, change = () => ({}), file = false } = {}) {
  const directory = file ? mkdtempSync(join(tmpdir(), 'stmq-cycle-total-')) : null;
  const store = new Store(file ? join(directory, 'synthetic.sqlite') : ':memory:');
  t.after(async () => { await store.close(); if (directory) rmSync(directory, { recursive: true, force: true }); });
  const tracker = new CycleTracker({ store, input: 'synthetic', config: { ...PLANT, recoveryTimeoutHours: 48 } });
  const intervals = Array.from({ length: 36 }, (_, i) => ({ start: START + i * HOUR, end: START + (i + 1) * HOUR,
    outdoorC: 0, solarRadiationWm2: 0, price: price(START + i * HOUR) }));
  const plan = { model: initialAdaptiveModel(), initialState: { indoorC: 21, reserveC: 21 }, targetC: 21, reference: null,
    referenceLabel: 'continuous normal operation', occupancy: { mode: 'occupied' }, maxDropC: 2, maxRiseC: 2, intervals,
    config: PLANT, equipment: { nativeAuxAllowed: false, h66Available: true },
    schedule: { preheatStart: START, preheatEnd: START, reductionStart: START, reductionEnd: START + 4 * HOUR, roomBoostC: 0 } };
  const reading = (at, indoorC) => ({ timestamp: at, indoorC, outdoorC: 0, solarRadiationWm2: 0, indoorTrendCPerHour: 0,
    priceCents: price(at - 1), priceStart: START, priceEnd: START + 200 * HOUR, powerKw: 3 * duty(at - 1), compressorDuty: duty(at - 1),
    thermalCompressorDuty: duty(at - 1), thermalAuxKw: 0, auxKw: 0, auxRoute: 'space', compressorActivityObserved: true,
    auxiliaryObserved: true, auxiliaryRouteKnown: true, energyBasis: 'estimated', ...change(at) });
  tracker.start(plan, reading(START, 21), START);
  const id = tracker.active().id;
  for (let at = START + STEP; at <= START + hours * HOUR && tracker.active(); at += STEP) {
    const elapsed = (at - START) / HOUR;
    tracker.record(reading(at, 21 - .1 * Math.min(elapsed, 4) + roomError * elapsed), at);
  }
  return { store, tracker, id, plan, read: () => recordCycleTotals(store, { id, count: store.cycleById({ id }).observationCount }),
    ahead: through => intervals.filter(row => row.end > through).map(row => ({ ...row, start: Math.max(row.start, through) })) };
}

test('a drift the cycle did not cause leaves its saving unchanged', t => {
  const exact = run(t, { hours: 5 }), drifting = run(t, { hours: 5, roomError: -.08 });
  const [a, b] = [exact, drifting].map(cycle => {
    const record = cycle.read();
    return { record, total: cycleTotal({ args: { intervals: cycle.ahead(record.through) }, schedule: record.schedule, record }) };
  });
  assert.ok(a.total.available && b.total.available);
  assert.equal(a.total.soFarCents, b.total.soFarCents, 'Recorded cost and Normal use the same inputs');
  assert.ok(Math.abs(b.record.driftC - a.record.driftC) > .2, 'The fixture needs a real departure from the model');
  // The whole drift priced as withheld heat would be several times this.
  assert.ok(Math.abs(a.total.savingCents - b.total.savingCents) < .05 * Math.abs(a.total.savingCents), `${a.total.savingCents} ${b.total.savingCents}`);
  assert.ok(b.total.minimum.valueC < a.total.minimum.valueC, 'The lowest temperature stays the measured one');
});

test('the total prices withheld heat instead of counting an unfinished reduction as a saving', t => {
  const cycle = run(t, { hours: 4 }), record = cycle.read();
  const total = cycleTotal({ args: { intervals: cycle.ahead(record.through) }, schedule: record.schedule, record });
  assert.ok(total.soFarCents > total.savingCents, 'Recovery still has to repay the heat');
  assert.ok(total.savingCents > 0, 'It is repaid at a quarter of the price');
  assert.ok(Math.abs(total.soFarCents + total.comingCents - total.savingCents) < 1e-9);
  assert.ok(Math.abs(total.normalCostCents - total.costCents - total.savingCents) < 1e-9);
  assert.ok(Math.abs(total.normalKwh + total.extraKwh - total.kwh) < 1e-9);
  assert.ok(total.rangeCents.lowCents <= total.savingCents && total.rangeCents.highCents >= total.savingCents);
  assert.equal(total.trajectory.find(row => row.measured).at, START);
  assert.equal(total.trajectory.find(row => !row.measured).at > record.through, true);
  assert.ok(total.minimum.valueC <= record.minimum.valueC);
});

test('once the withheld heat is repaid, later operation no longer moves the total', t => {
  // A house cooling by itself keeps the controller's own recovery phase open.
  const recovering = at => at < START + 4 * HOUR ? 0 : 1;
  const early = run(t, { hours: 24, roomError: -.1, duty: recovering }).read();
  const late = run(t, { hours: 30, roomError: -.1, duty: at => at < START + 24 * HOUR ? recovering(at) : .2 }).read();
  assert.ok(early.recovery, 'The fixture must recover');
  assert.deepEqual(late.recovery, early.recovery);
  assert.equal(recordedCycleSaving(late).savingCents, recordedCycleSaving(early).savingCents);
  const total = cycleTotal({ args: { intervals: [{ start: late.through, end: late.through + HOUR, outdoorC: 0, solarRadiationWm2: 0, price: 10 }] },
    schedule: late.schedule, record: late });
  assert.deepEqual([total.recovery, total.comingCents, total.endAt], [{ status: 'reached', at: late.recovery.at }, 0, late.recovery.at]);
});

test('surplus heat is never worth more than the electricity that produced it', t => {
  const cycle = run(t, { hours: 4, duty: () => 1 }), record = cycle.read();
  const normal = record.central.normalCostCents;
  assert.ok(record.central.costCents > normal, 'The fixture heats more than Normal');
  assert.ok(recordedCycleSaving(record).savingCents <= 0);
});

test('the final assessment is the total the window showed, not a different figure', t => {
  const cycle = run(t, { hours: 9 }), record = cycle.read();
  const shown = cycleTotal({ args: { intervals: cycle.ahead(record.through) }, schedule: record.schedule, record });
  const { assessment } = assessCycle(cycle.store, { id: cycle.id, count: cycle.tracker.active().observationCount, now: record.through });
  assert.equal(assessment.profitCents, shown.savingCents);
  assert.deepEqual(assessment.profitRangeCents, shown.rangeCents);
});

test('evidence that cannot support a final assessment shows no running total either', t => {
  const missing = { powerKw: null, compressorDuty: null, thermalCompressorDuty: null, thermalAuxKw: null };
  const gap = run(t, { hours: 5, change: at => at > START + HOUR && at <= START + 2.5 * HOUR ? missing : {} }).read();
  assert.equal(gap.unavailableReason, 'equipment-observation-gap');
  assert.equal(cycleTotal({ args: { intervals: [{}] }, schedule: gap.schedule, record: gap }).available, false);
  assert.ok(run(t, { hours: 5, change: at => at === START + HOUR ? missing : {} }).read().gapCents > 0, 'A short gap widens the range instead');
});

test('a cycle that has not started uses the same total, with nothing recorded', () => {
  const input = heatingExplorerFixture(), { plan } = chooseCycle(input);
  const intervals = forecastIntervals(input.prices, input.forecast, input.now);
  const total = cycleTotal({ args: { ...plan, intervals, config: input.config }, schedule: plan.schedule });
  assert.deepEqual([total.soFarCents, total.comingCents, total.recordedKwh, total.owedKwh], [null, null, null, null]);
  assert.ok(total.savingCents > 0 && total.startAt >= EXPLORER_NOW);
  assert.equal(cycleTotal({ args: { intervals }, schedule: null }), null, 'Normal heating alone has no cycle total');
});

test('an expired room estimate leaves the whole-cycle uncertainty unknown, never zero', () => {
  const input = heatingExplorerFixture(), { plan } = chooseCycle(input);
  const intervals = forecastIntervals(input.prices, input.forecast, input.now), until = input.now + 2 * HOUR;
  const { trajectory } = cycleTotal({ args: { ...plan, intervals, config: input.config, equipment: { ...plan.equipment, indoorEstimated: true,
    indoorUncertaintyC: .2, indoorEstimateValidUntil: until } }, schedule: plan.schedule });
  assert.equal(trajectory[0].uncertaintyC, .2, 'The first point carries the estimate\'s own uncertainty');
  for (const point of trajectory) assert.equal(point.uncertaintyC === null, point.at > until);
});

test('the current plan and an identical scenario are drawn with the same uncertainty', () => {
  const input = heatingExplorerFixture(), { plan } = chooseCycle(input);
  const { current, scenario } = exploreHeatingPlan({ ...input, currentPlan: plan, cycleRecord: null }, {}, { includeOpportunities: false });
  assert.deepEqual(scenario.schedule, current.schedule);
  const band = total => total.trajectory.map(({ at, indoorC, uncertaintyC }) => [at, indoorC, uncertaintyC]);
  assert.ok(current.total.available && band(current.total).length > 10);
  assert.deepEqual(band(scenario.total), band(current.total));
});

function explorerInput(t, hours) {
  const cycle = run(t, { hours }), cycleRecord = cycle.read(), input = heatingExplorerFixture({ hours: 24 });
  const shift = cycleRecord.through - input.now;
  Object.assign(input, { now: cycleRecord.through, cycleRecord });
  for (const row of [...input.prices, ...input.forecast]) { row.start += shift; row.end += shift; if (row.issuedAt) row.issuedAt += shift; }
  input.observations.indoor.observedAt = input.now;
  input.currentPlan = { ...cycle.plan, schedule: cycleRecord.schedule };
  const phase = hours < 4 ? 'reduction' : 'recovery';
  input.currentDecision = { action: phase === 'reduction' ? phase : 'normal', phase, reasons: ['complete-cycle-in-progress'] };
  return input;
}

test('a cycle that follows a finished reduction is assessed on its own', t => {
  const input = explorerInput(t, 6), result = exploreHeatingPlan(input, {}, { includeOpportunities: false });
  const { current, scenario } = result;
  assert.equal(current.total.startAt, START);
  assert.ok(scenario.schedule && scenario.separateCycle);
  const hours = (scenario.total.endAt - scenario.total.startAt) / HOUR;
  assert.ok(scenario.total.startAt >= input.now && scenario.total.soFarCents === null, 'Nothing already recorded belongs to it');
  assert.ok(scenario.total.kwh < hours * 3 + 1, `${scenario.total.kwh} kWh in ${hours} h`);
  assert.equal(result.comparison.additionalBenefitCents, scenario.total.savingCents, 'The current cycle is common to both choices');
});

test('current plan and scenario of a running cycle share its recorded part', t => {
  const input = explorerInput(t, 2);
  const result = exploreHeatingPlan(input, {}, { includeOpportunities: false });
  assert.equal(result.current.total.available, true);
  assert.equal(result.current.total.startAt, START);
  assert.equal(result.scenario.total.soFarCents, result.current.total.soFarCents);
  assert.equal(result.comparison.additionalBenefitCents, result.scenario.total.savingCents - result.current.total.savingCents);
});

test('the recorded part is read by a worker without write access, once per evidence state', async t => {
  const cycle = run(t, { hours: 3, file: true }), count = cycle.tracker.active().observationCount;
  const reader = new CycleRecordReader(cycle.store); t.after(() => reader.close());
  const request = { id: cycle.id, count, fireplaceEvents: [] }, before = cycle.store.checkpoint();
  const first = reader.read(request);
  assert.equal(reader.read({ ...request }), first);
  assert.deepEqual(await first, structuredClone(cycle.read()));
  assert.deepEqual(cycle.store.checkpoint(), before);
  assert.equal(await reader.read(null), null);
  assert.deepEqual(await reader.read({ ...request, count: count + 1 }), { id: cycle.id, unavailableReason: 'recorded-part-unavailable' });
});

test('heat still missing when recovery ends is priced when Normal operation buys it, not at that moment', t => {
  const cycle = run(t, { hours: 24, roomError: -.1, duty: at => at < START + 4 * HOUR ? 0 : 1 }), record = cycle.read();
  assert.ok(record.recovery, 'The fixture must recover');
  assert.equal(record.ahead[0].start, record.recovery.at);
  assert.ok(record.ahead.every((row, i, rows) => !i || row.start === rows[i - 1].end), 'Known prices follow without a hole');
  const priced = (ahead, price = 40) => recordedCycleSaving({ ...record, ahead: ahead && record.ahead.map(row => ({ ...row, price: ahead })), priceCents: price }).savingCents;
  assert.equal(priced(10), priced(10, 5), 'Once later prices are known, the price at recovery is irrelevant');
  assert.ok(priced(10) >= priced(40), 'Missing heat bought cheaply later costs less');
  assert.equal(recordedCycleSaving({ ...record, ahead: [] }).savingCents, recordedCycleSaving({ ...record, ahead: undefined }).savingCents);
});
