import test from 'node:test';
import assert from 'node:assert/strict';
import { NightlyChargingBenchmark, firstNightStart } from '../src/app/nightly-charging-benchmark.js';
import { chartRange, getChartData } from '../src/app/chart-data.js';
import { chargingTimingDisplay, timingExplanations } from '../chart/timing-model.js';
import { voltageStore } from './voltage-fixture.js';

const HOUR = 3_600_000, QUARTER = HOUR / 4, later = Date.parse('2026-12-01T00:00:00Z');
const near = (actual, expected) => assert(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
const select = (startDate, endDate = startDate) => chartRange({ startDate, endDate, now: later });
const day = select('2026-09-08'), evening = day.from - 12 * HOUR;
/** Hourly prices from a function of the hours since `from`. */
const hourly = (from, hours, price) => Array.from({ length: hours }, (_, hour) =>
  ({ start: from + hour * HOUR, end: from + (hour + 1) * HOUR, totalCtPerKwh: price(hour) }));
const run = (range, prices, sessions, now = later) => {
  const benchmark = new NightlyChargingBenchmark(range, now, prices);
  for (const [name, start, end, kwh] of sessions) benchmark.addEnergy(name, start, end, kwh, { key: 'recorded' });
  return benchmark.result();
};

test('both baselines price the same electricity over the same noon-to-noon night', () => {
  // Price equals hours since noon: 00:00 is hour 12 and the night averages 11.5 c.
  const result = run(day, hourly(evening, 36, hour => hour), [
    ['charger1', evening + 8 * HOUR, evening + 9 * HOUR, 10], // 20:00
    ['charger1', evening + 15 * HOUR, evening + 16 * HOUR, 10], // 03:00 after a pause
    ['charger2', evening + 13 * HOUR, evening + 14 * HOUR, 2],
  ]);
  const { charger1, charger2, charger } = result;
  near(charger1.actualCostEuro, (10 * 8 + 10 * 15) / 100);
  near(charger1.uniformCostEuro, 20 * 11.5 / 100); near(charger1.value, 0);
  near(charger1.midnightStart.costEuro, (10 * 12 + 10 * 13) / 100); near(charger1.midnightStart.value, 0.2);
  near(charger2.value, -0.03); near(charger2.midnightStart.value, -0.02);
  near(charger.energyKwh, 22); near(charger.value, -0.03); near(charger.midnightStart.value, 0.18);
  near(charger.midnightStart.value, charger.midnightStart.costEuro - charger.actualCostEuro);
  assert.equal(charger.coverageDetails.elapsedMs, 48 * HOUR);
  assert.deepEqual(charger1.period, { from: evening, to: evening + 24 * HOUR });
  assert.equal(charger1.coverageDetails.from, evening); assert.equal(charger1.coverageDetails.to, evening + 24 * HOUR);
});

test('long low-power periods cannot postpone the midnight baseline into expensive hours', () => {
  // 00:00-06:00 is cheap. Charging really started at 00:00 after ten idle-like hours.
  const prices = hourly(evening, 36, hour => hour >= 12 && hour < 18 ? 5 : 20);
  const main = ['charger1', day.from, day.from + 4 * HOUR, 44];
  assert.equal(run(day, prices, [main]).charger1.midnightStart.value, 0);
  const trickle = run(day, prices, [['charger1', day.from - 10 * HOUR, day.from, 2], main]).charger1;
  near(trickle.midnightStart.costEuro, 46 * 0.05);
  near(trickle.midnightStart.value, -2 * 0.15);
});

test('randomized nights match an independent quarter-hour calculation', () => {
  let seed = 7; const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  const range = select('2026-10-23', '2026-10-27'), start = firstNightStart(range), slots = (range.to - start) / QUARTER;
  const DAYS = ['2026-10-23', '2026-10-24', '2026-10-25', '2026-10-26', '2026-10-27'].map(date => select(date));
  for (let round = 0; round < 20; round++) {
    const price = Array.from({ length: slots }, () => random() * 40 - 8);
    const power = { charger1: [], charger2: [] };
    for (const name of Object.keys(power)) for (let slot = 0; slot < slots; slot++)
      power[name][slot] = random() < 0.25 ? Math.round(random() * 110) / 10 : 0;
    const result = run(range, price.map((totalCtPerKwh, slot) => ({ start: start + slot * QUARTER, end: start + (slot + 1) * QUARTER, totalCtPerKwh })),
      Object.entries(power).flatMap(([name, kw]) => kw.map((value, slot) => [name, start + slot * QUARTER, start + (slot + 1) * QUARTER, value / 4])));
    const total = { energy: 0, actual: 0, average: 0, midnight: 0 };
    for (const name of Object.keys(power)) {
      const own = { energy: 0, actual: 0, average: 0, midnight: 0 };
      for (const date of DAYS) {
        const from = (firstNightStart(date) - start) / QUARTER, midnight = (date.from - start) / QUARTER;
        const to = (firstNightStart({ from: date.to }) - start) / QUARTER;
        let energy = 0, weighted = 0, sum = 0;
        for (let slot = from; slot < to; slot++) {
          sum += price[slot];
          const kw = power[name][slot]; if (kw <= 0.1) continue;
          energy += kw / 4; weighted += kw * kw / 4; own.actual += kw / 4 * price[slot] / 100;
        }
        own.energy += energy; own.average += energy * sum / (to - from) / 100;
        const kw = weighted / energy;
        for (let left = energy, slot = midnight; left > 1e-12; slot++) { const kwh = Math.min(left, kw / 4); own.midnight += kwh * price[slot] / 100; left -= kwh; }
      }
      near(result[name].energyKwh, own.energy); near(result[name].actualCostEuro, own.actual);
      near(result[name].uniformCostEuro, own.average); near(result[name].midnightStart.costEuro, own.midnight);
      for (const key of Object.keys(total)) total[key] += own[key];
    }
    near(result.charger.value, total.average - total.actual); near(result.charger.midnightStart.value, total.midnight - total.actual);
  }
});

test('a session across noon splits between nights, each using its nearest midnight', () => {
  const range = select('2026-09-08', '2026-09-09'), session = [['charger1', day.from + 11 * HOUR, day.from + 13 * HOUR, 2]];
  const prices = hourly(evening, 60, hour => hour === 12 ? 1 : hour === 36 ? 5 : 10);
  near(run(range, prices, session).charger1.midnightStart.costEuro, (1 + 5) / 100);
  const alone = run(day, prices, session).charger1;
  near(alone.energyKwh, 1); near(alone.midnightStart.costEuro, 1 / 100);
});

test('an entire noon-to-noon night fits before the next midnight on clock-change days', () => {
  for (const [date, hours] of [['2026-03-29', 23], ['2026-09-08', 24], ['2026-10-25', 25]]) {
    const range = select(date), start = firstNightStart(range);
    assert.equal(range.to - range.from, hours * HOUR);
    const prices = hourly(start, (range.to - start) / HOUR, hour => start + hour * HOUR >= range.from ? 20 : 10);
    const result = run(range, prices, [['charger1', start, start + hours * HOUR, hours]]).charger1;
    near(result.energyKwh, hours); near(result.midnightStart.costEuro, hours * 0.2);
    near(result.actualCostEuro, 12 * 0.1 + (hours - 12) * 0.2);
    assert.equal(result.value, 0, 'Uniform charging costs exactly the average'); assert.equal(result.provisional, false);
  }
  assert.equal(firstNightStart(select('2026-03-30')), Date.parse('2026-03-29T12:00:00+03:00'));
});

test('a night without complete prices leaves both comparisons together', () => {
  const range = select('2026-09-08', '2026-09-09'), prices = hourly(evening, 60, () => 10);
  const sessions = [['charger1', evening + 8 * HOUR, evening + 10 * HOUR, 2], ['charger1', evening + 45 * HOUR, evening + 46 * HOUR, 3]];
  for (const missing of [9, 13, 20]) {
    const result = run(range, prices.filter((_, hour) => hour !== missing), sessions).charger1;
    near(result.energyKwh, 3); assert.equal(result.value, 0); assert.equal(result.midnightStart.value, 0);
    assert.equal(result.provisional, true); assert.equal(result.coverageDetails.incompletePriceMs, 2 * HOUR);
    assert.equal(result.evidence.sources[0].durationMs, HOUR);
  }
  const none = run(range, [], sessions).charger;
  for (const value of [none.value, none.uniformCostEuro, none.midnightStart.value, none.midnightStart.costEuro]) assert.equal(value, null);
});

test('flat, negative and assumed prices keep exact zero, direction and qualification', () => {
  for (const price of [20, -12, 0]) for (const minutes of [1, 15, 60]) {
    const sessions = Array.from({ length: 300 / minutes }, (_, index) =>
      ['charger1', evening + 8 * HOUR + index * minutes * 60_000, evening + 8 * HOUR + (index + 1) * minutes * 60_000, 3.08 * minutes / 60]);
    const result = run(day, hourly(evening, 36, () => price), sessions).charger;
    assert.equal(result.value, 0); assert.equal(result.midnightStart.value, 0);
  }
  const prices = hourly(evening, 36, hour => hour === 12 ? -5 : 10).map((row, hour) => ({ ...row, assumedPrice: hour === 12 }));
  const result = run(day, prices, [['charger1', evening + 8 * HOUR, evening + 9 * HOUR, 2]]).charger1;
  near(result.midnightStart.value, -0.3); assert.equal(result.assumedPrices, true); assert.equal(result.priceAssumptions.share, 1);
});

test('a night in progress reports its own progress and completes at noon', () => {
  const prices = hourly(evening, 36, hour => hour), session = [['charger1', evening + 9 * HOUR, evening + 12 * HOUR, 3]];
  const now = day.from - HOUR, timingBenefit = run(day, prices, session, now);
  near(timingBenefit.charger1.energyKwh, 2); near(timingBenefit.charger1.midnightStart.costEuro, (12 + 13) / 100);
  for (const baseline of ['average', 'midnight']) {
    const display = chargingTimingDisplay({ now, range: day, timingBenefit }, 'charger1', baseline);
    assert.equal(display.periodLabel, 'Period in progress');
    assert.match(display.calculationPeriod, /7 Sept 2026, 12:00.*7 Sept 2026, 23:00/);
  }
  const afternoon = day.from + 20 * HOUR;
  assert.equal(chargingTimingDisplay({ now: afternoon, range: day, timingBenefit: run(day, prices, session, afternoon) }, 'charger1').periodLabel, 'Partial data');
});

test('summary reads the preceding evening for charging while other results keep the selected dates', () => {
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
    const charger = result.timingBenefit.charger1, kw = (6 * 6 + 3 * 3) / 9;
    near(charger.energyKwh, 9); near(charger.actualCostEuro, (6 * 20 + 3 * 26) / 100);
    near(charger.uniformCostEuro, 9 * 23.5 / 100);
    near(charger.midnightStart.costEuro, (kw * 24 + (9 - kw) * 25) / 100);
    assert.equal(result.timingBenefit.heatPump.coverageDetails.from, day.from, 'Heating keeps its calendar dates');
    assert.equal(result.range.from, day.from);
  } finally { store.close(); }
});

test('both choices show equal electricity, recorded cost, coverage and period, with their own baseline wording', () => {
  const timingBenefit = run(day, hourly(evening, 36, hour => hour), [['charger1', evening + 8 * HOUR, evening + 9 * HOUR, 10]]);
  const payload = { now: later, range: day, timingBenefit };
  const [average, midnight] = ['average', 'midnight'].map(baseline => chargingTimingDisplay(payload, 'total', baseline));
  assert.equal(average.comparisonLabel, 'Difference from average price'); assert.equal(average.amount, '€0.35');
  assert.equal(midnight.comparisonLabel, 'Difference from midnight start'); assert.equal(midnight.amount, '€0.40');
  assert.deepEqual(average.reconciliation.map(row => row.label), ['Included electricity', 'Cost at noon-to-noon average prices', 'Cost at recorded times', 'Timing difference']);
  assert.deepEqual(midnight.reconciliation.map(row => row.label), ['Included electricity', 'Cost with a midnight start', 'Cost at recorded times', 'Timing difference']);
  for (const row of [0, 2]) assert.deepEqual(average.reconciliation[row], midnight.reconciliation[row]);
  for (const key of ['coverageLabel', 'calculationPeriod', 'sources', 'qualification', 'periodLabel', 'energyExplanation', 'coverageExplanation'])
    assert.deepEqual(average[key], midnight[key], key);
  assert.match(average.breakdown[1], /Charger 1: €0.35/); assert.match(midnight.breakdown[1], /Charger 1: €0.40/);
  assert.match(average.qualification, /Charger 2 unavailable/);
  assert.doesNotMatch(JSON.stringify([average, midnight, timingExplanations.charging]), /daily|full.day|each day/i);
  for (const baseline of ['average', 'midnight']) assert.equal(chargingTimingDisplay({ now: later, range: day }, 'total', baseline).available, false);
  assert.throws(() => chargingTimingDisplay(payload, 'total', 'daily'), /Average price or Midnight start/);
});
