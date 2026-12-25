import moment from 'moment-timezone';
import { timingEvidenceSource } from './timing-evidence.js';
const CHART_TIME_ZONE = 'Europe/Helsinki';
const HOUR = 3_600_000, CHARGING_MIN_POWER_KW = 0.1;
const DEVICES = ['heatPump', 'charger1', 'charger2'];
const charging = name => name === 'charger1' || name === 'charger2';

// Bound arithmetic residue in the cost subtraction using the monetary flows
// and accumulated terms, not a currency/display threshold. Absolute flows also
// cover cancellation between negative and positive tariffs. Real sub-cent
// differences remain signed when they exceed this floating-point error bound.
export function normalizeTimingDifference(value, magnitude, terms = 1) {
  const epsilon = Number.EPSILON * terms;
  const tolerance = 8 * epsilon / (1 - epsilon) * magnitude;
  return Math.abs(value) <= tolerance ? 0 : value;
}

const calendarDays = range => {
  const days = [];
  for (let day = moment.tz(range.from, CHART_TIME_ZONE).startOf('day'); day.valueOf() < range.to; day.add(1, 'day'))
    days.push({ start: day.valueOf(), end: day.clone().add(1, 'day').valueOf() });
  return days;
};

/** Integrate original power observations, never the chart's extrema envelope.
 * Missing intervals stay missing. Each day's observed energy is compared with
 * that entire Finnish day's duration-weighted marginal price, including DST.
 * Other contiguous `periods` replace the days; `pricedTo` can require complete
 * prices beyond a period's end without entering its average. */
export class DailyTimingBenchmark {
  constructor(range, now, prices = [], energyBases = {}, periods = calendarDays(range)) {
    this.range = range; this.now = Math.min(now, range.to); this.previous = new Map();
    this.details = Object.fromEntries(DEVICES.map(name => [name, {
      powerMs: 0, chargingMs: 0, idleMs: 0, firstPowerAt: null, lastPowerAt: null, sources: new Map(),
      energyBases: new Set(energyBases[name] ? [energyBases[name]] : []), timeBases: new Set(),
      auxiliaryAssumedMs: 0, auxiliaryUnknownMs: 0,
      priceAssumptions: { durationMs: 0, firstAt: null, lastAt: null, timeBasis: 'included-period' },
    }]));
    this.prices = prices.filter(row => Number.isFinite(row.totalCtPerKwh)).sort((a, b) => a.start - b.start);
    this.days = [];
    let priceIndex = 0;
    for (const period of periods) {
      const { start, end, pricedTo = end } = period;
      let covered = 0, priced = 0, weighted = 0, absoluteWeighted = 0, priceTerms = 0, assumedPrices = false;
      while (priceIndex < this.prices.length && this.prices[priceIndex].end <= start) priceIndex++;
      for (let index = priceIndex; index < this.prices.length; index++) {
        const price = this.prices[index];
        if (price.start >= pricedTo) break;
        priced += Math.max(0, Math.min(pricedTo, price.end) - Math.max(start, price.start));
        const duration = Math.max(0, Math.min(end, price.end) - Math.max(start, price.start));
        covered += duration; weighted += duration * price.totalCtPerKwh;
        absoluteWeighted += duration * Math.abs(price.totalCtPerKwh);
        if (duration > 0) priceTerms++;
        if (duration > 0 && price.assumedPrice) assumedPrices = true;
      }
      this.days.push({ ...period, average: priced === pricedTo - start ? weighted / covered : null,
        absoluteAverage: covered ? absoluteWeighted / covered : 0, priceTerms, assumedPrices,
        observedDuration: Math.max(0, Math.min(end, this.now) - Math.max(start, range.from)),
        ...Object.fromEntries(DEVICES.map(name => [name, { energy: 0, powerEnergy: 0, cost: 0, absoluteCost: 0, terms: 0, covered: 0 }])) });
    }
  }
  add(name, at, kw, evidence = {}) {
    if (!DEVICES.includes(name) || !Number.isFinite(at)) return;
    const previous = this.previous.get(name);
    if (previous && at >= previous.at && Number.isFinite(previous.kw) && previous.kw >= 0) {
      let start = Math.max(previous.at, this.range.from), end = Math.min(at, previous.at + 30 * 60_000, this.now);
      const details = this.details[name];
      const firstAt = previous.evidence?.intervalStart ?? previous.at;
      const lastAt = previous.evidence?.intervalEnd ?? previous.at;
      // Standby readings establish known history, but only actual charging
      // contributes to charger timing costs and included time.
      // Reconstructing kW from phase energy can round an exact 100 W upward.
      const includedPower = !charging(name) || previous.kw > CHARGING_MIN_POWER_KW + Number.EPSILON;
      if (end > start) {
        details.powerMs += end - start;
        if (charging(name)) details[includedPower ? 'chargingMs' : 'idleMs'] += end - start;
        if (includedPower) {
          details.firstPowerAt = Math.min(details.firstPowerAt ?? firstAt, firstAt);
          details.lastPowerAt = Math.max(details.lastPowerAt ?? lastAt, lastAt);
          details.energyBases.add(previous.evidence?.energyBasis ?? 'power-snapshots');
          details.timeBases.add(previous.evidence?.timeBasis ?? 'power-sample-time');
        }
      }
      // Binary lookup keeps long-range costs proportional to source observations.
      let lo = 0, hi = this.prices.length;
      while (lo < hi) { const mid = (lo + hi) >>> 1; if (this.prices[mid].end <= start) lo = mid + 1; else hi = mid; }
      for (let i = lo; includedPower && i < this.prices.length && this.prices[i].start < end; i++) {
        const price = this.prices[i];
        let a = Math.max(start, price.start), b = Math.min(end, price.end);
        while (a < b) {
          let low = 0, high = this.days.length;
          while (low < high) { const mid = (low + high) >>> 1; if (this.days[mid].end <= a) low = mid + 1; else high = mid; }
          const day = this.days[low]; if (!day) break;
          const until = Math.min(b, day.end), duration = until - a;
          if (day.average !== null) {
            const energy = previous.kw * duration / HOUR;
            day[name].energy += energy; day[name].powerEnergy += previous.kw * energy;
            day[name].cost += energy * price.totalCtPerKwh / 100; day[name].covered += duration;
            day[name].absoluteCost += energy * Math.abs(price.totalCtPerKwh) / 100; day[name].terms++;
            const key = timingEvidenceSource(previous.evidence?.key);
            if (!details.sources.has(key)) details.sources.set(key, { key, durationMs: 0, energyKwh: 0,
              firstAt, lastAt });
            const source = details.sources.get(key);
            source.durationMs += duration; source.energyKwh += energy;
            source.firstAt = Math.min(source.firstAt, firstAt); source.lastAt = Math.max(source.lastAt, lastAt);
            if (previous.evidence?.auxiliaryAssumed) details.auxiliaryAssumedMs += duration;
            if (previous.evidence?.auxiliaryUnknown) details.auxiliaryUnknownMs += duration;
            if (day.assumedPrices || price.assumedPrice) {
              details.priceAssumptions.durationMs += duration;
              details.priceAssumptions.firstAt = Math.min(details.priceAssumptions.firstAt ?? a, a);
              details.priceAssumptions.lastAt = Math.max(details.priceAssumptions.lastAt ?? until, until);
            }
          }
          a = until;
        }
      }
    }
    if (!previous || at >= previous.at) this.previous.set(name, { at, kw, evidence });
  }
  addEnergy(name, start, end, kwh, evidence = {}) {
    if (!Number.isFinite(kwh) || kwh < 0 || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
    // Reuse the exact tariff/day integration, without bridging gaps or applying
    // the legacy snapshot hold cap to a known recorded energy interval.
    const previous = this.previous.get(name), kw = kwh*HOUR/(end-start);
    const intervalEvidence = { ...evidence, intervalStart: start, intervalEnd: end,
      energyBasis: evidence.energyBasis ?? 'recorded-intervals', timeBasis: 'recorded-interval-time' };
    this.previous.delete(name);
    this.add(name,start,kw,intervalEvidence);
    for (let at=start;at<end;) { at=Math.min(end,at+30*60_000); this.add(name,at,at<end?kw:null,intervalEvidence); }
    if (previous) this.previous.set(name,previous); else this.previous.delete(name);
  }
  result() {
    for (const name of DEVICES) this.add(name, this.now, null);
    const result = Object.fromEntries(DEVICES.map(name => {
      const duration = this.days.reduce((sum, day) => sum + day.observedDuration, 0);
      const covered = this.days.reduce((sum, day) => sum + day[name].covered, 0);
      const energyKwh = this.days.reduce((sum, day) => sum + day[name].energy, 0);
      const actualCostEuro = this.days.reduce((sum, day) => sum + day[name].cost, 0);
      const uniformCostEuro = this.days.reduce((sum, day) => sum + day[name].energy * (day.average ?? 0) / 100, 0);
      const magnitude = this.days.reduce((sum, day) => sum + day[name].absoluteCost + day[name].energy * day.absoluteAverage / 100, 0);
      const terms = this.days.reduce((sum, day) => sum + day[name].terms + day.priceTerms + 1, 0);
      const details = this.details[name], share = ms => covered ? ms / covered : 0;
      const missingPowerMs = Math.max(0, duration - details.powerMs);
      const incompletePriceMs = Math.max(0, (charging(name) ? details.chargingMs : details.powerMs) - covered);
      const energyBasis = details.energyBases.size > 1 ? 'recorded-and-legacy'
        : [...details.energyBases][0] ?? 'power-snapshots';
      const timeBasis = details.timeBases.size > 1 ? 'mixed-recorded-time'
        : [...details.timeBases][0] ?? (energyBasis === 'reconstructed-equipment' ? 'recorded-interval-time' : 'power-sample-time');
      return [name, { value: covered ? normalizeTimingDifference(uniformCostEuro - actualCostEuro, magnitude, terms) : null, energyKwh: covered ? energyKwh : null,
        actualCostEuro: covered ? actualCostEuro : null, uniformCostEuro: covered ? uniformCostEuro : null,
        assumedPrices: this.days.some(day => day[name].covered > 0 && day.assumedPrices),
        coverage: duration ? Math.min(1, covered / duration) : 0,
        provisional: this.now < this.range.to || (charging(name)
          ? missingPowerMs > 0 || incompletePriceMs > 0 : covered < duration),
        coverageDetails: { elapsedMs: duration, includedMs: covered, coverageBasis: 'elapsed-time', powerMs: details.powerMs,
          missingPowerMs, incompletePriceMs,
          ...(charging(name) ? { chargingMs: details.chargingMs, idleMs: details.idleMs,
            minimumPowerKw: CHARGING_MIN_POWER_KW } : {}),
          from: this.range.from, to: Math.max(this.range.from, this.now),
          firstPowerAt: details.firstPowerAt, lastPowerAt: details.lastPowerAt },
        evidence: { basis: 'included-time', energyBasis, timeBasis,
          sources: [...details.sources.values()].map(source => ({ ...source, share: share(source.durationMs) })),
          auxiliaryAssumedMs: details.auxiliaryAssumedMs, auxiliaryAssumedShare: share(details.auxiliaryAssumedMs),
          auxiliaryUnknownMs: details.auxiliaryUnknownMs, auxiliaryUnknownShare: share(details.auxiliaryUnknownMs) },
        priceAssumptions: { ...details.priceAssumptions, share: share(details.priceAssumptions.durationMs) },
        scope: name,
        basis: charging(name) ? 'Physical charger electricity retains its recorded meter or estimate basis; permitted v0.7.5 Charger 1 imports use phase-current snapshots' : 'Reconstructed compressor and electric-heater electricity using recorded equipment states and dated nominal powers; no whole-property subtraction',
        explanation: 'Recorded energy at its actual times versus the same energy at each whole Finnish day’s average all-in price. Timing comparison, not proven controller savings.' }];
    }));
    const parts = [result.charger1,result.charger2], sum = path => parts.reduce((total, part) => total + (path(part) ?? 0),0);
    const includedMs = sum(part => part.coverageDetails.includedMs), elapsedMs = sum(part => part.coverageDetails.elapsedMs);
    const sourceTotals = new Map();
    for (const part of parts) for (const source of part.evidence.sources) {
      const prior = sourceTotals.get(source.key);
      sourceTotals.set(source.key, prior ? { ...source, durationMs: prior.durationMs + source.durationMs,
        energyKwh: prior.energyKwh + source.energyKwh, firstAt: Math.min(prior.firstAt,source.firstAt), lastAt: Math.max(prior.lastAt,source.lastAt) } : { ...source });
    }
    const minAt = values => values.filter(Number.isFinite).length ? Math.min(...values.filter(Number.isFinite)) : null;
    const maxAt = values => values.filter(Number.isFinite).length ? Math.max(...values.filter(Number.isFinite)) : null;
    const includedParts = parts.filter(part => part.coverageDetails.includedMs > 0);
    const energyBases = new Set(includedParts.map(part => part.evidence.energyBasis));
    const timeBases = new Set(includedParts.map(part => part.evidence.timeBasis));
    result.charger = { ...result.charger1, scope: 'charger1+charger2',
      ...Object.fromEntries(['value','energyKwh','actualCostEuro','uniformCostEuro'].map(key => [key,includedMs ? sum(part => part[key]) : null])),
      assumedPrices: parts.some(part => part.assumedPrices), provisional: parts.some(part => part.provisional),
      coverage: elapsedMs ? includedMs / elapsedMs : 0,
      coverageDetails: { ...result.charger1.coverageDetails, coverageBasis: 'charger-time',
        ...Object.fromEntries(['elapsedMs','includedMs','powerMs','missingPowerMs','incompletePriceMs','chargingMs','idleMs']
          .map(key => [key,sum(part => part.coverageDetails[key])])),
        firstPowerAt: minAt(parts.map(part => part.coverageDetails.firstPowerAt)),
        lastPowerAt: maxAt(parts.map(part => part.coverageDetails.lastPowerAt)) },
      evidence: { ...result.charger1.evidence, energyBasis: energyBases.size > 1 ? 'recorded-and-legacy' : [...energyBases][0] ?? 'recorded-intervals',
        timeBasis: timeBases.size > 1 ? 'mixed-recorded-time' : [...timeBases][0] ?? 'recorded-interval-time',
        sources: [...sourceTotals.values()].map(source => ({ ...source, share: includedMs ? source.durationMs / includedMs : 0 })) },
      priceAssumptions: { durationMs: sum(part => part.priceAssumptions.durationMs), timeBasis: 'included-charger-time',
        firstAt: minAt(parts.map(part => part.priceAssumptions.firstAt)), lastAt: maxAt(parts.map(part => part.priceAssumptions.lastAt)),
        share: includedMs ? sum(part => part.priceAssumptions.durationMs) / includedMs : 0 },
      basis: 'Combined timing for two distinct physical chargers. Coverage uses charger-time: one hour on both is two charger-hours.',
    };
    if (includedMs) result.charger.value = normalizeTimingDifference(result.charger.value,
      sum(part => Math.abs(part.actualCostEuro ?? 0) + Math.abs(part.uniformCostEuro ?? 0)), parts.length);
    return result;
  }
}
