import { shellyCommandSettingTime, shellyCommandWindow } from './shelly-command-clock.js';

// Owner-approved 2026-12-25: a command whose reply was lost is checked after a
// fixed wait and charging is then planned again. The wait far exceeds the ten
// seconds of a request and the time in which a silent MQTT connection is
// dropped, so the original command can no longer arrive afterwards. The
// interval grows while commands keep failing, but it never ends.
const MINUTE = 60_000;
export const SHELLY_COMMAND_CHECK_MS = Object.freeze([5 * MINUTE, 10 * MINUTE, 30 * MINUTE]);
export const shellyCommandCheckDelay = failures =>
  SHELLY_COMMAND_CHECK_MS[Math.min(failures, SHELLY_COMMAND_CHECK_MS.length - 1)];

const REPLY_MS = 10_000;
const time = value => Number.isSafeInteger(value) && value >= 0;
const settingTimes = (field, role) => [field.measuredAt,
  ...(role === 'current_limit' && time(field.instructionAt) ? [field.instructionAt] : [])];
/** Bound a command without a reply by its deadline. This compares clocks only;
 * it is never saved or presented as an acknowledgement. */
const bounded = pending => time(pending.acceptedAt) ? pending
  : { ...pending, acceptedAt: Math.max(pending.dispatchedAt, pending.expiresAt ?? pending.dispatchedAt + REPLY_MS) };

/** The setting changed at or after this command, on the charger's own clock
 * when that clock was verified at dispatch. */
export function shellySettingSince(field, pending, role = pending.role) {
  const at = Math.max(...settingTimes(field, role)), window = shellyCommandWindow(bounded(pending));
  return window ? at + (at % 1000 === 0 ? 1000 : 1) > window.lower : at > pending.dispatchedAt;
}

/** The setting has the commanded value and changed only while this command
 * could have been carried out. A later change belongs to someone else. */
export function shellyUnansweredEcho(field, pending, nativeEpoch, role = pending.role) {
  if (time(pending.acceptedAt) || !time(pending.dispatchedAt) || !time(field?.measuredAt) || field.value !== pending.value
    || field.commandSource !== 'rpc' || field.bootEpoch !== pending.bootEpoch || !(field.receivedAt >= pending.dispatchedAt)) return false;
  const command = bounded(pending);
  return settingTimes(field, role).every(at => pending.nativeClock
    ? nativeEpoch === pending.nativeClock.epoch && shellyCommandSettingTime(at, command)
    : at >= Math.floor(pending.dispatchedAt / 1000) * 1000 && at <= command.acceptedAt);
}

/** Only a reading requested after the wait may decide. */
export function shellyCommandChecked(field, pending, failures) {
  return time(pending.dispatchedAt) && field?.readback?.measuredAt === field?.measuredAt
    && field?.readback?.requestedAt >= pending.dispatchedAt + shellyCommandCheckDelay(failures)
    && field.readback.receivedAt >= field.readback.requestedAt;
}
