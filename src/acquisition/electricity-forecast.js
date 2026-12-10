import { normalizePriceIntervals, priceIntervals } from '../domain/prices.js';
import { createHttp, ProviderError, providerFailureCode } from './http.js';

const MINUTE = 60_000, HOUR = 60 * MINUTE, QUARTER = 15 * MINUTE;
export const ELECTRICITY_FORECAST_SOURCE = 'nordpool-predict-fi';
export const ELECTRICITY_FORECAST_URL = 'https://sahkovatkain.web.app/prediction.json';
export const ELECTRICITY_FORECAST_SPIKE_URL = 'https://sahkovatkain.web.app/prediction_scaled.json';
export const ELECTRICITY_FORECAST_POLICY = Object.freeze({ pollMs: 30 * MINUTE, maxAgeMs: 12 * HOUR, horizonMs: 48 * HOUR,
  // The feed publishes Finnish spot prices including 25.5 % VAT.
  feedVatFactor: 1.255,
  // Ex-VAT premium added to predicted hours. The feed compresses price swings:
  // over November–December 2026 its day-ahead values followed about
  // 0.49 × actual + 1.9 c, underestimating expensive hours by 6–12 c. The premium
  // therefore grows by 0.75 c per cent above 4 c; spike-risk hours add the gap to
  // the feed's scaled spike value. The total including VAT is capped at 10 c.
  uncertainty: Object.freeze({ baseCt: 2, aboveCt: 4, perCtAbove: 0.75, maxCt: 10 }) });
const metadata = Object.freeze({ source: ELECTRICITY_FORECAST_SOURCE, provider: 'Nordpool Predict FI',
  providerUrl: 'https://sahkovatkain.web.app/', repositoryUrl: 'https://github.com/vividfog/nordpool-predict-fi',
  license: 'MIT', country: 'FI', currency: 'EUR', unit: 'c/kWh', nativeResolutionMinutes: 60 });
const invalid = () => new ProviderError('invalid-electricity-forecast');
const finite = value => typeof value === 'number' && Number.isFinite(value);

/** Strict [UTC milliseconds, c/kWh] hourly rows; spike rows may hold null. */
function feedRows(body, { nullable = false } = {}) {
  if (!Array.isArray(body) || !body.length || body.length > 400) throw invalid();
  let previous = -Infinity;
  return body.map(row => {
    if (!Array.isArray(row) || row.length !== 2) throw invalid();
    const [at, value] = row;
    if (!finite(at) || !Number.isInteger(at) || at % HOUR !== 0 || at <= previous) throw invalid();
    if (!(nullable && value === null) && (!finite(value) || value < -100 || value > 500)) throw invalid();
    previous = at;
    return { start: at, end: at + HOUR, value };
  });
}

/** A provider prediction has no authority to become recorded market history.
 * Keep the provider's complete final hour and its native evidence when expanding
 * the requested horizon into quarter-hour planner slots. */
export function decodeElectricityForecast(body, { requestedAt, fetchedAt = requestedAt, lastModified, spikeBody = null } = {}) {
  if (!finite(requestedAt) || !finite(fetchedAt) || fetchedAt < requestedAt || fetchedAt - requestedAt > MINUTE) throw invalid();
  const publishedAt = typeof lastModified === 'string' ? Date.parse(lastModified) : NaN;
  if (!finite(publishedAt) || publishedAt > fetchedAt + MINUTE
    || fetchedAt - publishedAt > ELECTRICITY_FORECAST_POLICY.maxAgeMs) throw invalid();
  const rows = feedRows(body);
  // Spike-risk values only widen uncertainty; a missing or malformed file
  // never invalidates the main forecast.
  let spikes = null;
  try { if (spikeBody !== null) spikes = new Map(feedRows(spikeBody, { nullable: true }).map(row => [row.start, row.value])); }
  catch { spikes = null; }
  const vat = ELECTRICITY_FORECAST_POLICY.feedVatFactor;
  const horizonEnd = Math.ceil(requestedAt / HOUR) * HOUR + ELECTRICITY_FORECAST_POLICY.horizonMs;
  const current = rows.filter(row => row.start < horizonEnd && row.end > fetchedAt);
  const spot = normalizePriceIntervals(current.map(row => ({ ...row, value: row.value / vat })),
    { unit: 'c/kWh', vatIncluded: false, source: ELECTRICITY_FORECAST_SOURCE });
  const intervals = spot.map(row => {
    const spike = spikes?.get(row.start);
    return { ...row, nativeStart: row.start, nativeEnd: row.end, nativeResolutionMinutes: 60,
      ...(finite(spike) ? { spikeRiskSpotCtPerKwh: spike / vat } : {}),
      start: Math.max(row.start, requestedAt), end: Math.min(row.end, horizonEnd), predicted: true };
  });
  if (!intervals.length) throw invalid();
  return { ...metadata, requestedAt, fetchedAt, generatedAt: publishedAt, modelUpdatedAt: publishedAt,
    expiresAt: publishedAt + ELECTRICITY_FORECAST_POLICY.maxAgeMs, horizonEnd,
    allowedHorizonHours: ELECTRICITY_FORECAST_POLICY.horizonMs / HOUR, spikeRiskAvailable: spikes !== null, intervals };
}

export async function fetchElectricityForecast({ now, clock = Date.now, http, signal } = {}) {
  const response = {};
  const [body, spikeBody] = await Promise.all([
    http.json(ELECTRICITY_FORECAST_URL, { method: 'GET', signal, metadata: response }),
    http.json(ELECTRICITY_FORECAST_SPIKE_URL, { method: 'GET', signal }).catch(error => { if (signal?.aborted) throw error; return null; }),
  ]);
  return decodeElectricityForecast(body, { requestedAt: now, fetchedAt: clock(), lastModified: response.lastModified, spikeBody });
}

/** Pessimistic premium for one predicted hour, in c/kWh including VAT. */
export function forecastUncertaintyCt(spotCtPerKwh, spikeRiskSpotCtPerKwh, vatRate) {
  const { baseCt, aboveCt, perCtAbove, maxCt } = ELECTRICITY_FORECAST_POLICY.uncertainty;
  const level = baseCt + perCtAbove * Math.max(0, spotCtPerKwh - aboveCt);
  const spike = finite(spikeRiskSpotCtPerKwh) ? baseCt + Math.max(0, spikeRiskSpotCtPerKwh - spotCtPerKwh) : 0;
  return Math.min(maxCt, Math.max(level, spike) * (1 + (finite(vatRate) ? vatRate : 0)));
}

export function unavailableElectricityForecast({ enabled = false, readOnly = false, reason } = {}) {
  return { ...metadata, enabled, available: false, status: enabled ? readOnly ? 'read-only' : 'waiting' : 'disabled',
    reason: reason ?? (enabled ? readOnly ? 'read-only-instance' : 'awaiting-forecast' : 'not-enabled'),
    readOnly, lastAttemptAt: null, lastSuccessAt: null, nextAttemptAt: null, lastError: null,
    fetchedAt: null, generatedAt: null, modelUpdatedAt: null, expiresAt: null, horizonEnd: null };
}

/** Independent single-flight polling with one replaceable RAM snapshot. No store,
 * recorder or journal is accepted by this service. Reads never cause requests. */
export function startElectricityForecast({ enabled = false, clock = Date.now, http, automatic = true,
  canAcquire = () => true, fetcher = fetchElectricityForecast } = {}) {
  const ownHttp = !http;
  http ??= createHttp({ maxBytes: 128 * 1024 });
  const abort = new AbortController();
  let closed = false, flight = null, timer = null, cache = null, failures = 0;
  let lastAttemptAt = null, lastSuccessAt = null, nextAttemptAt = enabled ? clock() : null, lastError = null;
  function snapshot({ now = clock() } = {}) {
    const available = !closed && enabled && cache !== null && now >= cache.fetchedAt
      && now < cache.expiresAt && cache.intervals.some(row => row.end > now);
    const result = { ...unavailableElectricityForecast({ enabled }), ...(cache ?? {}), available,
      status: !enabled ? 'disabled' : closed ? 'stopped' : available ? lastError ? 'degraded' : 'ok'
        : cache ? 'stale' : flight ? 'running' : lastError ? 'error' : 'waiting',
      reason: !enabled ? 'not-enabled' : closed ? 'stopped' : available ? null : cache ? 'forecast-stale' : lastError ?? 'awaiting-forecast',
      lastAttemptAt, lastSuccessAt, nextAttemptAt, lastError, error: lastError,
      intervals: available ? cache.intervals.filter(row => row.end > now).map(row => ({ ...row })) : [] };
    return result;
  }
  function status(options) { const { intervals: _intervals, ...result } = snapshot(options); return result; }
  function runDue() {
    if (closed || !enabled || !canAcquire() || nextAttemptAt > clock()) return Promise.resolve();
    if (flight) return flight;
    lastAttemptAt = clock();
    flight = Promise.resolve().then(async () => {
      try {
        const result = await fetcher({ now: lastAttemptAt, clock, http, signal: abort.signal });
        if (closed || !canAcquire()) return;
        cache = result; failures = 0; lastError = null; lastSuccessAt = clock();
        nextAttemptAt = clock() + ELECTRICITY_FORECAST_POLICY.pollMs;
      } catch (error) {
        if (closed || !canAcquire()) return;
        lastError = error?.code === 'invalid-electricity-forecast' ? error.code : providerFailureCode(error);
        failures = Math.min(8, failures + 1);
        const requested = finite(error?.retryAfterMs) ? Math.min(24 * HOUR, Math.max(0, error.retryAfterMs)) : 0;
        nextAttemptAt = clock() + Math.max(requested, Math.min(6 * HOUR, ELECTRICITY_FORECAST_POLICY.pollMs * 2 ** (failures - 1)));
      }
    }).finally(() => { flight = null; });
    return flight;
  }
  if (automatic && enabled) {
    void runDue();
    timer = setInterval(() => { void runDue(); }, MINUTE);
    timer.unref();
  }
  return { snapshot, status, runDue, async close() {
    if (closed) return;
    closed = true; clearInterval(timer); abort.abort(); cache = null;
    if (ownHttp) http.close?.();
    await flight;
  } };
}

/** Charging-only outlook; official rows already include the household tariff.
 * Splitting an hourly forecast never creates additional model observations. */
export function forecastPriceOutlook({ official = [], forecast, contract, now = Date.now() } = {}) {
  const price = row => row.priceCtPerKwh ?? row.allInCentsPerKWh ?? row.totalCtPerKwh ?? row.price;
  const known = official.filter(row => finite(row.start) && finite(row.end) && row.end > row.start
    && finite(price(row)) && row.end > now).map(row => ({ ...row, priceCtPerKwh: price(row), predicted: false, uncertaintyCtPerKwh: 0 }));
  if (forecast?.available !== true || !contract || !Array.isArray(forecast.intervals)
    || forecast.intervals.length > 49 || !(forecast.fetchedAt <= now && now < forecast.expiresAt)) return known;
  let priced;
  try { priced = priceIntervals(forecast.intervals, contract); } catch { return known; }
  const predictions = [];
  for (const row of priced) {
    if (row.end <= now) continue;
    // Price evidence keeps fixed interval bounds while a worker is running.
    // The planner clips delivery at its own `now`; clipping prices on every
    // read would make unchanged current forecasts invalidate every result.
    const boundaries = new Set([row.start, row.end]);
    for (let at = Math.ceil(row.start / QUARTER) * QUARTER; at < row.end; at += QUARTER) boundaries.add(at);
    for (const published of known) for (const at of [published.start, published.end])
      if (at > row.start && at < row.end) boundaries.add(at);
    const sorted = [...boundaries].sort((a, b) => a - b);
    for (let i = 0; i < sorted.length - 1; i++) {
      const start = sorted[i], end = sorted[i + 1];
      if (end <= start || end <= now || known.some(p => p.start < end && p.end > start)) continue;
      predictions.push({ start, end, priceCtPerKwh: row.totalCtPerKwh, predicted: true,
        uncertaintyCtPerKwh: forecastUncertaintyCt(row.spotCtPerKwh, row.spikeRiskSpotCtPerKwh, row.vatRate),
        nativeStart: row.nativeStart, nativeEnd: row.nativeEnd, nativeResolutionMinutes: row.nativeResolutionMinutes,
        source: ELECTRICITY_FORECAST_SOURCE, fetchedAt: forecast.fetchedAt, generatedAt: forecast.generatedAt });
    }
  }
  return [...known, ...predictions].sort((a, b) => a.start - b.start);
}
