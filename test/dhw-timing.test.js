import test from 'node:test';
import assert from 'node:assert/strict';
import { dhwPriceHold, DHW_PRICE_HOLD } from '../src/control/dhw-timing.js';
import { dhwrEligible } from '../src/control/dhwr.js';

const HOUR = 3_600_000, start = Date.parse('2026-01-05T06:00:00Z');
const prices = values => values.map((allInCentsPerKWh, hour) => ({
  start: start + hour * HOUR, end: start + (hour + 1) * HOUR, allInCentsPerKWh }));

test('a cheaper published period within the lookahead holds reduced DHW thresholds', () => {
  const result = dhwPriceHold({ now: start + 10 * 60_000, prices: prices([18, 20, 22, 14, 9, 15]) });
  assert.equal(result.active, true);
  assert.equal(result.reason, 'cheaper-period-ahead');
  assert.equal(result.cheapestCents, 9);
  assert.equal(result.cheapestStart, start + 4 * HOUR);
  assert.equal(result.spreadCents, 9);
});

test('the cheapest period itself and small spreads keep native DHW thresholds', () => {
  const series = prices([18, 20, 22, 14, 9, 15]);
  assert.equal(dhwPriceHold({ now: start + 4 * HOUR, prices: series }).active, false, 'The cheap hour heats natively');
  const flat = dhwPriceHold({ now: start, prices: prices([10, 9, 8.01, 9]) });
  assert.equal(flat.active, false);
  assert.equal(flat.reason, 'no-cheaper-period-ahead');
  assert.equal(dhwPriceHold({ now: start, prices: prices([10, 9, 10 - DHW_PRICE_HOLD.minimumSpreadCents]) }).active, true,
    'Exactly the minimum spread qualifies');
});

test('only cheaper periods starting within the lookahead count', () => {
  const series = prices([20, ...Array(DHW_PRICE_HOLD.lookaheadHours - 1).fill(19), 2]);
  assert.equal(series.length, DHW_PRICE_HOLD.lookaheadHours + 1);
  assert.equal(dhwPriceHold({ now: start, prices: series }).active, false, 'A cheap hour beyond 12 hours is too far');
  assert.equal(dhwPriceHold({ now: start + HOUR, prices: series }).active, true);
});

test('missing or unusable prices never start a hold', () => {
  assert.equal(dhwPriceHold({ now: start, prices: [] }).reason, 'current-price-unavailable');
  assert.equal(dhwPriceHold({ now: start, prices: prices([20]) }).reason, 'later-price-unavailable');
  assert.equal(dhwPriceHold({ now: start, prices: prices([20, null, Number.NaN]) }).active, false);
  assert.equal(dhwPriceHold({ now: Number.NaN, prices: prices([20, 5]) }).reason, 'time-unavailable');
  assert.equal(dhwPriceHold({ now: start, prices: [{ start: start + HOUR, end: start, allInCentsPerKWh: 20 }, ...prices([20, 5]).slice(1)] }).active, false);
});

test('the reduced settings and automatic circulation share one schedule', () => {
  const day = Date.parse('2026-01-05T00:00:00+02:00'), dearerLater = prices([10, 20, 30]);
  for (let minute = 0; minute < 1440; minute += 5) {
    const now = day + minute * 60_000, hold = dhwPriceHold({ now, prices: dearerLater });
    assert.equal(hold.active, !dhwrEligible(now, null), `minute ${minute}`);
    if (hold.active) assert.equal(hold.reason, 'outside-service-hours');
  }
  assert.equal(dhwPriceHold({ now: day + 2 * HOUR, prices: [] }).active, true, 'The schedule needs no prices');
  // Summer time moves the hours with the household's clock.
  assert.equal(dhwPriceHold({ now: Date.parse('2026-07-05T05:44:00+03:00'), prices: [] }).active, true);
  assert.equal(dhwPriceHold({ now: Date.parse('2026-07-05T05:45:00+03:00'), prices: [] }).active, false);
});
