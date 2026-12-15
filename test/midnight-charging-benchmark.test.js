import test from 'node:test';
import assert from 'node:assert/strict';
import { MidnightChargingBenchmark, firstNightStart } from '../src/app/midnight-charging-benchmark.js';
import { DailyTimingBenchmark, chartRange, getChartData } from '../src/app/chart-data.js';
import { chargingTimingDisplay } from '../chart/timing-model.js';
import { voltageStore } from './voltage-fixture.js';

const HOUR = 3_600_000, later = Date.parse('2026-12-01T00:00:00Z');
const near = (actual, expected) => assert(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
const at = text => Date.parse(text);
const select = (startDate, endDate = startDate) => chartRange({ startDate, endDate, now: later });
const day = select('2026-09-08'), evening = day.from - 12 * HOUR;
/** Hourly prices from a function of the hours since `from`. */
const hourly = (from, hours, price) => Array.from({ length: hours }, (_, hour) =>
  ({ start: from + hour * HOUR, end: from + (hour + 1) * HOUR, totalCtPerKwh: price(hour) }));
const run = (range, prices, sessions, now = later) => {
  const benchmark = new MidnightChargingBenchmark(range, now, prices);
  for (const [name, start, end, kwh, evidence] of sessions) benchmark.addEnergy(name, start, end, kwh, { key: 'recorded', ...evidence });
  return benchmark.result();
};

test('recorded charging is repriced from midnight without pauses at its own energy and power', () => {
  // Price equals hours since noon: 00:00 is hour 12.
  const result = run(day, hourly(evening, 36, hour => hour), [
    ['charger1', evening + 8 * HOUR, evening + 9 * HOUR, 10], // 20:00, 8 c
    ['charger1', evening + 15 * HOUR, evening + 17 * HOUR, 4], // 03:00 after a pause, 15-16 c
    ['charger2', evening + 13 * HOUR, evening + 14 * HOUR, 2], // independent 00:00 start
  ]);
  near(result.charger1.actualCostEuro, (10 * 8 + 2 * 15 + 2 * 16) / 100);
  near(result.charger1.midnightCostEuro, (10 * 12 + 2 * 13 + 2 * 14) / 100);
  near(result.charger1.value, (174 - 142) / 100);
  near(result.charger2.value, -2 / 100);
  near(result.charger.value, 30 / 100); near(result.charger.energyKwh, 16);
  assert.equal(result.charger.coverageDetails.elapsedMs, 48 * HOUR);
  assert.equal(result.charger1.coverageDetails.from, evening);
  assert.equal(result.charger1.coverageDetails.to, evening + 24 * HOUR);
});

test('a midday session splits at noon, each part using its nearest midnight', () => {
  const range = select('2026-09-08', '2026-09-09'), session = [['charger1', day.from + 11 * HOUR, day.from + 13 * HOUR, 2]];
  const prices = hourly(evening, 60, hour => hour === 12 ? 1 : hour === 36 ? 5 : 10);
  near(run(range, prices, session).charger1.midnightCostEuro, (1 + 5) / 100);
  // Selected alone, the first date holds only the part before noon.
  const alone = run(day, prices, session).charger1;
  near(alone.energyKwh, 1); near(alone.midnightCostEuro, 1 / 100);
});

test('an entire noon-to-noon night fits before the next midnight on clock-change days', () => {
  for (const [date, hours] of [['2026-03-29', 23], ['2026-09-08', 24], ['2026-10-25', 25]]) {
    const range = select(date), start = firstNightStart(range);
    assert.equal(range.to - range.from, hours * HOUR);
    const prices = hourly(start, (range.to - start) / HOUR, hour => start + hour * HOUR >= range.from ? 20 : 10);
    const result = run(range, prices, [['charger1', start, start + hours * HOUR, hours]]).charger1;
    near(result.energyKwh, hours); near(result.midnightCostEuro, hours * 0.2);
    near(result.actualCostEuro, 12 * 0.1 + (hours - 12) * 0.2);
    assert.equal(result.provisional, false);
  }
  assert.equal(firstNightStart(select('2026-03-30')), at('2026-03-29T12:00:00+03:00'));
});

test('a night missing a recorded or midnight-start price is excluded whole', () => {
  const range = select('2026-09-08', '2026-09-09'), prices = hourly(evening, 60, () => 10);
  const sessions = [['charger1', evening + 8 * HOUR, evening + 10 * HOUR, 2], ['charger1', evening + 32 * HOUR, evening + 33 * HOUR, 3]];
  for (const missing of [9, 13]) {
    const result = run(range, prices.filter((_, hour) => hour !== missing), sessions).charger1;
    near(result.energyKwh, 3); near(result.value, 0); assert.equal(result.provisional, true);
    assert.equal(result.coverageDetails.incompletePriceMs, 2 * HOUR);
    assert.equal(result.evidence.sources[0].durationMs, HOUR);
  }
  // Unlike the daily average, an unused missing hour does not matter.
  assert.equal(run(range, prices.filter((_, hour) => hour !== 20), sessions).charger1.coverageDetails.incompletePriceMs, 0);
  const none = run(range, [], sessions);
  assert.equal(none.charger.value, null); assert.equal(none.charger.midnightCostEuro, null);
});

test('negative prices, idle power, assumed rates and equal timing keep their meaning', () => {
  const prices = hourly(evening, 36, hour => hour === 12 ? -5 : 10).map((row, hour) => ({ ...row, assumedPrice: hour === 12 }));
  const result = run(day, prices, [['charger1', evening + 2 * HOUR, evening + 3 * HOUR, 0.1], ['charger1', evening + 8 * HOUR, evening + 9 * HOUR, 2]]).charger1;
  near(result.value, -0.3); near(result.energyKwh, 2);
  assert.equal(result.coverageDetails.idleMs, HOUR); assert.equal(result.coverageDetails.missingPowerMs, 22 * HOUR);
  assert.equal(result.assumedPrices, true); assert.equal(result.priceAssumptions.share, 1);
  assert.equal(run(day, prices, [['charger1', day.from, day.from + 3 * HOUR, 7]]).charger1.value, 0);
});

test('an unfinished night uses known later prices and reports its own progress', () => {
  const now = day.from - HOUR, prices = hourly(evening, 36, hour => hour);
  const result = run(day, prices, [['charger1', evening + 9 * HOUR, evening + 12 * HOUR, 3]], now);
  near(result.charger1.energyKwh, 2); near(result.charger1.midnightCostEuro, (12 + 13) / 100);
  const payload = { now, range: day, chargingMidnightBenefit: result };
  const display = chargingTimingDisplay(payload, 'charger1', 'midnight');
  assert.equal(display.periodLabel, 'Period in progress');
  assert.match(display.calculationPeriod, /7 Sept 2026, 12:00.*7 Sept 2026, 23:00/);
  // After noon the selected night is complete even though its date is not.
  const complete = run(day, prices, [['charger1', evening + 9 * HOUR, evening + 12 * HOUR, 3]], day.from + 20 * HOUR);
  assert.equal(chargingTimingDisplay({ now: day.from + 20 * HOUR, range: day, chargingMidnightBenefit: complete }, 'charger1', 'midnight').periodLabel, 'Partial data');
});

test('summary reads the preceding evening without changing the calendar-day comparison', () => {
  const store = voltageStore();
  try {
    const interval = (start, end, kwh) => store.transaction(() => { for (const phase of [1, 2, 3])
      store.observation({ source: 'easee', device: 'invented-ev1', signal: `ev1_energy_l${phase}`, value: kwh / 3, unit: 'kWh',
        sourceTime: end, receivedAt: end, quality: ['estimated'], raw: { intervalStart: start, intervalEnd: end, durationMs: end - start, basis: 'integrated-power-phase-allocation' } }); });
    interval(evening + 8 * HOUR, evening + 9 * HOUR, 6); // 20:00 the day before
    interval(day.from + 2 * HOUR, day.from + 3 * HOUR, 3);
    interval(day.from + 20 * HOUR, day.from + 21 * HOUR, 5); // belongs to the next night
    const now = day.to + HOUR, spot = hourly(day.from - 24 * HOUR, 48, hour => hour);
    const market = { fetchedAt: day.from, intervals: spot.map(row => ({ start: row.start, end: row.end, spotCtPerKwh: row.totalCtPerKwh, unit: 'c/kWh', vatIncluded: false })) };
    const contract = { periods: [{ from: day.from - 48 * HOUR, marginCtPerKwh: 0, taxCtPerKwh: 0, vatRate: 0, tariff: 'day-night',
      transferRates: { vatIncluded: false, dayCtPerKwh: 0, nightCtPerKwh: 0, winterDayCtPerKwh: 0, otherCtPerKwh: 0 } }] };
    const result = getChartData({ store, now, input: 'providers', view: 'power', summaryOnly: true, startDate: '2026-09-08', endDate: '2026-09-08', contract, market });
    near(result.timingBenefit.charger1.energyKwh, 8);
    const midnight = result.chargingMidnightBenefit.charger1;
    near(midnight.energyKwh, 9); near(midnight.actualCostEuro, (6 * 20 + 3 * 26) / 100);
    near(midnight.midnightCostEuro, (6 * 24 + 3 * 25) / 100);
    assert.equal(result.range.from, day.from);
  } finally { store.close(); }
});

test('both charging comparisons agree on included energy for the same overnight charging', () => {
  const prices = hourly(evening, 36, hour => hour % 7), daily = new DailyTimingBenchmark(day, later, prices), nightly = new MidnightChargingBenchmark(day, later, prices);
  for (const benchmark of [daily, nightly]) {
    benchmark.add('charger1', day.from + HOUR, 7, { key: 'currents' });
    benchmark.add('charger1', day.from + 3 * HOUR, 0, { key: 'currents' }); // a sample holds for 30 minutes
  }
  const [a, b] = [daily.result().charger1, nightly.result().charger1];
  near(a.energyKwh, 3.5); near(b.energyKwh, a.energyKwh); near(b.actualCostEuro, a.actualCostEuro);
  assert.deepEqual(b.evidence.sources, a.evidence.sources);
});

test('midnight wording never describes the daily-average baseline', () => {
  const result = run(day, hourly(evening, 36, hour => hour), [['charger1', evening + 8 * HOUR, evening + 9 * HOUR, 10]]);
  const payload = { now: later, range: day, chargingMidnightBenefit: result, timingBenefit: {} };
  const display = chargingTimingDisplay(payload, 'total', 'midnight');
  assert.equal(display.comparisonLabel, 'Difference from midnight start'); assert.equal(display.amount, '€0.40');
  assert.deepEqual(display.reconciliation.map(row => row.label), ['Included electricity', 'Cost from midnight start', 'Cost at recorded times', 'Timing difference']);
  assert.match(display.breakdown[1], /Charger 1: €0.40/); assert.match(display.qualification, /Charger 2 unavailable/);
  assert.doesNotMatch(JSON.stringify(display), /daily average|daily prices|full-day/i);
  assert.equal(chargingTimingDisplay({ ...payload, chargingMidnightBenefit: undefined }, 'total', 'midnight').available, false);
});
