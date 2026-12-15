import moment from 'moment-timezone';
import { DailyTimingBenchmark, normalizeTimingDifference } from './daily-timing-benchmark.js';

const CHART_TIME_ZONE = 'Europe/Helsinki', HOUR = 3_600_000;
const CHARGERS = ['charger1', 'charger2'];
const noon = day => day.clone().hour(12).valueOf();

/** The first selected date's night starts at noon on the preceding day. */
export const firstNightStart = range => noon(moment.tz(range.from, CHART_TIME_ZONE).subtract(1, 'day'));

function chargingNights(range) {
  const nights = [];
  for (let day = moment.tz(range.from, CHART_TIME_ZONE).startOf('day'); day.valueOf() < range.to; day.add(1, 'day'))
    nights.push({ start: noon(day.clone().subtract(1, 'day')), end: noon(day), midnight: day.valueOf(),
      pricedTo: day.clone().add(1, 'day').valueOf() });
  return nights;
}

/** Compare recorded charging with two baselines over the same electricity.
 * A night runs from Finnish noon to noon and belongs to the date it ends on, so
 * every interval is compared with its nearest midnight. Both baselines include
 * the same nights: those with complete prices from that noon to the date's end.
 *
 * The average baseline prices the energy at the night's duration-weighted
 * average. The midnight baseline delivers it continuously from 00:00 at the
 * night's energy-weighted mean charging power. Weighting by energy keeps long
 * low-power periods from delaying the bulk of the charge into later hours. That
 * delivery never lasts longer than the recorded charging, so it ends before the
 * next midnight, including on clock-change days. */
export class NightlyChargingBenchmark extends DailyTimingBenchmark {
  constructor(range, now, prices = []) {
    const nights = chargingNights(range);
    super({ from: nights[0].start, to: nights.at(-1).end }, now, prices, {}, nights);
  }
  midnightStart(name) {
    let cost = 0, actual = 0, magnitude = 0, terms = 0;
    for (const night of this.days) {
      const { energy, powerEnergy, cost: recorded, absoluteCost, terms: recordedTerms } = night[name];
      if (!(energy > 0)) continue;
      const kw = powerEnergy / energy, from = night.midnight, to = Math.min(night.pricedTo, from + energy / kw * HOUR);
      let low = 0, high = this.prices.length;
      while (low < high) { const mid = (low + high) >>> 1; if (this.prices[mid].end <= from) low = mid + 1; else high = mid; }
      for (; low < this.prices.length && this.prices[low].start < to; low++) {
        const price = this.prices[low], kwh = kw * (Math.min(to, price.end) - Math.max(from, price.start)) / HOUR;
        cost += kwh * price.totalCtPerKwh / 100; magnitude += kwh * Math.abs(price.totalCtPerKwh) / 100; terms++;
      }
      actual += recorded; magnitude += absoluteCost; terms += recordedTerms + 1;
    }
    return terms ? { costEuro: cost, value: normalizeTimingDifference(cost - actual, magnitude, terms) } : { costEuro: null, value: null };
  }
  result() {
    const result = super.result(), period = { from: this.range.from, to: this.range.to };
    const parts = CHARGERS.map(name => this.midnightStart(name)), included = parts.filter(part => part.costEuro !== null);
    const sum = key => included.length ? included.reduce((total, part) => total + part[key], 0) : null;
    const total = { costEuro: sum('costEuro'), value: sum('value') };
    return Object.fromEntries([...CHARGERS.map((name, index) => [name, parts[index]]), ['charger', total]]
      .map(([name, midnightStart]) => [name, { ...result[name], period, midnightStart,
        explanation: 'Recorded charging at its actual times versus the same energy at each noon-to-noon night’s average all-in price, or started at 00:00 in that night. Timing comparison, not proven controller savings.' }]));
  }
}
