import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeElectricityForecast, fetchElectricityForecast, startElectricityForecast, forecastPriceOutlook,
  forecastUncertaintyCt, ELECTRICITY_FORECAST_POLICY, ELECTRICITY_FORECAST_URL, ELECTRICITY_FORECAST_SPIKE_URL }
  from '../src/acquisition/electricity-forecast.js';
import { createHttp, ProviderError } from '../src/acquisition/http.js';
import { startProviders } from '../src/acquisition/providers.js';
import { electricityForecastView } from '../src/app/electricity-forecast-view.js';
import { withElectricityForecast } from '../chart/electricity-forecast.js';

const HOUR = 3_600_000, at = Date.parse('2026-10-08T15:30:00Z');
const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-9, message ?? `${actual} ≈ ${expected}`);
// Synthetic feed in the inspected public format: [UTC ms, c/kWh including VAT]
// on whole hours. Rows start at the current hour unless an offset is given.
function body(now = at, values = Array(52).fill(12.55), offsetHours = 0) {
  const start = Math.floor(now / HOUR) * HOUR + offsetHours * HOUR;
  return values.map((value, i) => [start + i * HOUR, value]);
}
const published = (now = at) => new Date(Math.floor((now - HOUR) / 1000) * 1000).toUTCString();
const decode = (input = body(), now = at, options = {}) => decodeElectricityForecast(input,
  { requestedAt: now, fetchedAt: now, lastModified: published(now), ...options });
const contract = { periods: [{ from: 0, marginCtPerKwh: 1, taxCtPerKwh: 2, vatRate: 0.2,
  tariff: 'day-night', transferRates: { vatIncluded: false, dayCtPerKwh: 3, nightCtPerKwh: 1,
    winterDayCtPerKwh: 3, otherCtPerKwh: 1 } }] };

test('VAT-inclusive hourly predictions become ex-VAT spot and keep the full final hour', () => {
  const snapshot = decode(body(at, [-2.51, 0, ...Array(50).fill(12.55)]));
  assert.equal(snapshot.source, 'nordpool-predict-fi');
  assert.equal(snapshot.intervals.length, 49);
  close(snapshot.intervals[0].spotCtPerKwh, -2);
  assert.equal(snapshot.intervals[1].spotCtPerKwh, 0, 'A genuine zero price stays zero');
  close(snapshot.intervals[2].spotCtPerKwh, 10);
  assert.equal(snapshot.intervals[0].start, at, 'The current hour is clipped at the request, never extended');
  assert.equal(snapshot.intervals[0].nativeStart, at - 0.5 * HOUR);
  assert.equal(snapshot.intervals.at(-1).end, at + 48.5 * HOUR);
  assert.equal(snapshot.horizonEnd, at + 48.5 * HOUR);
  assert.equal(snapshot.intervals.at(-1).nativeEnd, at + 48.5 * HOUR);
  assert.equal(snapshot.generatedAt, at - HOUR);
  assert.equal(snapshot.modelUpdatedAt, at - HOUR);
  assert.equal(snapshot.fetchedAt, at);
  assert.equal(snapshot.expiresAt, at - HOUR + ELECTRICITY_FORECAST_POLICY.maxAgeMs);
  assert.equal(snapshot.intervals[0].vatIncluded, false);
  assert.equal(snapshot.spikeRiskAvailable, false);
  assert.equal(decode(body(at, Array(60).fill(1), -10)).intervals[0].start, at, 'Past rows are dropped');
});

test('a request at 05:48 keeps the last 05-06 hour through pricing and chart projection', () => {
  const requestedAt = Date.parse('2026-11-03T05:48:00+02:00');
  const expectedEnd = Date.parse('2026-11-05T06:00:00+02:00');
  const forecast = { ...decode(body(requestedAt), requestedAt), available: true };
  const outlook = forecastPriceOutlook({ forecast, contract, now: requestedAt });
  assert.equal(outlook.at(-1).end, expectedEnd);
  assert.equal(outlook.at(-1).nativeEnd, expectedEnd);
  const view = electricityForecastView({ forecast, contract, now: requestedAt });
  const chart = withElectricityForecast({ spot_price: [], all_in_price: [] }, view,
    { from: requestedAt, to: expectedEnd + HOUR }, requestedAt);
  for (const points of Object.values(chart)) {
    assert.equal(points.at(-1).x, expectedEnd - 1, 'Half-open chart interval reaches the 06:00 boundary');
    assert.equal(points.at(-1).intervalEnd, expectedEnd, 'Tooltip and drawn interval agree');
  }
  const onHour = requestedAt + 12 * 60_000;
  assert.equal(decode(body(onHour), onHour).intervals.at(-1).end, onHour + 48 * HOUR);
});

test('malformed rows, ordering, values and publication clocks fail closed', () => {
  const rows = [
    () => ({}), () => [], () => Array(401).fill(null).map((_, i) => [Math.floor(at / HOUR) * HOUR + i * HOUR, 1]),
    value => { value[0] = [value[0][0]]; }, value => { value[0] = { at: value[0][0], price: 1 }; },
    value => { value[0][1] = '12.5'; }, value => { value[0][1] = NaN; }, value => { value[0][1] = Infinity; },
    value => { value[0][1] = null; }, value => { value[0][1] = 600; }, value => { value[0][1] = -101; },
    value => { value[0][0] += 60_000; }, value => { value[0][0] = String(value[0][0]); },
    value => { value[0][0] += 0.5; }, value => { value.reverse(); }, value => { value[1] = [...value[0]]; },
  ];
  for (const change of rows) {
    const input = body(); const replaced = change(input);
    assert.throws(() => decode(replaced ?? input), /invalid-electricity-forecast/);
  }
  for (const lastModified of [undefined, null, 'not a date', new Date(at + 2 * HOUR).toUTCString(),
    new Date(at - 12 * HOUR - 60_000).toUTCString()])
    assert.throws(() => decode(body(), at, { lastModified }), /invalid-electricity-forecast/);
  assert.throws(() => decode(body(at, Array(5).fill(1), -10)), /invalid-electricity-forecast/, 'Only past rows');
  assert.throws(() => decode(body(), at, { fetchedAt: at + 2 * 60_000 }), /invalid-electricity-forecast/);
});

test('gaps stay gaps; spike-risk values only widen uncertainty and never block the forecast', () => {
  const input = body(); input.splice(2, 1);
  const snapshot = decode(input);
  assert.equal(snapshot.intervals.length, 48);
  assert.equal(snapshot.intervals[2].start - snapshot.intervals[1].end, HOUR);
  const spikes = body(at, [null, 25.1, null]);
  const widened = decode(body(), at, { spikeBody: spikes });
  assert.equal(widened.spikeRiskAvailable, true);
  assert.equal(widened.intervals[0].spikeRiskSpotCtPerKwh, undefined);
  close(widened.intervals[1].spikeRiskSpotCtPerKwh, 20);
  for (const spikeBody of [{}, [[at, 1]], [['x', null]], body(at, ['1'])]) {
    const ignored = decode(body(), at, { spikeBody });
    assert.equal(ignored.spikeRiskAvailable, false);
    assert.equal(ignored.intervals.length, 49);
  }
});

test('the uncertainty allowance grows with predicted price, follows spike risk and is capped', () => {
  close(forecastUncertaintyCt(-5, undefined, 0), 2);
  close(forecastUncertaintyCt(4, undefined, 0), 2);
  close(forecastUncertaintyCt(8, undefined, 0), 5);
  close(forecastUncertaintyCt(8, undefined, 0.255), 5 * 1.255);
  close(forecastUncertaintyCt(3, 8, 0), 7, 'A spike risk adds its gap to the base allowance');
  close(forecastUncertaintyCt(8, 6, 0), 5, 'A spike value below the prediction adds nothing');
  assert.equal(forecastUncertaintyCt(30, undefined, 0.255), 10);
  assert.equal(forecastUncertaintyCt(2, 40, 0), 10);
});

test('UTC native hours remain distinct through Finland daylight saving transitions', () => {
  for (const now of [Date.parse('2026-03-28T22:00:00Z'), Date.parse('2026-10-24T21:00:00Z')]) {
    const snapshot = decode(body(now), now);
    assert.equal(snapshot.intervals.length, 48);
    assert.equal(snapshot.intervals.at(-1).end - snapshot.intervals[0].start, 48 * HOUR);
    assert.equal(new Set(snapshot.intervals.map(row => row.start)).size, 48);
  }
});

test('fixed keyless GETs use the published files, Last-Modified and shared origin restrictions', async () => {
  const calls = [];
  let spikeFails = false;
  const http = createHttp({ fetchImpl: async (url, options) => {
    calls.push({ url, options });
    if (url === ELECTRICITY_FORECAST_SPIKE_URL) {
      if (spikeFails) return new Response('nope', { status: 404 });
      return Response.json(body(at, [null, 25.1]), { headers: { 'last-modified': published() } });
    }
    return Response.json(body(), { headers: { 'last-modified': published(), 'set-cookie': 'private=1' } });
  } });
  const result = await fetchElectricityForecast({ now: at, clock: () => at, http });
  assert.equal(result.country, 'FI'); assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(row => row.url).sort(), [ELECTRICITY_FORECAST_URL, ELECTRICITY_FORECAST_SPIKE_URL].sort());
  for (const call of calls) {
    assert.equal(call.options.method, 'GET'); assert.equal(call.options.redirect, 'error');
    assert.equal(call.options.headers, undefined); assert.equal(call.options.metadata, undefined);
  }
  assert.equal(result.modelUpdatedAt, Date.parse(published()));
  assert.equal(result.spikeRiskAvailable, true);
  assert.doesNotMatch(JSON.stringify(result), /private=1/);
  spikeFails = true;
  const withoutSpikes = await fetchElectricityForecast({ now: at, clock: () => at, http });
  assert.equal(withoutSpikes.spikeRiskAvailable, false); assert.equal(withoutSpikes.intervals.length, 49);
  await assert.rejects(http.json(ELECTRICITY_FORECAST_URL, { method: 'POST' }), /device-writes-not-allowed/);
  await assert.rejects(http.json('https://arbitrary.invalid/prediction.json'), /provider-origin-not-allowed/);
  await assert.rejects(http.json('https://api.energypriceforecast.eu/api/v1/home-assistant/prices'),
    /provider-origin-not-allowed/, 'The retired provider host is no longer admitted');
  const missingHeader = createHttp({ fetchImpl: async () => Response.json(body()) });
  await assert.rejects(fetchElectricityForecast({ now: at, clock: () => at, http: missingHeader }), /invalid-electricity-forecast/);
  http.close(); missingHeader.close();
});

test('read-only reads do not fetch; polling is single-flight and observes 429 cooldown without renewing the cache', async () => {
  let now = at, requests = 0, release;
  const fetcher = async () => { requests++; if (requests === 1) return new Promise(resolve => { release = () => resolve(decode(body(now), now)); });
    throw new ProviderError('provider-http-error', 429, 2 * HOUR); };
  const service = startElectricityForecast({ enabled: true, automatic: false, clock: () => now, fetcher });
  for (let i = 0; i < 100; i++) service.snapshot();
  assert.equal(requests, 0);
  const first = service.runDue(), second = service.runDue();
  assert.equal(first, second); await Promise.resolve(); assert.equal(requests, 1);
  release(); await first;
  assert.equal(service.status().available, true);
  const fetchedAt = service.status().fetchedAt;
  now += 30 * 60_000; await service.runDue();
  assert.equal(service.status().status, 'degraded'); assert.equal(service.status().lastError, 'HTTP-429');
  assert.equal(service.status().nextAttemptAt, now + 2 * HOUR);
  assert.equal(service.status().fetchedAt, fetchedAt);
  now += HOUR; await service.runDue();
  assert.equal(requests, 2, 'The provider cooldown is observed');
  assert.equal(service.status().available, true, 'A cooldown does not expire a current forecast');
  now = service.status().expiresAt;
  assert.equal(service.status().available, false); assert.equal(service.snapshot().intervals.length, 0);
  assert.equal(service.status().fetchedAt, fetchedAt, 'Expiry keeps the original clocks');
  await service.close();
});

test('disabled, authority-revoked and closed acquisition dispatch no requests or late results', async () => {
  let requests = 0, allowed = false, now = at, release;
  const disabled = startElectricityForecast({ automatic: false, fetcher: () => { requests++; } });
  await disabled.runDue(); await disabled.close(); assert.equal(requests, 0);
  const service = startElectricityForecast({ enabled: true, automatic: false, clock: () => now, canAcquire: () => allowed,
    fetcher: async () => { requests++; return new Promise(resolve => { release = () => resolve(decode(body(now), now)); }); } });
  await service.runDue(); assert.equal(requests, 0);
  allowed = true; const pending = service.runDue(); await Promise.resolve();
  allowed = false; release(); await pending; assert.equal(service.status().available, false);
  allowed = true; const pendingAgain = service.runDue(); await Promise.resolve();
  const closing = service.close(); release(); await Promise.all([pendingAgain, closing]);
  assert.equal(service.status().available, false); assert.equal(service.status().fetchedAt, null);
});

test('a synchronous provider error can retry, with sanitized diagnostics', async () => {
  let now = at, calls = 0;
  const service = startElectricityForecast({ enabled: true, automatic: false, clock: () => now,
    fetcher() { calls++; throw new Error('private URL secret'); } });
  await service.runDue(); assert.equal(service.status().lastError, 'provider-request-failed');
  now = service.status().nextAttemptAt; await service.runDue(); assert.equal(calls, 2);
  assert.doesNotMatch(JSON.stringify(service.status()), /private URL secret/); await service.close();
});

test('published slots win; forecast quarters retain native evidence and use the actual tariff once', () => {
  // 15:30 request: spot 10 c until 16:00, then −2 c and 0 c hours.
  const forecast = { ...decode(body(at, [12.55, -2.51, 0])), available: true };
  const start = forecast.intervals[0].start, native = forecast.intervals[0].nativeStart;
  const official = [{ start, end: start + 15 * 60_000, priceCtPerKwh: 99 }];
  const result = forecastPriceOutlook({ official, forecast, contract, now: at });
  assert.equal(result.length, 10); assert.equal(result[0].priceCtPerKwh, 99);
  assert.equal(result[0].predicted, false); assert.equal(result[0].uncertaintyCtPerKwh, 0);
  assert.ok(result.slice(1).every(row => row.predicted && row.source === 'nordpool-predict-fi'));
  close(result[1].priceCtPerKwh, 19.2);
  assert.equal(result[1].nativeStart, native); assert.equal(result[1].nativeEnd, native + HOUR);
  close(result[1].uncertaintyCtPerKwh, (2 + 0.75 * 6) * 1.2, 'Expensive predicted hours carry a larger allowance');
  assert.ok(result.slice(2, 6).every(row => Math.abs(row.priceCtPerKwh - 4.8) < 1e-9
    && Math.abs(row.uncertaintyCtPerKwh - 2.4) < 1e-9));
  assert.equal(official[0].predicted, undefined, 'Canonical official input is untouched');
  for (const key of ['allInCentsPerKWh', 'totalCtPerKwh', 'price']) {
    const outlook = forecastPriceOutlook({ official: [{ start, end: start + HOUR, [key]: 0 }], forecast, contract, now: at });
    assert.equal(outlook[0].priceCtPerKwh, 0, `${key} is a supported current price transport`);
    assert.equal(outlook[0].predicted, false);
    assert.equal(outlook.filter(row => row.predicted && row.start < start + HOUR).length, 0);
  }
  const replaced = forecastPriceOutlook({ official: [{ start, end: start + 3 * HOUR, priceCtPerKwh: 7 }], forecast, contract, now: at });
  assert.equal(replaced.length, 1); assert.equal(replaced[0].priceCtPerKwh, 7);
  assert.equal(forecastPriceOutlook({ official, forecast, contract, now: forecast.expiresAt }).length, 0);
});

test('an active forecast slot keeps its interval while the planning clock advances', () => {
  const forecast = { ...decode(body(at, [12.55, 0])), available: true };
  const now = forecast.intervals[0].start + 60_000;
  const first = forecastPriceOutlook({ forecast, contract, now });
  const later = forecastPriceOutlook({ forecast, contract, now: now + 1 });
  assert.deepEqual(later, first, 'Elapsed milliseconds do not change price evidence during a worker calculation');
  assert.equal(first[0].start, forecast.intervals[0].start);
  assert.ok(first[0].start <= now && now < first[0].end);
  const next = forecastPriceOutlook({ forecast, contract, now: first[0].end });
  assert.equal(next[0].start, first[0].end, 'Expired slots still leave the outlook');
});

test('provider lifecycle fetches without connected chargers and never persists forecast snapshots or health', async () => {
  const state = new Map(), snapshots = [], engine = { charging: { setAdapter() {} } };
  const store = { getState: key => state.get(key), setState: (key, value) => state.set(key, structuredClone(value)),
    snapshot: row => snapshots.push(row) };
  const providers = startProviders({ engine, store, config: { connections: {}, electricityForecast: { enabled: true } },
    devices: {}, http: { close() {} }, automatic: false, clock: () => at,
    electricityForecast: async () => decode() });
  await providers.ready; await providers.runDue();
  assert.equal(engine.electricityForecast.status().available, true);
  assert.equal(snapshots.length, 0);
  assert.equal([...state.keys()].some(key => /forecast/i.test(key)), false);
  assert.equal(JSON.stringify([...state.values()]).includes('nordpool-predict-fi'), false);
  await providers.close(); assert.equal(engine.electricityForecast, null);
});

test('explanations state the uncertainty allowance range the planner uses', () => {
  const { baseCt, maxCt } = ELECTRICITY_FORECAST_POLICY.uncertainty, lowest = Math.round(baseCt * 1.255 * 10) / 10;
  for (const path of ['chart/charging.js', 'chart/charging-flexibility.js', 'docs/charging/planning.md', 'docs/charging/user-guide.md']) {
    const text = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
    assert.ok(text.includes(`uncertainty allowance of about ${lowest}–${maxCt} c/kWh`), path);
    assert.doesNotMatch(text, /2 c\/kWh (forecast )?uncertainty/, path);
  }
});
