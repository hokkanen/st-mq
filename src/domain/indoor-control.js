import { indoorAverage, indoorWeights, INDOOR_ATTENTION_MS } from './indoor-sensors.js';

const HOUR = 3_600_000;
export const INDOOR_ESTIMATE_MAX_AGE_MS = 72 * HOUR;
// Rooms carrying at least half the average follow it as closely after two weeks
// as after a day. A smaller share drifts, so it keeps the shorter bound.
export const INDOOR_ESTIMATE_MAJORITY_MAX_AGE_MS = 14 * 24 * HOUR;
const validTemperature = value => Number.isFinite(value) && value > 2 && value < 40;
// A report can confirm an unchanged measurement; reading a cache cannot.
const evidenceTime = reading => Math.max(reading?.observedAt ?? -Infinity, reading?.lastReportAt ?? -Infinity);
const fresh = (reading, now) => validTemperature(reading?.value) && !reading.stale
  && Number.isFinite(reading.observedAt) && reading.observedAt <= evidenceTime(reading)
  && !(reading.quality ?? []).some(flag => !['good', 'simulated', 'historical', 'converted_fahrenheit'].includes(flag))
  && !(reading.availabilityReasons ?? []).length && !reading.estimated
  && evidenceTime(reading) <= now && now - evidenceTime(reading) <= (reading.reportMaxAgeMs ?? INDOOR_ATTENTION_MS);

/** A separate control estimate. Never insert its output into observation history or learning. */
export function indoorControl(readings, config, now, savedAnchor = null, identity = '') {
  const measured = indoorAverage(readings, config), weights = indoorWeights(config), signals = Object.keys(weights);
  const signature = JSON.stringify([identity, weights]);
  let anchor = savedAnchor?.version === 1 && savedAnchor.signature === signature
    && Number.isFinite(savedAnchor.at) && savedAnchor.at <= now
    && signals.every(signal => validTemperature(savedAnchor.members?.[signal]?.value)
      && Number.isFinite(savedAnchor.members[signal].observedAt)
      && Number.isFinite(savedAnchor.members[signal].supportAt)
      && savedAnchor.members[signal].observedAt <= savedAnchor.members[signal].supportAt
      && savedAnchor.members[signal].supportAt >= savedAnchor.at && savedAnchor.members[signal].supportAt <= now
      && savedAnchor.members[signal].source === readings[signal]?.source) ? savedAnchor : null;
  if (signals.every(signal => fresh(readings[signal], now))) {
    // Keep the original source clocks, including healthy unchanged-value reports.
    const at = Math.min(...signals.map(signal => evidenceTime(readings[signal])));
    anchor = { version: 1, signature, at, members: Object.fromEntries(signals.map(signal => [signal, {
      value: readings[signal].value, source: readings[signal].source,
      observedAt: readings[signal].observedAt, supportAt: evidenceTime(readings[signal]),
    }])) };
    return { observation: { ...measured, estimated: false, uncertaintyC: 0 }, anchor };
  }
  if (!measured.stale) return { observation: { ...measured, estimated: false, uncertaintyC: 0 }, anchor };
  const unavailable = reason => ({ observation: { ...measured, estimated: false, estimateReason: reason }, anchor });
  const missing = signals.filter(signal => !fresh(readings[signal], now));
  if (signals.length !== 3 || missing.length === signals.length) return unavailable('requires-a-fresh-room');
  if (!anchor) return unavailable('no-common-observed-anchor');
  const sum = (names, value) => names.reduce((total, signal) => total + weights[signal] * value(signal), 0);
  const missingWeight = sum(missing, () => 1);
  const validUntil = anchor.at + (missingWeight <= 0.5 + 1e-9 ? INDOOR_ESTIMATE_MAJORITY_MAX_AGE_MS : INDOOR_ESTIMATE_MAX_AGE_MS);
  if (now > validUntil) return unavailable('estimate-anchor-expired');
  if (signals.some(signal => (readings[signal]?.availabilityReasons ?? [])
    .some(reason => ['sensor-settling', 'before-sensor-change'].includes(reason)))) return unavailable('sensor-measurement-changed');
  const online = signals.filter(signal => !missing.includes(signal));
  const changes = online.map(signal => readings[signal].value - anchor.members[signal].value);
  const change = online.reduce((total, signal, index) => total + weights[signal] * changes[index], 0) / (1 - missingWeight);
  const estimatedValuesC = Object.fromEntries(missing.map(signal => [signal, anchor.members[signal].value + change]));
  if (!Object.values(estimatedValuesC).every(validTemperature)) return unavailable('estimate-out-of-range');
  const ageHours = Math.min(now - anchor.at, INDOOR_ESTIMATE_MAX_AGE_MS) / HOUR;
  // No second room confirms a single survivor, so its whole movement is in doubt.
  const disagreementC = online.length > 1 ? Math.max(...changes) - Math.min(...changes) : Math.abs(change);
  const uncertaintyC = missingWeight * (0.3 + 0.02 * ageHours + disagreementC);
  const supportObservedAt = Object.fromEntries(online.map(signal => [signal, evidenceTime(readings[signal])]));
  return { anchor, observation: {
    value: sum(online, signal => readings[signal].value) + sum(missing, signal => estimatedValuesC[signal]),
    source: 'indoor-control-estimate', quality: ['estimated'], stale: false, estimated: true, weights,
    estimatedSensors: missing, estimatedValuesC, anchorAt: anchor.at, supportObservedAt,
    observedAt: Math.min(...Object.values(supportObservedAt)),
    uncertaintyC, uncertaintyGrowthCPerHour: missingWeight * 0.02,
    validUntil, estimateReason: 'missing-rooms-following-observed-trend',
  } };
}
