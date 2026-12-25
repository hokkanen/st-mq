const instant = value => typeof value === 'number' ? value : Date.parse(value);
const finite = Number.isFinite;
const helsinki = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Helsinki', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** Hot-water service hours, 05:45–19:45 Finnish local time, separate from
 * electricity tariff hours. Automatic circulation and the native tank settings
 * share this one schedule. */
export function dhwServiceHours(now) {
  const timestamp = instant(now);
  if (!finite(timestamp)) return false;
  const parts = Object.fromEntries(helsinki.formatToParts(new Date(timestamp)).map(part => [part.type, part.value]));
  const minute = Number(parts.hour) * 60 + Number(parts.minute);
  return minute >= 345 && minute <= 1185;
}

export function dhwrEligible(now, lastPulseAt, action = 'normal') {
  const timestamp = instant(now);
  if (action !== 'normal' || !dhwServiceHours(timestamp)) return false;
  if (lastPulseAt === null || lastPulseAt === undefined) return true;
  const previous = instant(lastPulseAt);
  // Invalid/future recency is uncertain, not permission to send an extra circulation pulse.
  return finite(previous) && timestamp - previous >= 52.5 * 60_000;
}
