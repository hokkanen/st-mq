import { dhwServiceHours } from './dhwr.js';

/** Timed reduced DHW thresholds during Normal operation and thermal recovery.
 *
 * The native H66 start and stop thresholds are never changed: this only decides
 * when the existing reduced pair (REDUCED_DHW_TARGETS) is active. The tank always
 * starts heating when it reaches the active start threshold, so a hold delays
 * tank heating by at most the gap between the native and reduced start values. */
const HOUR = 3_600_000;
const finite = Number.isFinite;
const at = value => typeof value === 'number' ? value : Date.parse(value);

export const DHW_PRICE_HOLD = Object.freeze({
  /** A cheaper published period must start within this window. */
  lookaheadHours: 12,
  /** All-in price difference, c/kWh, that justifies letting the tank coast. */
  minimumSpreadCents: 3,
});

/** Hold the reduced thresholds outside the hot-water service hours, when nothing
 * circulates and a cooler tank loses less heat. Within them, hold while a published
 * all-in price at least the minimum spread cheaper starts within the lookahead
 * window: native thresholds return in that cheaper period, so a tank that coasted
 * reheats there. Missing current or later prices never start a price hold. */
export function dhwPriceHold({ now, prices = [] } = {}) {
  if (!finite(now)) return { active: false, reason: 'time-unavailable' };
  if (!dhwServiceHours(now)) return { active: true, reason: 'outside-service-hours' };
  const priced = prices.filter(price => finite(at(price.start)) && finite(at(price.end))
    && at(price.end) > at(price.start) && finite(price.allInCentsPerKWh));
  const current = priced.find(price => at(price.start) <= now && now < at(price.end));
  if (!current) return { active: false, reason: 'current-price-unavailable' };
  const until = now + DHW_PRICE_HOLD.lookaheadHours * HOUR;
  const cheapest = priced.filter(price => at(price.start) >= at(current.end) && at(price.start) < until)
    .reduce((best, price) => !best || price.allInCentsPerKWh < best.allInCentsPerKWh ? price : best, null);
  if (!cheapest) return { active: false, reason: 'later-price-unavailable', currentCents: current.allInCentsPerKWh };
  const spreadCents = current.allInCentsPerKWh - cheapest.allInCentsPerKWh;
  const detail = { currentCents: current.allInCentsPerKWh, cheapestCents: cheapest.allInCentsPerKWh,
    cheapestStart: at(cheapest.start), spreadCents };
  return spreadCents >= DHW_PRICE_HOLD.minimumSpreadCents
    ? { active: true, reason: 'cheaper-period-ahead', ...detail }
    : { active: false, reason: 'no-cheaper-period-ahead', ...detail };
}
