import moment from 'moment-timezone';
import { timingEvidenceSource } from './timing-evidence.js';
import { CHARGING_MIN_POWER_KW, PowerIntervals, chargingPower, combineChargers, normalizeTimingDifference } from './daily-timing-benchmark.js';

const CHART_TIME_ZONE = 'Europe/Helsinki', HOUR = 3_600_000;
const CHARGERS = ['charger1', 'charger2'];

/** The first selected date's night starts at noon on the preceding day. */
export const firstNightStart = range => moment.tz(range.from, CHART_TIME_ZONE).subtract(1, 'day').hour(12).valueOf();

/** Compare recorded charging with the same charging started at midnight.
 * A night runs from Finnish noon to noon and belongs to the date it ends on, so
 * every interval is compared with its nearest midnight. Each charger's recorded
 * intervals run again from 00:00 in their original order and at their original
 * power, without pauses. At most one noon-to-noon period fits before the next
 * midnight, including on clock-change days, so baselines never overlap. A night
 * missing any price it needs is left out whole: both costs cover equal energy. */
export class MidnightChargingBenchmark extends PowerIntervals {
  constructor(range, now, prices = []) {
    super(CHARGERS);
    this.prices = prices.filter(row => Number.isFinite(row.totalCtPerKwh)).sort((a, b) => a.start - b.start);
    this.nights = [];
    for (let day = moment.tz(range.from, CHART_TIME_ZONE).startOf('day'); day.valueOf() < range.to; day.add(1, 'day'))
      this.nights.push({ start: firstNightStart({ from: day.valueOf() }), midnight: day.valueOf(), end: day.clone().hour(12).valueOf() });
    this.from = this.nights[0].start; this.to = this.nights.at(-1).end;
    this.now = Math.min(now, this.to);
    this.details = Object.fromEntries(CHARGERS.map(name => [name,
      { powerMs: 0, chargingMs: 0, idleMs: 0, firstPowerAt: null, lastPowerAt: null, nights: new Map() }]));
  }
  priced(from, to) {
    const result = { coveredMs: 0, weighted: 0, absolute: 0, terms: 0, assumed: false };
    let low = 0, high = this.prices.length;
    while (low < high) { const mid = (low + high) >>> 1; if (this.prices[mid].end <= from) low = mid + 1; else high = mid; }
    for (; low < this.prices.length && this.prices[low].start < to; low++) {
      const price = this.prices[low], duration = Math.min(to, price.end) - Math.max(from, price.start);
      result.coveredMs += duration; result.weighted += duration * price.totalCtPerKwh;
      result.absolute += duration * Math.abs(price.totalCtPerKwh); result.terms++;
      result.assumed ||= price.assumedPrice === true;
    }
    return result;
  }
  interval(name, previous, from, to) {
    const start = Math.max(from, this.from), end = Math.min(to, this.now);
    if (end <= start) return;
    const details = this.details[name], evidence = previous.evidence ?? {};
    const firstAt = evidence.intervalStart ?? previous.at, lastAt = evidence.intervalEnd ?? previous.at;
    details.powerMs += end - start;
    // Standby readings establish known history without entering the comparison.
    if (!chargingPower(previous.kw)) { details.idleMs += end - start; return; }
    details.chargingMs += end - start;
    details.firstPowerAt = Math.min(details.firstPowerAt ?? firstAt, firstAt);
    details.lastPowerAt = Math.max(details.lastPowerAt ?? lastAt, lastAt);
    let low = 0, high = this.nights.length;
    while (low < high) { const mid = (low + high) >>> 1; if (this.nights[mid].end <= start) low = mid + 1; else high = mid; }
    for (let a = start; a < end; low++) {
      const night = this.nights[low], until = Math.min(end, night.end), duration = until - a;
      if (!details.nights.has(night)) details.nights.set(night, { complete: true, chargedMs: 0, energy: 0, cost: 0, baseline: 0,
        absolute: 0, terms: 0, energyBases: new Set(), timeBases: new Set(), sources: new Map(), assumedMs: 0, assumedFrom: null, assumedTo: null });
      const total = details.nights.get(night);
      const actual = this.priced(a, until);
      const baselineAt = night.midnight + total.chargedMs, baseline = this.priced(baselineAt, baselineAt + duration);
      total.chargedMs += duration;
      if (actual.coveredMs !== duration || baseline.coveredMs !== duration) total.complete = false;
      const energy = previous.kw * duration / HOUR, euro = previous.kw / HOUR / 100;
      total.energy += energy; total.cost += actual.weighted * euro; total.baseline += baseline.weighted * euro;
      total.absolute += (actual.absolute + baseline.absolute) * euro; total.terms += actual.terms + baseline.terms;
      total.energyBases.add(evidence.energyBasis ?? 'power-snapshots'); total.timeBases.add(evidence.timeBasis ?? 'power-sample-time');
      const key = timingEvidenceSource(evidence.key);
      addSource(total.sources, { key, durationMs: duration, energyKwh: energy, firstAt, lastAt });
      if (actual.assumed || baseline.assumed) {
        total.assumedMs += duration;
        total.assumedFrom = Math.min(total.assumedFrom ?? a, a); total.assumedTo = Math.max(total.assumedTo ?? until, until);
      }
      a = until;
    }
  }
  result() {
    for (const name of CHARGERS) this.add(name, this.now, null);
    const elapsedMs = Math.max(0, this.now - this.from);
    const chargers = Object.fromEntries(CHARGERS.map(name => {
      const details = this.details[name], nights = [...details.nights.values()].filter(night => night.complete);
      const sum = key => nights.reduce((total, night) => total + night[key], 0);
      const includedMs = sum('chargedMs'), share = ms => includedMs ? ms / includedMs : 0;
      const missingPowerMs = Math.max(0, elapsedMs - details.powerMs), incompletePriceMs = details.chargingMs - includedMs;
      const basis = (key, mixed, fallback) => {
        const values = new Set(nights.flatMap(night => [...night[key]]));
        return values.size > 1 ? mixed : [...values][0] ?? fallback;
      };
      const sources = new Map();
      for (const night of nights) for (const source of night.sources.values()) addSource(sources, source);
      const assumed = nights.filter(night => night.assumedMs > 0), assumedMs = sum('assumedMs');
      return [name, { scope: name, baseline: 'midnight-start',
        value: includedMs ? normalizeTimingDifference(sum('baseline') - sum('cost'), sum('absolute'), sum('terms') + nights.length) : null,
        energyKwh: includedMs ? sum('energy') : null, actualCostEuro: includedMs ? sum('cost') : null,
        midnightCostEuro: includedMs ? sum('baseline') : null,
        assumedPrices: assumedMs > 0, coverage: elapsedMs ? includedMs / elapsedMs : 0,
        provisional: this.now < this.to || missingPowerMs > 0 || incompletePriceMs > 0,
        coverageDetails: { elapsedMs, includedMs, coverageBasis: 'elapsed-time', powerMs: details.powerMs, missingPowerMs, incompletePriceMs,
          chargingMs: details.chargingMs, idleMs: details.idleMs, minimumPowerKw: CHARGING_MIN_POWER_KW,
          from: this.from, to: Math.max(this.from, this.now), periodTo: this.to,
          firstPowerAt: details.firstPowerAt, lastPowerAt: details.lastPowerAt },
        evidence: { basis: 'included-time', energyBasis: basis('energyBases', 'recorded-and-legacy', 'recorded-intervals'),
          timeBasis: basis('timeBases', 'mixed-recorded-time', 'recorded-interval-time'),
          sources: [...sources.values()].map(source => ({ ...source, share: share(source.durationMs) })) },
        priceAssumptions: { durationMs: assumedMs, share: share(assumedMs), timeBasis: 'included-period',
          firstAt: assumed.length ? Math.min(...assumed.map(night => night.assumedFrom)) : null,
          lastAt: assumed.length ? Math.max(...assumed.map(night => night.assumedTo)) : null },
        basis: 'Physical charger electricity retains its recorded meter or estimate basis',
        explanation: 'Recorded charging at its actual times versus the same charging started at 00:00 in the same noon-to-noon night. Timing comparison, not proven controller savings.' }];
    }));
    return { ...chargers, charger: combineChargers([chargers.charger1, chargers.charger2], 'midnightCostEuro') };
  }
}

function addSource(sources, added) {
  const source = sources.get(added.key);
  if (!source) { sources.set(added.key, { ...added }); return; }
  source.durationMs += added.durationMs; source.energyKwh += added.energyKwh;
  source.firstAt = Math.min(source.firstAt, added.firstAt); source.lastAt = Math.max(source.lastAt, added.lastAt);
}
