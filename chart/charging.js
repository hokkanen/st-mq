import { openChargingSetup } from './charging-setup.js';
import { actionReceiptRecent } from './action-receipts.js';
import { isReadOnlyReplica, replicaSnapshotKey } from './replica-status.js';
import { setStatusDetail } from './status-details.js';
import { shellyLimiterDisplay } from './shelly-limiter.js';
import { chargingAllowanceDisplay } from './charging-allowance.js';
import { vehicleObservationAdmissionStatus } from './vehicle-feed-status.js';
import { chargerSummary, chargingCost, chargingNotice } from './charging-summary.js';
import { createChargingPriority } from './charging-priority.js';
import { createChargingTime } from './charging-time.js';
import { createChargingFlexibility, chargingFlexibilityError } from './charging-flexibility.js';
import { chargingControlLabel, chargingControlReason, chargingConfirmationMissing, chargingUnconfirmedDetail, chargingRecordedDetail, chargingVehicleFeedReason, chargingIdentificationInProgress, chargingTransactionWaiting, chargingPauseConfirmedForPeriod, chargingSessionPause, chargingDeviceHoldOnly, chargingTargetStatus, chargingStatusReason } from './charging-status.js';
import { CHARGING_LOSS_FRACTION, CHARGING_EFFICIENCY } from '../src/domain/charging-energy.js';
import { identificationBlockerDetail } from '../src/charging/identification-readiness.js';

const finite = Number.isFinite;
const number = (value, unit = '') => finite(value) ? `${Number(value.toFixed(1))}${unit ? ` ${unit}` : ''}` : 'Unknown';
const human = value => String(value ?? '').replaceAll(/[_-]/g, ' ');
const validTime = value => value != null && value !== '' && finite(new Date(value).getTime());
const dateKey = (value, timezone) => new Intl.DateTimeFormat('en-CA', { timeZone: timezone,
  year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value));
/** `now: null` always names the date: "tomorrow" on an older copy would point
 * the reader to the wrong day. */
export function chargingTime(value, timezone = 'Europe/Helsinki', now = Date.now()) {
  if (!validTime(value)) return 'Time unknown';
  try {
    const clock = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit' }).format(new Date(value));
    const day = dateKey(value, timezone), today = now === null ? null : dateKey(now, timezone);
    if (day === today) return clock;
    // Compare local calendar dates rather than adding 24 hours across DST.
    const nextDate = today && new Date(`${today}T12:00:00Z`); nextDate?.setUTCDate(nextDate.getUTCDate() + 1);
    if (day === nextDate?.toISOString().slice(0, 10)) return `tomorrow ${clock}`;
    const date = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, day: 'numeric', month: 'short',
      ...(today && day.slice(0, 4) !== today.slice(0, 4) ? { year: 'numeric' } : {}) }).format(new Date(value));
    return `${date} ${clock}`;
  } catch { return new Date(value).toISOString(); }
}
const automatic = field => field?.available === true && field.retainedForSession !== true && !['manual', 'manual-fallback', 'assumed'].includes(field.source);
const sourceLabel = (field, vehicle) => {
  if (field?.retainedForSession === true) return 'Last vehicle value for this connection';
  if (['manual', 'manual-fallback'].includes(field?.source)) return 'Manual fallback';
  if (field?.assumed || field?.source === 'assumed') return 'Planning assumption';
  if (field?.available !== true) return 'Awaiting a reading';
  if (field.source === 'bmw-target-filter') return 'Held BMW target';
  const source = field.provider ?? (field.source === 'mqtt' && vehicle?.state === 'identified'
    ? vehicle.source ?? ({ bmw: 'bmw-cardata', tesla: 'teslamate' })[vehicle.id] ?? field.source : field.source);
  return ({ mqtt: 'Vehicle MQTT', 'bmw-cardata': 'BMW CarData', teslamate: 'TeslaMate', easee: 'Easee', 'shelly-evse':'Shelly EVSE', 'session-anchor':'Connection charge anchor', 'session-request':'Connection request' })[source] ?? 'Automatic';
};
const automaticFor = (charger, field) => (!charger.vehicle || charger.vehicle.state === 'identified') && automatic(field);
const vehicleCharge = field => automatic(field) && field.source !== 'session-anchor';
const currentChargeEstimate = charger => {
  const progress = charger.progress;
  return finite(progress?.estimatedSoc) && (progress.hasEnergyEstimate === true
    || progress.retainedVehicleReference === true && finite(progress.referenceSoc?.value)) ? progress.estimatedSoc : null;
};
const requestKey = charger => charger.request ? `${charger.association}:${charger.request.sessionId}:${charger.request.revision}` : null;
const connectedSession = charger => Boolean(charger.request && charger.values?.connected?.value === true);
// Native backends own schedule/Stop recognition, including baseline instructions
// that predate this connection and exact exclusions for application-owned holds.
const hasNativeChargingInstruction = charger => charger.control?.takeoverRequired === true;
const hasPriorityInstruction = charger => {
  const control = charger.control ?? {}, manual = control.manual;
  return hasNativeChargingInstruction(charger)
    || Boolean(manual && !['unknown', 'stop', 'schedule', 'window'].includes(manual.kind))
    || charger.provider === 'shelly-evse' && charger.configuration?.limiterEnabled === true
      && charger.capabilities?.currentControl === true && finite(control.manualCurrentA) && control.manualCurrentA >= 0
    || control.reason === 'identification-resume-required';
};
const manualChargeReference = field => ['manual', 'session-anchor'].includes(field?.source);
const chargeReferenceLabel = field => manualChargeReference(field) ? 'manual charge' : 'configured starting charge';
const takeoverConfirmedMessage = 'Automatic scheduling confirmed. Charging may wait until the next planned period.';
const takeoverPendingMessage = 'Automatic scheduling requested. Waiting for charger confirmation.';
const sessionTargetFor = charger => charger.vehicle?.state === 'identified' && charger.vehicle.id === 'bmw'
  && charger.values?.connected?.value === true && Number.isSafeInteger(charger.targetSelection?.connectedAt)
  ? charger.targetSelection : null;
const outstandingCurrentTest = charger => [charger.identification?.currentTest, charger.control?.currentTest]
  .find(test => ['proposed', 'applying', 'active', 'restoring', 'uncertain'].includes(test?.phase));
const currentTestOutstanding = charger => Boolean(outstandingCurrentTest(charger));
function identificationPresentation(charger, { now = Date.now(), timezone = 'Europe/Helsinki', calendar = now } = {}) {
  const identification = charger.identification ?? {};
  const currentTest = outstandingCurrentTest(charger) ?? identification.currentTest;
  if (!charger.identification && !currentTest) return null;
  if (currentTest?.phase === 'uncertain') return {
    label: 'Review charging current', state: 'Review required', activity: 'Current setting unconfirmed', recovery: true,
    detail: 'The outcome of the temporary identification current change is unknown. Review the charger’s actual current setting. The restoration record remains pending until the instruction can be reconciled; newer external current instructions keep priority.',
  };
  if (currentTestOutstanding(charger) && (currentTest.phase === 'restoring'
    || identification.active !== true || charger.values?.connected?.value === false)) return {
    label: 'Current recovery pending', state: 'Recovery pending', activity: 'Restoring charging current', recovery: true,
    detail: charger.control?.pending?.role === 'start_charging'
      ? `A charging permission command is awaiting fresh charger confirmation. The temporary${finite(currentTest.appliedCurrentA) ? ` ${number(currentTest.appliedCurrentA, 'A')}` : ''} identification limit remains until that command is reconciled. Recovery preserves the charging schedule and newer external instructions.`
      : `The temporary identification current limit is awaiting restoration${finite(currentTest.restoreCurrentA) ? ` to ${number(currentTest.restoreCurrentA, 'A')}` : ''}. Recovery respects currently available capacity and confirms stopping before increasing the limit when required. Fresh charger confirmation is still required; newer external current instructions keep priority.`,
  };
  if (charger.values?.connected?.value === false) return null;
  if (identification.pauseOutstanding && charger.control?.reason === 'identification-resume-required') return {
    label: 'Review charger pause', state: 'Review required', activity: 'Review charger pause', recovery: true,
    detail: 'The identification pause could not be released safely because another stop instruction may be active. Review the charger status. The “Use automatic” button in Charging controls becomes available when the charger can confirm the change.',
  };
  const recovery = identification.pauseOutstanding === true && (!identification.active
    || identification.reason === 'charger-unavailable' || ['uncertain', 'unavailable'].includes(charger.control?.phase));
  if (recovery) return { label: 'Pause recovery pending', state: 'Recovery pending', activity: 'Pause recovery pending', recovery: true,
    detail: 'Release of the identification pause is awaiting confirmation. The controller will restore the current charging choice when the charger is reachable. Other stop instructions keep priority.' };
  if (['proposed', 'applying', 'active'].includes(currentTest?.phase)) {
    const limit = finite(currentTest.appliedCurrentA) ? number(currentTest.appliedCurrentA, 'A') : 'its verified minimum';
    const scope = validTime(currentTest.expiresAt) ? ` This check ends by ${chargingTime(currentTest.expiresAt, timezone, calendar)}.` : '';
    const pending = currentTest.phase !== 'active';
    return { label: 'Identifying vehicle', state: pending ? 'Confirming' : 'Checking',
      activity: pending ? 'Current limit requested' : 'Comparing measured current',
      detail: `${pending ? `A temporary ${limit} current limit is requested for this connection; charger confirmation is pending.`
        : `The charger confirmed a temporary ${limit} current limit. Identification still needs fresh measured draw and matching Tesla readings that distinguish the two chargers.`}${identification.reason === 'current-ambiguous' ? ' The current readings overlap, so the vehicle remains unidentified.' : ''}${scope} The previous setting is restored afterward, unless a newer external instruction takes priority.`,
    };
  }
  const waiting = {
    'manual-stop': ['Stop instruction active', 'A stop instruction is preventing the identification test. Live vehicle matching continues.'],
    'unsupported': ['Live matching only', 'This charger cannot run an identification test. Waiting for live vehicle matching.'],
    'telemetry-unavailable': ['Waiting for vehicle data', 'Waiting for live vehicle readings before testing this connection.'],
    'vehicle-feed-stale': ['Waiting for vehicle data', 'The vehicle feed is not current. Waiting for a live report before requesting a charging test.'],
    'bmw-home-unknown': ['Waiting for home location', 'A BMW home location report is needed before this connection can be tested.'],
    'bmw-away': ['BMW last reported away', 'The latest valid BMW location is away. Waiting for a valid home report or another vehicle’s matching evidence.'],
    'bmw-not-plugged': ['Waiting for BMW plug evidence', 'BMW has not reported a usable plugged-in state for this connection.'],
    'charger-unavailable': ['Waiting for charger', identification.availabilityReason
      ? identificationBlockerDetail(identification.availabilityReason) : 'Waiting for a fresh charger connection before continuing identification.'],
    'another-identification-active': ['Waiting for other charger', 'Waiting for the other charger’s identification test to finish.'],
    'peer-transition-pending': ['Waiting for a quiet charging interval', 'The other charger is changing state or has an upcoming instruction. Identification will wait before requesting a brief pause; the current charging choice still applies.'],
    'vehicle-charging-evidence-pending': ['Waiting for matching vehicle readings', 'Charging is following the current charging choice. A current comparison or brief pause cannot start until usable vehicle charging evidence arrives.'],
    'economic-plan-pending': ['Waiting for charging plan', 'Waiting for the current charging plan before deciding whether a brief charging test is needed.'],
    'evidence-capacity': ['Identification history full', 'This connection has reached the limit for stored identification events. Additional automatic tests are stopped; normal charging follows the current choice.'],
    'current-control-unavailable': ['Waiting for current control', 'The temporary identification current limit is unavailable. Fresh current-control readiness is required; the household current limiter has separate settings. Live vehicle matching continues.'],
    'current-evidence-pending': ['Waiting for measured current', 'Waiting for fresh measured charger current and Tesla readings. A current setting alone does not identify a vehicle.'],
    'current-ambiguous': ['Current readings overlap', 'Both chargers could match the Tesla current report. Identification remains pending until independent evidence distinguishes the connection.'],
  }[identification.reason] ?? ['Waiting for charging', 'Waiting for the vehicle to start charging. Its own timer or charging limit stays in effect.'];
  const blocked = ['manual-stop', 'unsupported', 'telemetry-unavailable', 'vehicle-feed-stale', 'bmw-home-unknown',
    'bmw-away', 'bmw-not-plugged', 'charger-unavailable', 'another-identification-active',
    'economic-plan-pending', 'evidence-capacity', 'current-control-unavailable', 'current-evidence-pending', 'current-ambiguous',
    'peer-transition-pending', 'vehicle-charging-evidence-pending'].includes(identification.reason);
  if (identification.phase === 'observing') return {
    label: 'Identification pending', state: 'Pending', activity: 'Waiting for matching reports',
    detail: `${({
      'probe-energy-limit': 'The brief charging test reached its energy budget.',
      'probe-time-limit': 'The brief charging test reached its safety time limit.',
      'telemetry-lost': 'The brief charging test ended because current charger measurements became unavailable.',
      'pause-timeout': 'The brief pause reached its safety deadline.',
    })[identification.reason] ?? (blocked ? waiting[1] : 'The physical charging evidence has been saved.')} The current charging choice applies.${identification.reason === 'evidence-capacity' ? ' Identification remains unresolved for this connection.' : ' Identification remains pending until unplugging. Matching vehicle evidence is still accepted; BMW event reports may arrive later.'}`,
  };
  if (identification.active) return {
    label: identification.phase === 'waiting' || blocked ? 'Identification pending' : 'Identifying vehicle',
    state: identification.phase === 'waiting' || blocked ? 'Pending' : identification.phase === 'pausing' ? 'Confirming' : 'Checking',
    activity: identification.phase === 'waiting' || blocked ? waiting[0]
      : identification.phase === 'pausing' ? charger.values?.charging?.value === true ? 'Pause requested' : 'Confirming vehicle'
          : 'Checking vehicle',
    detail: identification.phase === 'waiting' || blocked ? waiting[1]
      : identification.phase === 'pausing' ? 'A brief pause waits for corresponding vehicle stop evidence, until its 90-second deadline. A confirmed identity ends the pause sooner; the current charging choice then resumes. Matching vehicle evidence remains accepted afterward; BMW event reports may arrive later.'
        : identification.probe && identification.probe.endedAt === null
          ? 'The extra charging test uses the charger’s normal current settings and has a 0.30 kWh energy budget, with a safety deadline. The controller ends the test when useful vehicle evidence arrives or a limit is reached; identification can still finish afterward.'
          : 'Normal charging continues while identification waits, without a short charging timeout. Charging will pause briefly as soon as enough evidence is available, if a pause is needed.',
  };
  if (identification.phase === 'inconclusive') return { label: 'Identification inconclusive', state: 'Inconclusive', activity: 'Identification inconclusive',
    detail: `${({
      'manual-stop': 'A stop instruction interrupted the identification test and keeps priority.',
      'interrupted': 'The active identification test ended without identifying this vehicle.',
      'pause-timeout': 'The vehicle was not identified within the brief pause deadline.',
      'probe-energy-limit': 'The brief charging test reached its energy budget.',
      'probe-time-limit': 'The brief charging test reached its safety time limit.',
      'telemetry-lost': 'The charging test ended because current charger measurements became unavailable.',
    })[identification.reason] ?? 'The identification attempt ended without a conclusive match.'} The current charging choice now applies. No further automatic tests run for this connection. Matching vehicle reports are still accepted until unplugging, including reports that arrive later; choose Identify for an explicit retry when available.` };
  return null;
}
function vehiclePresentation(charger, { now, timezone, calendar = now } = {}) {
  const vehicle = charger.vehicle;
  const identification = identificationPresentation(charger, { now, timezone, calendar });
  const home = vehicle?.homeContext;
  const homeDetail = home?.source === 'last-known'
    ? ` Using BMW’s last confirmed home location from ${chargingTime(home.measuredAt, timezone, calendar)} while its current location is unavailable. Matching charging evidence is still required for this connection.` : '';
  if (vehicle?.state === 'conflict') return { label: 'Vehicle evidence conflicts',
    detail: `Both connections remain separately metered. Use the charger fallback request until the evidence resolves.${identification ? ` ${identification.detail}` : ''}` };
  if (identification) return { label: vehicle?.state === 'identified'
    ? `${vehicle.label} identified`
    : identification.label,
    detail: `${identification.detail}${vehicle?.state === 'identified' ? ` The confirmed ${vehicle.label} association remains available while this connection is checked.` : ' Session battery settings remain available below.'}${homeDetail}` };
  if (vehicle?.state === 'identified') return { label: `${vehicle.label} identified`,
    detail: `${vehicle.label} is associated with this physical charger for the current connection. Vehicle readings carry their own source and quality.${homeDetail}` };
  if (vehicle?.reason === 'awaiting-stop-confirmation' && charger.values?.connected?.value === true)
    return { label: 'BMW identification pending', detail: `BMW is a candidate for this connection. Waiting for matching charging-stop readings from BMW and the charger before confirming it. Configured vehicle defaults remain in use.${homeDetail}` };
  if (vehicle?.state === 'identifying') return { label: 'Identifying vehicle',
    detail: `Checking which vehicle is connected. You can edit current charge, target and usable battery capacity for this connection below.${homeDetail}` };
  if (charger.values?.connected?.value === true) return { label: 'Vehicle unidentified',
    detail: `Configured defaults cover unidentified vehicles, including visitors. You can change current charge, target and usable battery capacity for this connection below. BMW or Tesla readings take over only after identification.${homeDetail}` };
  return { label: 'Any vehicle', detail: 'This charger accepts any vehicle. Configured defaults are available for visitors; BMW and Tesla readings are used only after identification.' };
}
const notices = value => (Array.isArray(value) ? value : value ? [value] : []).map(item => chargingControlReason(item?.message ?? item?.reason ?? item));
const settingId = (id, key) => `${id}-setting-${key.replaceAll('.', '-')}`;
const get = (object, path) => path.split('.').reduce((value, key) => value?.[key], object);
// One field definition and one renderer serve every charger. The server supplies
// configured defaults and capabilities, including for chargers added later.
export const chargingFields = [
  { key: 'readyBy', label: 'Ready-by time · local', type: 'time', scheduling: true,
    help: 'Plan to reach the target by this local time. Charging may continue afterward.' },
  { key: 'manualSoc', reading: 'soc', label: 'Current charge · %', type: 'number', min: 0, max: 100, step: 0.1, automatic: true,
    help: 'Save a correction for this connection. A newer vehicle reading can replace it.' },
  { key: 'minimumSoc', label: 'Target charge · %', type: 'number', min: 0, max: 100, step: 1, automatic: true,
    help: 'Planning target; the vehicle’s own charging limit still applies.' },
  { key: 'capacityKwh', label: 'Usable battery capacity · kWh', type: 'number', min: 1, max: 300, step: 0.01, automatic: true,
    help: 'Capacity used to estimate charging time and energy.' },
].map(field => ({ type: 'text', ...field }));

export function chargingReadingTime(value, timezone = 'Europe/Helsinki', { compact = false, now = Date.now() } = {}) {
  if (!validTime(value)) return 'Time unknown';
  const showYear = !compact || dateKey(value, timezone).slice(0, 4) !== dateKey(now, timezone).slice(0, 4);
  return new Intl.DateTimeFormat('en-GB', { timeZone: timezone, day: 'numeric', month: 'short', ...(showYear ? { year: 'numeric' } : {}),
    hour: '2-digit', minute: '2-digit' }).format(new Date(value));
}

function householdReferenceText(reference, now) {
  if (!reference) return 'Household reference details are not available yet.';
  const hasReference = finite(reference.nights) && reference.nights > 0;
  if (reference.loading && !hasReference) return 'Preparing household history. A confirmed schedule stays in effect; otherwise charging is allowed while the forecast is prepared.';
  if ((reference.unavailable || reference.error) && !hasReference) return 'Household history could not be prepared. A confirmed schedule stays in effect; otherwise charging is allowed while preparation retries.';
  if (reference.noHistory) return 'No usable household reference yet; zero other household load is assumed.';
  const count = reference.nights;
  const countText = finite(reference.minimumNights) && reference.minimumNights < count ? `${reference.minimumNights}–${count}` : count;
  const parts = [finite(count) ? `${countText} comparable ${count === 1 ? 'night' : 'nights'}` : 'Comparable household history'];
  if (reference.limited) parts.push('early estimate');
  if (Array.isArray(reference.temperatureRangeC) && reference.temperatureRangeC.length === 2
    && reference.temperatureRangeC.every(finite)) parts.push(`${number(reference.temperatureRangeC[0])} to ${number(reference.temperatureRangeC[1], '°C')}`);
  if (validTime(reference.oldestAt) && now - Number(reference.oldestAt) > 180 * 86400_000) parts.push('includes older seasonal readings');
  if (reference.unknownCharger2) parts.push('older readings may include unmeasured charging');
  if (reference.retrospectiveVoltage) parts.push('older current readings use the first usable voltage estimate retrospectively');
  if (reference.missingHours > 0) parts.push('zero other load for hours without any usable reference');
  if (reference.loading) parts.push('refreshing the reference');
  else if (reference.unavailable || reference.error) parts.push('last reference retained while refresh retries');
  return `${parts.join(' · ')}.`;
}

export function chargerDisplay(charger, { now = Date.now(), timezone = 'Europe/Helsinki', assumptions = {}, calendar = now } = {}) {
  const values = charger.values ?? {}, settings = charger.settings ?? {}, control = charger.control ?? {};
  const plan = charger.plan ?? {}, forecast = charger.forecast ?? {}, soc = values.soc ?? {};
  const currentAssumption = (plan.assumptions ?? []).find(item => item.code === 'maximum-available-current'
    && finite(item.maximumCurrentA) && item.maximumCurrentA >= 0);
  const time = value => chargingTime(value, timezone, calendar);
  const connected = values.connected?.available === false ? null : values.connected?.value;
  const charging = connected === true && values.charging?.available !== false && values.charging?.value === true;
  const powerKnown = values.powerKw?.available !== false && finite(values.powerKw?.value);
  const supported = charger.capabilities?.scheduling === true, enabled = supported && settings.enabled === true;
  const sessionPause = chargingSessionPause(charger);
  const chargeNow = connected === true && charger.request?.chargeNow === true;
  const identificationActive = connected === true && charger.identification?.active === true;
  const identificationInProgress = connected === true && chargingIdentificationInProgress(charger);
  const transactionWaiting = enabled && chargingTransactionWaiting(charger);
  const startUnconfirmed = control.errorCode === 'charger-start-unconfirmed';
  const phase = control.phase ?? '', manual = enabled || chargeNow || identificationActive ? control.manual : null;
  const unknownInstruction = ['unknown', 'takeover-unconfirmed'].includes(manual?.kind);
  const takeoverUnconfirmed = manual?.kind === 'takeover-unconfirmed';
  const currentAdjustmentOnly = control.scheduleConfirmed === true && control.currentAdjustment?.pending === true;
  const uncertain = (enabled || chargeNow || identificationActive) && ((!currentAdjustmentOnly && ['uncertain', 'ownership-uncertain', 'unavailable', 'pause-unconfirmed'].includes(phase))
    || chargingConfirmationMissing(charger) || phase === 'unconfirmed' && (chargeNow || identificationActive || control.owned || control.execution)
    || !currentAdjustmentOnly && Boolean(control.errorCode) || unknownInstruction);
  const yielded = (enabled || chargeNow || identificationActive) && (['yielded', 'manual'].includes(phase) || Boolean(manual));
  const activeManual = yielded && !unknownInstruction;
  const handoverUnconfirmed = supported && control.handoverConfirmed === false;
  const released = (enabled || chargeNow) && ['released', 'charging'].includes(phase);
  const provisional = enabled && phase === 'provisional';
  const owned = enabled && !yielded && control.confirmed !== false ? control.owned : null;
  const execution = enabled && !yielded ? control.execution : null;
  const ownedPeriods = (execution?.periods ?? owned?.periods ?? []).filter(period => validTime(period.startAt));
  const ownedStart = validTime(owned?.startAt) ? owned.startAt : ownedPeriods[0]?.startAt;
  const estimateOnly = Boolean(currentAssumption && (uncertain || identificationActive));
  const periods = ownedPeriods.length ? ownedPeriods : ownedStart != null ? [{ startAt: ownedStart, endAt: null }]
    : !yielded && (!uncertain || estimateOnly || transactionWaiting || startUnconfirmed) ? (plan.periods ?? []).filter(period => validTime(period.startAt)) : [];
  const scheduledPeriods = periods.length > 1 || periods.some(period => validTime(period.endAt));
  const currentPeriod = periods.find(period => Number(period.startAt) <= now && (!validTime(period.endAt) || Number(period.endAt) > now));
  const nextPeriod = periods.find(period => Number(period.startAt) > now);
  const betweenPeriods = !currentPeriod && nextPeriod && periods.some(period => Number(period.startAt) <= now);
  const confirmedRevision = Boolean(execution?.planId) && execution.planId === plan.id;
  const revisionPending = !confirmedRevision && ownedStart != null && (ownedPeriods.length > 0 && Array.isArray(plan.periods)
    ? JSON.stringify(ownedPeriods.map(p => [p.startAt, p.endAt])) !== JSON.stringify(plan.periods.map(p => [p.startAt, p.endAt]))
    : validTime(plan.startAt) && Number(ownedStart) !== Number(plan.startAt));
  const nativeStart = values.scheduledStartAt?.value, nativeEnd = values.scheduledEndAt?.value;
  const endKind = charger.scheduledEndKind ?? charger.telemetry?.scheduledEndKind ?? values.scheduledEndAt?.kind;
  const nativeStops = ['enforced', 'scheduled-stop'].includes(endKind);
  const progress = charger.progress ?? {};
  const retainedVehicleReference = progress.retainedVehicleReference === true && finite(progress.referenceSoc?.value);
  const referenceSoc = retainedVehicleReference ? { ...progress.referenceSoc, available: true } : soc;
  const creditedGridKwh = progress.deliveredGridKwh ?? progress.creditedGridKwh;
  const hasProgress = finite(creditedGridKwh) && creditedGridKwh > 0;
  const estimatedSoc = currentChargeEstimate(charger) !== null;
  const incompleteChargeEstimate = estimatedSoc && progress.basis?.energyCoverageIncomplete === true;
  const target = chargingTargetStatus(charger), deviceHoldOnly = chargingDeviceHoldOnly(charger);
  const requiredGridKwh = target.remaining, targetReached = target.reached;
  const minimum = values.minimumSoc?.value, socKnown = finite(soc.value) && (soc.available || soc.source === 'manual-fallback');
  const forecastAbsent = Object.hasOwn(charger, 'forecast') && charger.forecast === null;
  const finishAt = forecastAbsent ? null : Object.hasOwn(forecast, 'finishAt') ? forecast.finishAt : plan.finishAt;
  const currentFinish = validTime(finishAt) && Number(finishAt) > now;
  const manualStart = manual?.startsAt ?? manual?.startAt ?? nativeStart;
  const manualEnd = manual?.windowEndAt ?? manual?.endsAt ?? manual?.endAt ?? (nativeStops ? nativeEnd : null);
  const resumeAt = manual?.resumeAt ?? manual?.expiresAt ?? manualEnd;
  const hasManualWindow = activeManual && manual?.kind === 'window' && validTime(manualEnd ?? resumeAt);
  const cycleCapped = validTime(manualEnd) && validTime(resumeAt) && Number(resumeAt) < Number(manualEnd);
  const window = (start, end, includePastStart = false) => {
    if (!validTime(start) || !includePastStart && Number(start) <= now) return `until ${time(end)}`;
    const endTime = dateKey(start, timezone) === dateKey(end, timezone) ? time(end).match(/\d{2}:\d{2}$/)?.[0] : time(end);
    return `${time(start)}–${endTime}`;
  };
  const resumption = !validTime(resumeAt) ? '' : !enabled
    ? `${Number(resumeAt) <= now ? 'Manual priority ended; waiting for charger confirmation' : `Manual window ends ${time(resumeAt)}`}. Automatic charging remains off.`
    : Number(resumeAt) <= now ? 'Manual priority expired; automatic handover awaiting confirmation.'
      : `Automatic control resumes ${time(resumeAt)}${cycleCapped ? ' at the ready-by boundary' : ''}.`;
  const identification = identificationPresentation(charger, { now, timezone, calendar });
  let state = connected === false ? 'Not connected' : connected === true ? 'Connected' : 'Connection unknown';
  let event = '', eventAt = null, eventKind = null, activityTiming = null;
  let pauseUnconfirmed = false;
  if (sessionPause) {
    state = sessionPause.label; event = sessionPause.label; eventKind = 'manual';
  } else if (connected !== true) {
    event = activeManual && resumption ? resumption.replace(/\.$/, '') : enabled ? connected === false ? 'Automatic charging is ready for the next connection' : 'Waiting for charger readings'
      : supported ? 'Automatic charging is off' : 'Monitoring';
  } else if (identification?.recovery && !yielded) {
    state = identification.label; event = identification.activity;
  } else if (targetReached && !uncertain && !handoverUnconfirmed && !identificationInProgress && !yielded
    && !charger.error && !control.errorCode && (!control.pending || currentAdjustmentOnly)) {
    state = charging ? 'Charging' : target.label;
    event = charging ? `${powerKnown ? `${number(values.powerKw.value, 'kW')} now` : 'Charging now'} · ${target.label.toLowerCase()}` : target.label;
  } else if ((identificationInProgress || identificationActive && !enabled && !chargeNow) && !yielded && !uncertain && !handoverUnconfirmed) {
    state = identification.label;
    event = identification.activity;
  } else if (chargeNow && !charging && !uncertain && !yielded) {
    state = 'Charge now selected'; event = 'Charging requested until unplugging'; eventKind = 'manual';
  } else if (takeoverUnconfirmed) {
    state = charging ? 'Charging' : 'Handover unconfirmed'; event = 'Handover unconfirmed';
  } else if (activeManual && validTime(resumeAt) && Number(resumeAt) <= now) {
    state = charging ? 'Charging' : 'Handover pending';
    event = charging && powerKnown ? `${number(values.powerKw.value, 'kW')} now` : enabled ? 'Automatic handover pending' : 'Charger handover pending';
  } else if (activeManual) {
    state = charging ? hasManualWindow ? 'Charging · manual schedule' : 'Charging · manual control' : hasManualWindow ? 'Manual schedule' : 'Manual control';
    event = `${charging && powerKnown ? `${number(values.powerKw.value, 'kW')} now · ` : ''}${hasManualWindow
      ? `Manual window ${window(manualStart, manualEnd ?? resumeAt)}` : chargingControlLabel(manual?.reason || control.reason, manual?.kind) || 'Other charger instruction active'}`;
    eventAt = validTime(resumeAt) ? Number(manualStart) > now ? manualStart : resumeAt : null; eventKind = 'manual';
  } else if (charging) {
    state = 'Charging'; event = powerKnown ? `${number(values.powerKw.value, 'kW')} now` : 'Charging now';
    if (phase === 'pause-unconfirmed') event += ' · pause awaiting confirmation';
    else if (currentPeriod && validTime(currentPeriod.endAt) && !released) event += ` · pauses ${time(currentPeriod.endAt)}`;
    else if (!enabled && nativeStops && validTime(nativeEnd) && Number(nativeEnd) > now) event += ` · scheduled until ${time(nativeEnd)}`;
    else if (targetReached) event += ` · ${target.label.toLowerCase()}`;
    else if (currentFinish) event += ` · ${number(minimum, '%')} estimated ${time(finishAt)}`;
  } else if (deviceHoldOnly) {
    state = 'Stopped by charger'; event = 'Stopped by charger';
  } else if (ownedStart != null && nextPeriod && !currentPeriod && !released) {
    // A planned gap and an idle vehicle do not confirm the charger's pause.
    pauseUnconfirmed = betweenPeriods && !uncertain && !chargingPauseConfirmedForPeriod(control, nextPeriod);
    state = pauseUnconfirmed ? 'Pause requested' : uncertain ? 'Update unconfirmed' : betweenPeriods ? 'Paused between periods' : 'Scheduled';
    eventAt = nextPeriod.startAt; eventKind = pauseUnconfirmed ? 'proposed' : 'confirmed';
    event = pauseUnconfirmed ? `Next period ${time(eventAt)} · pause awaiting confirmation`
      : `${uncertain ? 'Last confirmed ' : ''}${betweenPeriods ? uncertain ? 'resume' : 'Resumes' : uncertain ? 'start' : 'Starts'} ${time(eventAt)}${revisionPending && !uncertain ? ' · update awaiting confirmation' : ''}`;
  } else if (handoverUnconfirmed) {
    state = 'Handover unconfirmed'; event = 'Waiting for handover confirmation';
  } else if (startUnconfirmed) {
    state = 'Charging did not start';
    event = 'No transaction confirmed · choose Charge now to retry';
  } else if (transactionWaiting) {
    state = 'Waiting for charging approval';
    eventAt = nextPeriod?.startAt ?? (validTime(plan.startAt) && Number(plan.startAt) > now ? plan.startAt : null);
    eventKind = 'proposed';
    event = eventAt ? `Planned start ${time(eventAt)} · charging approval pending` : 'Waiting for charging approval';
    if (eventAt) activityTiming = { label: 'Start pending approval', value: time(eventAt).replace(/^tomorrow/, 'Tomorrow') };
  } else if (uncertain) {
    state = 'Control unavailable'; event = 'Waiting for charger confirmation';
  } else if (released || provisional || (owned || execution) && currentPeriod) {
    event = values.charging?.available !== false && values.charging?.value === false ? 'Connected · not charging' : 'Charging status unavailable';
    if (validTime(finishAt) && Number(finishAt) > now && requiredGridKwh > 0) event += ` · ${number(minimum, '%')} estimated ${time(finishAt)}`;
  } else if (enabled && validTime(nextPeriod?.startAt ?? plan.startAt) && Number(nextPeriod?.startAt ?? plan.startAt) > now) {
    eventAt = nextPeriod?.startAt ?? plan.startAt; eventKind = 'proposed'; event = `Proposed start ${time(eventAt)}`;
  } else if (!enabled && validTime(nativeStart) && Number(nativeStart) > now) {
    eventAt = nativeStart; eventKind = 'vehicle';
    event = nativeStops && validTime(nativeEnd) ? `Scheduled ${window(nativeStart, nativeEnd)}` : `Scheduled start ${time(nativeStart)}`;
  } else if (enabled && control.reason && !['within-limit', 'charge-now'].includes(control.reason)) event = chargingControlLabel(control.reason);
  else event = values.charging?.available !== false && values.charging?.value === false ? 'Connected · not charging' : 'Charging status unavailable';
  if (handoverUnconfirmed && !sessionPause) state = 'Handover unconfirmed';
  const showMetrics = connected === true;
  const defaults = charger.defaults;
  const defaultsPreview = !showMetrics && defaults && [defaults.manualSoc, defaults.minimumSoc, defaults.capacityKwh].every(finite)
    && /^([01]\d|2[0-3]):[0-5]\d$/.test(defaults.readyBy)
    ? { soc: number(defaults.manualSoc, '%'), minimum: number(defaults.minimumSoc, '%'),
      capacity: number(defaults.capacityKwh, 'kWh'), readyBy: defaults.readyBy } : null;
  const showPlan = !sessionPause && enabled && showMetrics && (!identificationInProgress || estimateOnly) && !yielded && (!uncertain || ownedStart != null || estimateOnly || transactionWaiting || startUnconfirmed);
  const currentForecast = forecastAbsent || Object.hasOwn(forecast, 'feasible') ? forecast : plan;
  const deadlineAt = plan.deadlineAt ?? charger.deadlineAt;
  const risk = showPlan && !targetReached
    && (currentForecast.feasible === false && currentForecast.reason === 'insufficient-time'
    || currentFinish && validTime(deadlineAt) && Number(finishAt) > Number(deadlineAt));
  const deadline = !sessionPause && showMetrics && enabled && !yielded && validTime(deadlineAt) ? `Ready by ${time(deadlineAt)}` : '';
  const readiness = !deadline ? '' : targetReached ? target.label
    : risk ? `${number(minimum, '%')} by ready-by is at risk`
      : currentForecast.feasible === true && currentFinish && !uncertain && !pauseUnconfirmed && !revisionPending && !identificationInProgress
        ? currentAssumption ? 'Estimated on time at assumed current' : 'Expected on time'
        : estimateOnly ? 'Estimate only · control unconfirmed' : 'Readiness being checked';
  const readingTime = showMetrics && vehicleCharge(referenceSoc) ? validTime(referenceSoc.measuredAt) ? `Charge measured ${chargingReadingTime(referenceSoc.measuredAt, timezone)}`
    : validTime(referenceSoc.receivedAt) ? `Charge received ${chargingReadingTime(referenceSoc.receivedAt, timezone)} · measurement time unavailable` : 'Charge measurement time unavailable' : '';
  const rows = [];
  if (sessionPause) rows.push(['Pause', sessionPause.label, sessionPause.detail],
    ['Pause requested', chargingReadingTime(sessionPause.requestedAt, timezone)]);
  for (const [field, label] of [[values.minimumSoc, 'Target'], [values.capacityKwh, 'Battery capacity']]) {
    if (showMetrics && field?.retainedForSession === true) rows.push([`${label} reference`,
      `${number(field.value, label === 'Target' ? '%' : 'kWh')} · last vehicle value`,
      `Last vehicle ${label.toLowerCase()} retained for this connection; current vehicle data is unavailable.${validTime(field.measuredAt) ? ` Measured ${chargingReadingTime(field.measuredAt, timezone)}.` : ''}`]);
  }
  if (currentAdjustmentOnly) rows.push(['Current adjustment', chargingControlReason(control.currentAdjustment.reason) || 'Awaiting current-setting confirmation. The accepted schedule remains in effect.']);
  if (showPlan && typeof plan.usesForecast === 'boolean') rows.push(['Plan prices', plan.usesForecast ? 'Includes forecast prices' : 'Published prices',
    'All-in electricity prices include spot price, margin, electricity tax, transfer and VAT. Published prices take precedence; fresh forecasts fill unpublished times when enabled. Both ordinary and extra-day planning apply an uncertainty allowance of about 2.5–10 c/kWh to forecast-priced energy when choosing periods; it grows with the predicted price. Displayed electricity costs exclude this planning allowance. Forecast prices and periods may change.']);
  if (showPlan && currentAssumption) rows.push(['Planning current', `Up to ${number(currentAssumption.maximumCurrentA, 'A per phase')} assumed · shared capacity may reduce it`]);
  if (activeManual && validTime(manual.detectedAt)) rows.push(['Manual change noticed', chargingReadingTime(manual.detectedAt, timezone)]);
  if (charging && values.actualCurrentA?.available !== false && finite(values.actualCurrentA?.value)) rows.push(['Drawing now', number(values.actualCurrentA.value, 'A per phase')]);
  if (charger.capabilities?.externalLoadBalancing && finite(values.availableCurrentA?.value))
    rows.push(['Last reported Equalizer allowance', `${number(values.availableCurrentA.value, 'A per phase')}${validTime(values.availableCurrentA.measuredAt)
      ? ` · ${time(values.availableCurrentA.measuredAt)}` : validTime(values.availableCurrentA.receivedAt) ? ` · received ${time(values.availableCurrentA.receivedAt)}` : ''}`]);
  if (finite(values.maximumCurrentA?.value)) rows.push(['Charging limit', number(values.maximumCurrentA.value, 'A per phase')]);
  if (showPlan && requiredGridKwh > 0 && finite(forecast.powerKw) && finite(forecast.shortfallGridKwh)
    && typeof forecast.feasible === 'boolean')
    rows.push(['Forecast charging power', `${number(forecast.powerKw, 'kW')} average during planned periods`]);
  if (showPlan) for (const load of assumptions.competingLoads ?? []) {
    if (load.chargerId === charger.id || load.known !== true || !validTime(load.startAt) || !validTime(load.endAt)
      || Number(load.endAt) <= now || validTime(plan.deadlineAt ?? charger.deadlineAt) && Number(load.startAt) >= Number(plan.deadlineAt ?? charger.deadlineAt)
      || !finite(load.powerKw) || load.powerKw <= 0) continue;
    rows.push(['Other scheduled charging', `${load.label ?? human(load.chargerId)} · ${Number(load.startAt) > now ? `starts ${time(load.startAt)} · ` : ''}${number(load.powerKw, 'kW')} until about ${time(load.endAt)}`]);
  }
  if (showMetrics && hasProgress) rows.push(['Delivered since starting charge', `${number(creditedGridKwh, 'kWh')} from the grid`]);
  if (showMetrics && vehicleCharge(referenceSoc)) {
    const measured = validTime(referenceSoc.measuredAt), received = validTime(referenceSoc.receivedAt);
    const stamp = measured || received
      ? `${measured ? 'Measured' : 'Received'} ${chargingReadingTime(measured ? referenceSoc.measuredAt : referenceSoc.receivedAt, timezone, { compact: true, now })}`
      : 'Measurement time unavailable';
    rows.push(['Last reported battery level', `${number(referenceSoc.value, '%')} · ${sourceLabel(referenceSoc, charger.vehicle)}\n${stamp}`,
      `${readingTime}.\n\nThis is the last charge reported by the vehicle.${estimatedSoc ? ' The main charge estimate adds measured energy delivered after this reference, allowing for charging losses.' : ' A later vehicle reading or measured charging energy can update the displayed charge.'} The reference can be newer than plugging in; it is not necessarily the session’s starting charge.`]);
  } else if (showMetrics && estimatedSoc && finite(soc.value)) rows.push([manualChargeReference(soc) ? 'Manual starting charge' : 'Configured starting charge', number(soc.value, '%'),
    `The estimate starts from the ${chargeReferenceLabel(soc)} and adds measured charging energy, allowing for losses. Edit Current charge in Session settings to set a new reference.`]);
  if (showPlan && !released && !charging && finite(plan.costCents) && !uncertain && !revisionPending) {
    rows.push(['Estimated cost to target', `€${(plan.costCents / 100).toFixed(2)}`]);
    if (periods.length > 1 && finite(plan.savingsCents) && plan.savingsCents > 0) rows.push(['Saving from pauses', `€${(plan.savingsCents / 100).toFixed(2)} compared with one continuous period`]);
  }
  const showPeriods = showPlan && !released && (!provisional || scheduledPeriods);
  const periodRows = showPeriods ? periods.map((period, index) => [`Period ${index + 1}`, validTime(period.endAt)
    ? window(period.startAt, period.endAt, true) : `${time(period.startAt)} onwards · vehicle finishes naturally`]) : [];
  const periodCount = showPeriods && periods.length > 1 ? `${periods.length} charging periods${ownedPeriods.length ? '' : ' proposed'}` : '';
  const fallbackNotice = /manual (?:fallback|battery level|minimum)|remembered manual|assumes? (?:0|20)%|phase count is known|preview assumes the vehicle/i;
  const shortfall = currentForecast.shortfallGridKwh;
  const shortfallNote = risk && finite(shortfall) && shortfall > 0 && finite(minimum) && deadline
    ? `Forecast is ${shortfall < 0.1 ? 'less than 0.1 kWh' : number(shortfall, 'kWh')} short of the ${number(minimum, '%')} target by ${deadline.replace(/^Ready by /, '')}.` : '';
  const notes = !sessionPause && enabled && showMetrics && !yielded && !uncertain
    ? [...new Set([...notices(plan.warnings), ...notices(forecast.warnings)])].filter(note => !fallbackNotice.test(note)
      && !(shortfallNote && /predicted charging capacity cannot deliver/i.test(note))
      && !(targetReached && /cannot deliver|insufficient.*time|target at risk/i.test(note))
      && !(currentForecast !== plan && currentForecast.feasible !== false && /cannot deliver|insufficient.*time|target at risk/i.test(note))) : [];
  if (shortfallNote && !uncertain) notes.push(shortfallNote);
  if (!sessionPause && enabled && showMetrics && currentAssumption && !yielded)
    notes.push('The forecast assumes maximum available charging current within shared property capacity. Actual delivery and completion remain estimates.');
  if (showPlan && estimateOnly)
    notes.push('These periods are proposed. Charger control must be confirmed before the schedule can be applied.');
  if (showPlan && revisionPending && !estimateOnly && !sessionPause)
    notes.push('The revised charging plan is awaiting confirmation. The periods shown are the last accepted plan.');
  let problem = uncertain || handoverUnconfirmed || !currentAdjustmentOnly
    && (control.pending || control.errorCode || ['uncertain', 'ownership-uncertain', 'pause-unconfirmed'].includes(phase))
    ? chargingUnconfirmedDetail(charger) || 'The charger instruction could not be confirmed. Another reading will be requested.' : '';
  if (pauseUnconfirmed) problem = 'The pause between charging periods has not been confirmed. Waiting for a fresh charger instruction and reading.';
  if (sessionPause?.unconfirmed) problem = sessionPause.detail;
  if (control.reason === 'identification-resume-required') problem = 'Review the charger pause under Identification below.';
  if (charger.error) {
    const errors = { 'charging-adapter-unavailable': supported
    ? 'The charger connection is unavailable. Automatic control is waiting for a connection.'
    : 'The vehicle connection is unavailable. Waiting for fresh charging readings.',
    'charging-reconciliation-unavailable': 'The charger schedule could not be confirmed. The last instruction may still be active; another reading will be requested.',
    'charging-planning-unavailable': 'The charging forecast could not be updated. The last confirmed instruction remains in effect; planning will retry.' };
    problem ||= Object.hasOwn(errors, charger.error) ? errors[charger.error] : chargingControlReason(charger.error);
  }
  const missed = control.lastMissedTransition;
  if (enabled && showMetrics && !yielded && validTime(missed?.pauseAt) && validTime(missed?.resumeAt))
    notes.push(`Planned pause ${window(missed.pauseAt, missed.resumeAt, true)} was not confirmed; charging may have continued.`);
  const vehicleNotes = [];
  const recordedVehicleFeed = charger.readOnly === true && charger.recorded === true || charger.mqtt?.reason === 'read-only-snapshot';
  const storage = vehicleObservationAdmissionStatus(charger.mqtt?.reason);
  const feedReason = charger.mqtt?.reason && !['awaiting-mqtt', 'awaiting-subscription', 'awaiting-report', 'idle', 'asleep'].includes(charger.mqtt.reason)
    ? storage?.cause ?? chargingVehicleFeedReason(charger.mqtt.reason) : '';
  if (showMetrics && recordedVehicleFeed) vehicleNotes.push('Recorded vehicle snapshot. Readings retain their original times; estimates are shown as recorded.');
  else if (showMetrics && retainedVehicleReference) vehicleNotes.push(`Vehicle readings are unavailable${feedReason ? ` (${feedReason})` : ''}. The estimate uses the last vehicle charge and measured energy for this connection. Edit Current charge in Session settings to set a new reference.`);
  else if (showMetrics && storage) vehicleNotes.push(storage.detail);
  else if (showMetrics && feedReason) vehicleNotes.push(`Vehicle feed: ${feedReason}. The last valid reading keeps its original timestamp.`);
  if (showMetrics && progress.basis?.energyCoverageIncomplete) vehicleNotes.push(progress.estimatedSoc >= 100
    ? 'Energy measurements have gaps. Recorded added energy may be low.'
    : 'Energy measurements have gaps. The charge estimate may be low.');
  // Recorded scope is informational; missing energy remains a limitation.
  notes.push(...(recordedVehicleFeed ? vehicleNotes.slice(1) : vehicleNotes));
  const controlDetail = !supported ? 'This integration supports monitoring only.'
    : sessionPause ? `Automatic charging remains ${enabled ? 'on' : 'off'}. The pause applies until unplugging; changing this switch does not resume charging.`
    : activeManual ? `Automatic charging remains ${enabled ? 'on' : 'off'} while another charger instruction has priority.${resumption ? ` ${resumption}` : ''}`
      : provisional && scheduledPeriods ? `${ownedPeriods.length ? 'The accepted charging periods remain in effect.' : 'The charging periods are proposed.'} ${risk ? 'The target by ready-by is at risk.' : 'Completion is being reassessed.'}`
        : provisional ? 'Charging is allowed for now. The forecast is being updated; economical periods can still be scheduled when it improves.'
      : 'Choose lower-cost charging periods to reach the target by the ready-by time. This choice stays in effect until changed.';
  const provider = charger.provider ?? charger.telemetry?.provider;
  const shelly = provider === 'shelly-evse', easee = provider === 'easee';
  const localEasee = easee && (control.kind === 'ocpp-tx-pause'
    || control.snapshot?.transport === 'ocpp' || charger.telemetry?.transport === 'ocpp');
  const cloudEasee = easee && !localEasee;
  const pauseRecovery = shelly
    ? 'Pauses set by this application do not expire on the charger. If this application stops or loses contact with Shelly, charging may remain paused until control returns or you resume it in Shelly. Charging that is already running may continue past a planned pause.'
    : localEasee
      ? 'An installed scheduling pause expires automatically on the charger at its release time, even if this application loses contact. Pause charging has no timed expiry: it holds this connection until unplugging or a later resume instruction. Charger, vehicle and Equalizer limits still apply. New charging sessions need this application for authorization; scheduling pause expiry does not return the charger to cloud control.'
      : cloudEasee
        ? 'For automatic scheduling, an installed one-off start ends the pause at its scheduled time even if this application loses contact. Pause charging instead holds this connection until unplugging or a later resume instruction, with no timed expiry. Charger and vehicle limits still apply.' : null;
  const recorded = charger.readOnly === true && charger.recorded === true;
  const recordedEfficiency = charger.configuration?.efficiency;
  const energyAssumption = recorded
    ? finite(recordedEfficiency) && recordedEfficiency > 0 && recordedEfficiency <= 1
      ? `The recorded snapshot assumed ${number((1 - recordedEfficiency) * 100, '%')} charging loss (${number(recordedEfficiency * 100, '%')} efficiency). Its energy and cost estimates are shown as recorded, without recalculation.`
      : 'The original charging-loss assumption is unavailable in this recorded snapshot. Its energy and cost estimates are shown as recorded, without recalculation.'
    : `Charging loss is fixed at ${number(CHARGING_LOSS_FRACTION * 100, '%')} of grid energy (${number(CHARGING_EFFICIENCY * 100, '%')} reaches the battery). Grid energy and cost estimates include these losses.`;
  const explanations = [
    ['Vehicle identification', vehiclePresentation(charger, { now, timezone, calendar }).detail],
    ['Readings & fallbacks', 'An identified vehicle supplies charge, target and usable capacity when available. Missing values use retained readings for this connection where available, otherwise configured defaults. Save edits to replace those values until unplugging. A newer vehicle charge reading can replace a saved manual starting charge. Unsaved edits stay as entered. Measurement and receipt times are labeled separately; an old reading keeps its original timestamp.'],
    ['Target & completion', 'Target is the choice saved for this connection, otherwise the applicable vehicle target or configured default. It is used for planning and does not change the vehicle’s own charge limit. Est. target forecasts when that charge level will be reached; it is not a command to stop charging. Estimated charging cost combines recorded cost since plugging in with the cost of remaining energy. Further charging can increase the cost after the target is reached.'],
    ['Charging progress', 'Current charge is estimated from the latest vehicle reading, saved manual reference or configured starting charge, plus measured charging energy. The estimate allows for charging losses and usable capacity. Added energy covers the whole connection and is not reset by new battery readings. Missing energy is excluded. Charging and the estimate can continue beyond the target. Update Current charge after driving if vehicle readings are unavailable.'],
    ['Energy estimate', `Three-phase charging is assumed. Forecasts use saved smoothed voltage estimates for each phase, with fresh local readings used provisionally while those estimates are established. ${energyAssumption}`],
  ];
  if (!supported) explanations.push(
    ['Monitoring', 'This integration observes charging and estimates progress. Set charging schedules and current limits in the vehicle or charger controls. This page cannot start, pause or schedule charging, and has no automatic ready-by deadline.'],
    ['Native schedule', 'Vehicle and charger native constraints remain separate from the planning request. A forecast completion is not a scheduled stop.'],
  );
  if (supported) explanations.push(
    ['Ready-by time', 'The configured or connection-specific local time is the deadline for reaching the target. The estimated target time shows the current forecast; readiness compares that forecast with the deadline. Ready-by is not a scheduled stop.'],
    ['Price planning', `The planner chooses economical charging periods to reach the target by ready-by, with planned pauses of at least 10 minutes. ${easee ? 'New prices can pause automatic charging for cheaper periods if the target is still unmet, ready-by can still be met, and the remaining charge costs less. Charging runs at least 15 minutes before such a pause. ' : ''}Manual charging instructions keep priority. The final period stays open: reaching the target or ready-by time does not stop charging. Estimates cover reaching the requested target.`],
    ['Prices & uncertainty', 'Ordinary planning and one extra day use the same all-in electricity prices: spot price, margin, electricity tax, transfer and VAT. Published prices always take precedence. Fresh forecasts fill unpublished times when enabled; unavailable forecasts are not invented. For each forecast-priced kWh, both plans add an uncertainty allowance of about 2.5–10 c/kWh, larger for higher predicted prices, when choosing periods. This favors published prices when the expected saving is small. The allowance is not an electricity charge and is excluded from displayed costs and savings. New prices can change the plan and its estimated cost.'],
    ['One extra day', 'Open the comparison to see the estimated effect of one more calendar day at the same local ready-by time. Both plans use the same prices, uncertainty treatment, target and shared priority. The other charger keeps its deadline; any change in its cost is shown separately. Comparison costs cover remaining energy, including charging losses. The card’s estimated charging cost also includes energy already delivered. Opening or refreshing the comparison changes no deadline.'],
    ['Allowing or cancelling a day', 'Allow one extra day extends only this connection’s deadline. Charging can still happen sooner, and savings are not guaranteed. Before the earlier deadline, Cancel extra day restores it, with best-effort charging if it can no longer be met. At the earlier deadline, the +1 day marker disappears and the approved deadline stays in effect. Only then can you allow another day. Editing Ready by replaces the allowance; unplugging ends it. Losing price forecasts does not undo an approved day.'],
    ['Period transitions', cloudEasee
      ? 'Installing planned pauses and next starts requires this application and the Easee cloud. Easee shows the current instruction; this page shows all planned periods. If contact is lost, an open period may continue past a planned pause. A confirmed schedule does not by itself confirm a physical pause. Missed or unconfirmed transitions are reported when contact resumes.'
      : localEasee
        ? 'Each new scheduling pause needs this application and the local charger connection. The charger receives an expiring zero-current restriction for the current connection. Later pauses may be missed if contact is lost. The page shows planned periods, confirmed restrictions and physical charging activity separately.'
        : `${shelly ? 'Automatic charging can use several charging periods with pauses between them. Each pause and restart needs this application and a working MQTT connection to Shelly. ' : ''}Proposed periods and confirmed charger instructions are kept separate. Actual charging activity is shown separately from command confirmation.`],
    ...(pauseRecovery ? [['Pause recovery', pauseRecovery]] : []),
    ['Household forecast', 'Property consumption is reduced by known charging, then matched to local hours and outdoor conditions. A couple of usable nights can begin the estimate. Recent similar nights carry more weight, while older cold-weather readings remain useful when those conditions return. Broader history is used when close matches are scarce; zero other load is assumed only when no usable reference exists.'],
    ['Current reference', householdReferenceText(assumptions.householdReference, now)],
    ['Other charging', 'A physically charging peer consumes capacity even with automatic scheduling off. Its continuing demand remains reserved when its stop is unknown. Household forecasting subtracts each physical charger once.'],
    ['Manual priority', 'With Automatic charging on, plugging in starts a new automatic charging plan and replaces existing charger schedules. Later charger instructions take priority for that connection and survive an application restart. A schedule with a confirmed end can return to automatic scheduling when it ends. Charger and vehicle limits still apply.'],
    ['Pause charging', 'Pause charging requests a stop and holds this connection until unplugging, with Automatic charging on or off. It ends Charge now and keeps the Automatic preference. Charge now or Use automatic can resume earlier, as can a later observed external Resume. The pause survives application restart and network reconnection. Check charger feedback to confirm the stop.'],
    ['Use automatic', 'The “Use automatic” button in Charging controls replaces the current charger instruction with automatic scheduling, enables Automatic charging and ends Charge now. It also clears a pause selected here. Charger schedules stay disabled until changed in the charger controls, including after unplugging or restart. Charging may wait for a lower-cost period. The button appears when another instruction has priority and the charger is ready to confirm the change. A newer external instruction takes priority again.'],
    ['Charger confirmation', 'A requested change remains pending until the charger confirms its settings. Charging measurements show whether charging has actually started or paused. Charging permission can remain active while the vehicle draws no power. Failed or unconfirmed changes remain visible for review.'],
    ['Automatic charging', `Automatic charging and shared priority stay in effect until changed, including after unplugging and restart. The switch changes the scheduling preference without replacing other charger instructions. Turning it off stops price scheduling without sending a stop instruction. ${shelly && charger.capabilities?.currentControl ? 'The configured current limiter can remain active and may still pause charging.' : shelly ? 'The charger’s own current limits and schedules remain in effect.' : 'Releasing this application’s own delay can let the vehicle resume charging. Check the handover and the current charging measurements.'}`],
    ['Charge now', 'The “Charge now” button requests immediate charging with automatic scheduling on or off. It stays on until you turn it off or unplug, or a later pause or external Stop takes priority. Turning it off returns to automatic scheduling and enables Automatic charging if needed. It clears a pause selected here and replaces the displayed external Stop or supported charger schedule. Existing current choices, vehicle limits and protection still apply.'],
    ['Unavailable data', `An unknown charging current uses the charger’s maximum within forecast shared property capacity to select lower-cost periods. Unknown vehicle restrictions are not invented. Known limits still apply; assumptions do not grant command permission. Missing prices or property-capacity evidence, or an actual readiness shortfall, can require a separate fallback. ${shelly ? 'The live current limiter retains its own configured fallback and native restrictions. ' : ''}A disabled charger, fault or authorization requirement must be resolved first. Failed or uncertain changes remain visible until reconciled.`],
  );
  if (charger.capabilities?.externalLoadBalancing) {
    const limiter = provider === 'easee' ? 'Equalizer' : 'the external load balancer';
    const basis = ({
      'observed-budget': `The forecast infers available supply from ${limiter} and property readings, then applies expected household use.`,
      'observed-lower-bound': `The forecast uses a lower bound inferred from capped readings from ${limiter} and the property; actual headroom may be higher. Expected household use is deducted from that bound.`,
      'equalizer-adjusted': `The forecast replaces current household demand in readings from ${limiter} and the property with expected household use.`,
      'equalizer-live': `Supply-budget evidence is unavailable, so the forecast uses the last reported ${provider === 'easee' ? 'Equalizer allowance' : 'allowance from the external load balancer'} without subtracting household use again.`,
      unavailable: 'A usable supply estimate is still being established.',
    })[assumptions.supply] ?? 'The night forecast combines the available supply with expected household use; the last reported allowance describes current conditions.';
    explanations.push(['Current allocation', `${provider === 'easee' ? 'Equalizer' : 'The external load balancer'} controls the current and protects the property supply. The reported allowance, charger limit and actual draw are separate: a limit does not promise that current is available now. ${supported ? `${basis} ` : ''}The charging limit caps the forecast. Automatic charging does not change the external limits.`]);
  } else if (shelly && supported && charger.capabilities?.currentControl) explanations.push(['Charging current', 'This application adjusts Shelly’s current using the configured supply limits, available measurements and shared charger priority. It respects known vehicle and charger limits and pauses when the available current is below the charging minimum. A confirmed idle stop holds the configured fallback setting while available capacity is still calculated; the current allocation is confirmed before starting. Missing or stale measurements use the configured fallback; this is not a guarantee of property fuse protection. Actual draw can be lower than the selected current.']);
  else explanations.push(['Charging current', `Known vehicle and charger current limits constrain the forecast. When current is unknown, the forecast assumes the charger’s maximum within available shared property capacity. This estimates delivery and completion, not a confirmed current setting. Power is the measured charging rate.${shelly && supported ? ' Vehicle identification can temporarily use the verified minimum current, separately from the household current limiter. The previous setting is restored afterward, respecting newer external instructions.' : charger.capabilities?.currentControl === true ? '' : ' This page does not change charging current.'}`]);
  const socSource = retainedVehicleReference ? `Estimated from last known vehicle charge${hasProgress ? ' and measured energy' : ''}`
    : estimatedSoc ? `Estimated from ${vehicleCharge(soc) ? 'vehicle charge' : chargeReferenceLabel(soc)} and measured energy`
    : vehicleCharge(soc) ? sourceLabel(soc, charger.vehicle) : manualChargeReference(soc) ? 'Manual starting charge' : 'Configured starting charge';
  const targetSource = values.minimumSoc?.retainedForSession === true ? 'Last vehicle target retained for this connection'
    : values.minimumSoc?.source === 'session-request' ? 'Planning target for this connection'
    : values.minimumSoc?.source === 'bmw-target-filter' ? 'BMW target held after conflicting reports'
      : automatic(values.minimumSoc) ? `Target from ${sourceLabel(values.minimumSoc, charger.vehicle)}` : 'Requested target';
  const targetSelection = sessionTargetFor(charger);
  const targetHeld = Boolean(targetSelection && values.minimumSoc?.source === 'bmw-target-filter');
  const targetDetail = targetSelection ? [
    `Selected planning target: ${number(minimum, '%')}${validTime(values.minimumSoc?.measuredAt)
      ? `, measured ${chargingReadingTime(values.minimumSoc.measuredAt, timezone)}`
      : validTime(values.minimumSoc?.receivedAt) ? `, received ${chargingReadingTime(values.minimumSoc.receivedAt, timezone)}; measurement time unavailable` : ''}.`,
    `Latest BMW target report: ${number(targetSelection.raw?.value, '%')}${validTime(targetSelection.raw?.measuredAt)
      ? `, measured ${chargingReadingTime(targetSelection.raw.measuredAt, timezone)}`
      : validTime(targetSelection.raw?.receivedAt) ? `, received ${chargingReadingTime(targetSelection.raw.receivedAt, timezone)}; measurement time unavailable` : '; measurement time unavailable'}.`,
    targetHeld ? 'After BMW reports a change from 100% to a lower target, automatic planning holds the latest target below 100% for this connection and ignores later 100% reports.' : '',
    'Edit the target in Session settings and save to change the plan until unplugging. This does not change the car’s charging limit.',
  ].filter(Boolean).join('\n\n') : '';
  const vehicle = vehiclePresentation(charger, { now, timezone, calendar });
  return { id: charger.id, label: charger.label, sessionPause, target, deviceHoldOnly, state, event, eventAt, eventKind, activityTiming, summary: `${state} · ${event}`, risk, showMetrics, defaultsPreview, vehicle, identification,
    soc: estimatedSoc ? `≈${Math.round(progress.estimatedSoc)} %` : socKnown ? number(soc.value, '%') : 'Unknown', socSource, incompleteChargeEstimate, minimum: number(minimum, '%'),
    minimumSource: targetSource, sources: socSource, targetHeld, targetDetail,
    gridEnergy: `${estimatedSoc && requiredGridKwh > 0 ? '≈' : ''}${number(requiredGridKwh, 'kWh')}`, deadline, readiness, readingTime, periodCount, periodRows,
    priority: activeManual && showMetrics ? resumption : '',
    energyLabel: hasProgress ? 'Grid remaining' : 'Grid to target',
    energyNote: incompleteChargeEstimate ? progress.estimatedSoc >= 100
      ? 'Energy coverage is incomplete. Missing measurements are excluded from the estimate'
      : 'Energy coverage is incomplete. Charge may be higher and remaining energy may be lower than shown'
      : targetReached ? target.detail : 'Includes losses', problem,
    rows, notes: [...new Set(notes)].filter(note => note !== event), vehicleNotes, recordedVehicleFeed, explanations, yielded: activeManual, supported, controlDetail,
    controlReason: [chargingStatusReason(charger), chargingRecordedDetail(charger)].filter(Boolean).join('\n\n') };
}

/** Copies viewed on a later day use dates instead of today and tomorrow. */
const calendarFor = (status, now = status?.now) => status?.sameDay === false ? null : now;

export function chargingDisplay(charging, now = Date.now(), calendar = now) {
  return { chargers: (charging?.chargers ?? []).map(charger => chargerDisplay(charger, { now, calendar,
    timezone: charging.timezone ?? 'Europe/Helsinki', assumptions: charging.coordination?.assumptions })) };
}
export function chargingContext(charging, now = Date.now()) {
  return chargingDisplay(charging, now).chargers.filter(view => view.state === 'Charging' || view.eventAt != null)
    .map(view => `${view.label}: ${view.event}.`).join(' ');
}

export function createChargingPanel({ document, request, beforeRequest = () => {}, onStatus = () => {}, afterRequest = () => {} }) {
  const $ = id => document.getElementById(id), devices = new Map(), listeners = [];
  const timePicker = createChargingTime({ document });
  let status, busy = false;
  const actionMessages = new Map();
  const make = (tag, text = '', className = '', id) => {
    const node = document.createElement(tag); node.textContent = text;
    if (className) node.className = className; if (id) node.id = id; return node;
  };
  const bind = (node, event, action) => { if (!node) return; node.addEventListener(event, action); listeners.push(() => node.removeEventListener(event, action)); };
  const writable = () => Boolean(status?.charging && status.readOnly !== true && status.charging.readOnly !== true && !isReadOnlyReplica(status));
  const sharedPriority = createChargingPriority({ document,
    save: (priority, message) => mutate('/api/charging/settings', {
      associations: Object.fromEntries((status.charging.chargers ?? []).map(charger => [charger.id, charger.association])),
      revision: status.charging.controls.revision, priority,
    }, message, 'Priority saved. It stays in effect until changed.') });
  const flexibility = createChargingFlexibility({ document, request, formatTime: (at, timezone, now) => chargingTime(at, timezone, calendarFor(status, now)),
    save: (id, payload, message) => mutate(`/api/charging/chargers/${encodeURIComponent(id)}/flexibility`, payload, message) });
  const rowNodes = new WeakMap();
  const energyNodes = new WeakMap();
  function energyText(root, text) {
    let parts = energyNodes.get(root);
    if (!parts) {
      parts = { value: make('span'), unit: make('span', '', 'charging-energy-unit') };
      root.replaceChildren(parts.value, parts.unit); energyNodes.set(root, parts);
    }
    const match = text.match(/^(.*) kWh$/);
    parts.value.textContent = match?.[1] ?? text;
    parts.unit.textContent = match ? ' kWh' : '';
  }
  const metricTriggers = new WeakSet();
  function metricDetail(root, options) {
    const trigger = setStatusDetail(root, options);
    if (trigger && !metricTriggers.has(trigger)) {
      metricTriggers.add(trigger);
      bind(trigger, 'click', event => { event.preventDefault(); event.stopPropagation(); });
    }
    return trigger;
  }
  function actionMessage(root, text, { error = false, pending = false } = {}) {
    root.classList.toggle('form-error', error);
    if (!root.matches('.charging-control-message')) { root.textContent = text; return; }
    const trigger = metricDetail(root, { label: text ? error ? 'Action failed' : pending ? text : 'Preference saved' : '',
      title: 'Charging action', detail: pending ? '' : text, key: root.id });
    // Announce the complete receipt even though its visible label stays compact.
    if (trigger) trigger.setAttribute('aria-label', `${text} Show details`);
  }
  function list(root, rows) {
    const nodes = rowNodes.get(root) ?? new Map(); rowNodes.set(root, nodes);
    const keys = new Set(), occurrences = new Map();
    rows.forEach(([label, text, detail], index) => {
      const occurrence = occurrences.get(label) ?? 0; occurrences.set(label, occurrence + 1);
      const key = `${label}:${occurrence}`; keys.add(key);
      let row = nodes.get(key);
      if (!row) { row = { term: make('dt'), value: make('dd') }; nodes.set(key, row); root.append(row.term, row.value); }
      setStatusDetail(row.term, { label, title: label, detail, key: `${root.id}:${key}` });
      if (text.includes('\n')) row.value.replaceChildren(...text.split('\n').map((line, index) =>
        make(index === 0 ? 'span' : 'small', line, 'charging-reading-line')));
      else row.value.textContent = text;
      if (root.children[index * 2] !== row.term) root.insertBefore(row.term, root.children[index * 2] ?? null);
      if (root.children[index * 2 + 1] !== row.value) root.insertBefore(row.value, root.children[index * 2 + 1] ?? null);
    });
    for (const [key, row] of nodes) if (!keys.has(key)) { row.term.remove(); row.value.remove(); nodes.delete(key); }
  }
  function createField(group, field, root) {
    const container = make('div', '', 'charging-field');
    const label = make('label', field.label), input = make('input', '', '', settingId(group.id, field.key));
    input.type = field.type; input.disabled = true; input.required = !field.nullable;
    for (const key of ['min', 'max', 'step']) if (field[key] !== undefined) input[key] = field[key];
    if (field.nullable) input.placeholder = 'Not set';
    const help = make('small', '', 'charging-field-help', `${input.id}-help`);
    label.htmlFor = input.id; input.setAttribute('aria-describedby', help.id);
    container.append(label, input);
    if (field.type === 'time') timePicker.attach(input, container);
    container.append(help); root.append(container);
    group.fields.set(field.key, { field, input, label: container, help });
    bind(input, 'input', () => { if (!group.dirty.size) group.draftSession = group.currentSession;
      group.dirty.add(field.key); group.drafts.set(field.key, input.value); refreshControls(); });
  }
  function group(id, descriptors, root, form, save, message, path) {
    const result = { id, fields: new Map(), dirty: new Set(), drafts: new Map(), save, message, path };
    for (const field of descriptors) createField(result, field, root(field));
    bind(form, 'submit', event => {
      event.preventDefault();
      const charger = devices.get(id)?.charger;
      if (save.disabled || !connectedSession(charger) || form.reportValidity && !form.reportValidity()) return;
      if (result.draftSession !== requestKey(charger)) {
        message.textContent = 'The connection changed. Review and edit the current values again.'; return;
      }
      const changes = {};
      for (const [key, { input, field }] of result.fields) {
        if (!result.dirty.has(key) || input.disabled) continue;
        changes[key] = field.type === 'number' ? Number(input.value) : input.value.trim();
      }
      if (!Object.keys(changes).length) return;
      const scope = requestKey(charger), submitted = new Map(result.drafts);
      return mutate(path, { scope: 'session', association: charger.association,
        sessionId: charger.request.sessionId, revision: charger.request.revision, changes }, message,
      'Saved for this connection. Configured defaults are unchanged.', () => {
        if (result.currentSession !== scope) return;
        for (const [key, draft] of submitted) if (result.drafts.get(key) === draft) {
          result.dirty.delete(key); result.drafts.delete(key);
        }
      });
    });
    return result;
  }
  function createDevice(charger) {
    const { id } = charger, prefix = `/api/charging/chargers/${encodeURIComponent(id)}`;
    const section = make('details', '', 'equipment-device charging-device', `${id}-device`);
    section.setAttribute('aria-labelledby', `${id}-title`);
    const summary = make('summary', '', 'equipment-device-summary', `${id}-device-summary`);
    const heading = make('div', '', 'equipment-device-heading'), title = make('h4', '', '', `${id}-title`);
    const titleLabel = make('span', charger.label);
    const expand = make('span', '', 'charging-expand'); expand.setAttribute('aria-hidden', 'true');
    title.append(titleLabel, expand);
    const identity = make('div', '', 'charging-identity'), vehicle = make('span', '', 'charging-vehicle', `${id}-vehicle`); identity.append(title, vehicle);
    const state = make('span', '', 'equipment-device-status', `${id}-state`);
    const actions = make('div', '', 'charging-actions');
    const chargeNow = make('button', '', 'charging-charge-now secondary-button', `${id}-charge-now`); chargeNow.type = 'button';
    chargeNow.setAttribute('aria-label', 'Charge now'); chargeNow.setAttribute('aria-pressed', 'false');
    const chargeNowState = make('span', 'OFF', 'charging-charge-now-state', `${id}-charge-now-state`);
    chargeNowState.setAttribute('aria-hidden', 'true');
    chargeNow.append(make('span', 'Charge now'), chargeNowState);
    actions.append(chargeNow); heading.append(identity, actions); summary.append(heading);
    const controlMessage = make('p', '', 'temporary-status charging-control-message', `${id}-control-message`); controlMessage.setAttribute('role', 'status');
    const overview = make('div', '', 'charging-overview', `${id}-overview`), metrics = {};
    const charge = make('div', '', 'equipment-value charging-charge');
    const current = make('strong', 'Unknown', '', `${id}-soc`), target = make('strong', 'Unknown', 'charging-target-value', `${id}-minimum`);
    const sources = make('small', '', '', `${id}-sources`);
    const chargeLabel = make('span', 'Charge', '', `${id}-charge-label`);
    charge.append(chargeLabel, current, sources);
    const arrow = make('span', '→', 'charging-progress-arrow'); arrow.setAttribute('aria-hidden', 'true');
    const targetMetric = make('div', '', 'equipment-value charging-target');
    const targetLabel = make('span', 'Target', '', `${id}-target-label`);
    const targetSource = make('small', '', '', `${id}-target-source`); targetMetric.append(targetLabel, target, targetSource);
    const completionMetric = make('div', '', 'equipment-value charging-completion');
    const completion = make('strong', 'No estimate', '', `${id}-completion`);
    const completionLabel = make('span', 'Est. target', '', `${id}-completion-label`); completionMetric.append(completionLabel, completion);
    overview.append(charge, arrow, targetMetric, completionMetric);
    metrics.soc = { value: current }; metrics.minimum = { value: target };
    const timing = make('div', '', 'charging-timing'), event = make('div', '', 'charging-event', `${id}-event`);
    const eventLabel = make('span', '', 'charging-event-label', `${id}-event-label`);
    const eventValue = make('strong', '', 'charging-event-value', `${id}-event-value`);
    event.append(eventLabel, eventValue);
    const deadlineGroup = make('div', '', 'charging-ready-by');
    const deadline = make('strong', '', 'charging-deadline', `${id}-deadline`);
    const deadlineLabel = make('span', 'Ready by');
    deadlineGroup.append(deadlineLabel, deadline); timing.append(event, deadlineGroup);
    const readiness = make('p', '', 'charging-readiness', `${id}-readiness`);
    const priority = make('p', '', 'charging-priority', `${id}-priority`);
    summary.append(timing, overview);
    const problem = make('p', '', 'charging-problem', `${id}-problem`); problem.setAttribute('role', 'status');
    const body = make('div', '', 'equipment-device-body charging-settings', `${id}-settings-details`);
    const facts = make('div', '', 'charging-fact-overview');
    const delivered = make('div', '', 'charging-detail-metric charging-delivered');
    const deliveredLabel = make('span', '', '', `${id}-delivered-label`), deliveredValue = make('strong', '', '', `${id}-delivered`);
    delivered.append(deliveredLabel, deliveredValue);
    const remaining = make('div', '', 'charging-detail-metric charging-remaining', `${id}-remaining`);
    const energyLabel = make('span', '', '', `${id}-energy-label`), energyValue = make('strong', '', '', `${id}-energy`);
    remaining.append(energyLabel, energyValue);
    const costMetric = make('div', '', 'charging-detail-metric charging-cost');
    const costLabel = make('span', '', '', `${id}-cost-label`), cost = make('strong', '', '', `${id}-cost`); costMetric.append(costLabel, cost);
    facts.append(delivered, remaining, costMetric);
    const notice = make('div', '', 'charging-notice', `${id}-notice`);
    const footer = make('div', '', 'charging-footer');
    const footerStatus = make('div', '', 'charging-footer-status');
    const allowance = make('span', '', 'charging-allowance', `${id}-allowance`);
    footerStatus.append(notice, allowance); footer.append(footerStatus, controlMessage);
    footer.append(flexibility.createEntry(id, { deadlineGroup, deadline }));
    summary.append(facts, footer);
    const scheduleHeading = make('div', '', 'charging-schedule-heading');
    const scheduleInfo = make('h6', '', '', `${id}-schedule-info`), periodCount = make('span', '', 'charging-period-count', `${id}-period-count`);
    scheduleHeading.append(scheduleInfo, periodCount);
    const readings = make('dl', '', 'equipment-readings charging-facts', `${id}-readings`), notes = make('ul', '', 'charging-notes', `${id}-notes`);
    const periods = make('dl', '', 'equipment-readings charging-periods', `${id}-periods`);
    const planReadings = make('dl', '', 'equipment-readings charging-facts', `${id}-plan-readings`);
    const planSection = make('section', '', 'charging-reading-group charging-plan-group', `${id}-charging-plan`);
    planSection.setAttribute('aria-labelledby', scheduleInfo.id);
    planSection.append(scheduleHeading, periods, planReadings);
    const currentSection = make('section', '', 'charging-reading-group', `${id}-current-readings`);
    const currentHeading = make('h6', 'Current & limits', '', `${id}-current-readings-title`);
    currentSection.setAttribute('aria-labelledby', currentHeading.id);
    currentSection.append(currentHeading, readings);
    const vehicleSection = make('section', '', 'charging-reading-group', `${id}-charge-reference`);
    const vehicleHeading = make('h6', 'Battery level', '', `${id}-charge-reference-title`);
    const vehicleReadings = make('dl', '', 'equipment-readings charging-facts', `${id}-vehicle-readings`);
    const vehicleNotes = make('div', '', 'charging-vehicle-notes', `${id}-vehicle-notes`);
    vehicleSection.setAttribute('aria-labelledby', vehicleHeading.id);
    vehicleSection.append(vehicleHeading, vehicleReadings, vehicleNotes);
    const session = make('section', '', 'charging-detail-section charging-session', `${id}-schedule-readings`);
    const sessionHeading = make('div', '', 'charging-session-heading');
    sessionHeading.append(make('h5', 'Schedule & readings'), state);
    const sessionOverview = make('div', '', 'charging-session-overview');
    const sessionStatus = make('p', '', 'charging-session-status', `${id}-session-status`);
    sessionOverview.append(sessionStatus, readiness, problem, priority);
    session.append(sessionHeading, sessionOverview, planSection, currentSection, vehicleSection, notes);
    body.append(session);
    const master = make('div', '', 'charging-master'), masterLabel = make('span', 'Automatic charging', '', `${id}-enabled-label`);
    const enabledValue = make('button', 'OFF', '', `${id}-enabled`); enabledValue.type = 'button';
    enabledValue.setAttribute('role', 'switch'); enabledValue.setAttribute('aria-checked', 'false');
    enabledValue.setAttribute('aria-labelledby', masterLabel.id); master.append(masterLabel, enabledValue);
    const controlDetail = make('p', '', 'muted charging-form-help', `${id}-control-detail`);
    const sessionActions = make('div', '', 'charging-session-actions', `${id}-session-actions`);
    const pauseCharging = make('button', 'Pause charging', 'charging-pause secondary-button', `${id}-pause`); pauseCharging.type = 'button';
    const pauseHelp = make('p', '', 'charging-form-help charging-pause-help', `${id}-pause-help`);
    const pauseMessage = make('p', '', 'temporary-status charging-pause-message', `${id}-pause-message`); pauseMessage.setAttribute('role', 'status');
    pauseCharging.setAttribute('aria-describedby', `${pauseHelp.id} ${pauseMessage.id}`);
    const useAutomatic = make('button', 'Use automatic', 'charging-use-automatic secondary-button', `${id}-use-automatic`); useAutomatic.type = 'button';
    const takeoverHelp = make('p', '', 'charging-form-help charging-takeover-help', `${id}-takeover-help`);
    const takeoverMessage = make('p', '', 'temporary-status charging-takeover-message', `${id}-takeover-message`); takeoverMessage.setAttribute('role', 'status');
    useAutomatic.setAttribute('aria-describedby', `${pauseHelp.id} ${takeoverHelp.id} ${takeoverMessage.id}`);
    const preferences = make('section', '', 'charging-detail-section', `${id}-charging-controls`);
    const scopeNote = make('p', 'Saved changes apply until unplugging. Set permanent defaults in configuration.', 'charging-form-help');
    const identificationSection = make('section', '', 'charging-identification', `${id}-identification`);
    const identificationHeading = make('div', '', 'charging-identification-heading');
    const identificationTitle = make('h6', 'Identification', '', `${id}-identification-title`);
    const identificationState = make('span', '', 'charging-identification-state', `${id}-identification-state`);
    identificationHeading.append(identificationTitle, identificationState);
    identificationSection.setAttribute('aria-labelledby', identificationTitle.id);
    const identify = make('button', 'Identify', 'secondary-button', `${id}-identify`); identify.type = 'button';
    const identificationStatus = make('p', '', 'charging-form-help', `${id}-identification-status`);
    identificationStatus.setAttribute('role', 'status'); identify.setAttribute('aria-describedby', identificationStatus.id);
    const identificationMessage = make('p', '', 'temporary-status', `${id}-identification-message`); identificationMessage.setAttribute('role', 'status');
    identificationSection.append(identificationHeading, identificationStatus, identify, identificationMessage);
    sessionActions.append(pauseCharging, useAutomatic);
    preferences.append(make('h5', 'Charging controls'), master, controlDetail, sessionActions, pauseHelp, takeoverHelp, pauseMessage, takeoverMessage, sharedPriority.createEntry(id), identificationSection);
    const sessionPreferences = make('section', '', 'charging-detail-section', `${id}-session-settings`);
    sessionPreferences.append(make('h5', 'Session settings'), scopeNote); body.append(sessionPreferences);
    const form = make('form', '', 'charging-settings-form', `${id}-settings-form`), primaryFields = make('div', '', 'charging-fields');
    const save = make('button', 'Save for this connection', 'secondary-button', `${id}-settings-save`); save.type = 'submit';
    const message = make('p', '', 'temporary-status', `${id}-settings-message`); message.setAttribute('role', 'status');
    form.append(primaryFields, save); sessionPreferences.append(form, message);
    for (const control of [chargeNow, pauseCharging, useAutomatic, identify, enabledValue, form]) control.setAttribute('data-write-control', '');
    const settings = group(id, chargingFields, () => primaryFields, form, save, message, `${prefix}/settings`);
    body.append(preferences);
    const explanationFold = make('details', '', 'equipment-fold charging-explanations', `${id}-explanation-details`);
    explanationFold.append(make('summary', 'How charging works'));
    const explanations = make('dl', '', 'equipment-readings', `${id}-explanations`); explanationFold.append(explanations);
    const helpSection = make('section', '', 'charging-detail-section charging-help', `${id}-help`);
    const helpTitle = make('h5', 'Help & setup', '', `${id}-help-title`);
    helpSection.setAttribute('aria-labelledby', helpTitle.id);
    helpSection.append(helpTitle, explanationFold);
    const setupReference = make('p', '', 'charging-setup-reference');
    const setupLink = make('a', 'Charging setup & documentation →', '', `${id}-setup-link`);
    const setupId = `charging-setup-${id}-details`; setupLink.href = `#${setupId}`;
    bind(setupLink, 'click', event => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault(); openChargingSetup(document, setupId);
    });
    setupReference.append(setupLink); helpSection.append(setupReference); body.append(helpSection);
    section.append(summary, body); $('charging-devices')?.append(section);
    const device = { id, allowance, pauseCharging, pauseHelp, pauseMessage, sessionActions, chargeNow, chargeNowState, controlMessage, identify, identificationSection, identificationState, identificationStatus, identificationMessage, section, titleLabel, vehicle, state, event, eventLabel, eventValue, overview, sources, metrics, chargeLabel, targetLabel, targetSource, completionLabel, completion, readiness, priority, deadline, deadlineLabel, deadlineGroup, facts, deliveredLabel, deliveredValue, remaining, energyLabel, energyValue, costLabel, cost, costMetric, scheduleInfo, scheduleHeading, periodCount, periods, planSection, planReadings, currentSection, vehicleSection, vehicleReadings, vehicleNotes, problem, explanations, readings, notes, settings, enabledValue, useAutomatic, takeoverHelp, takeoverMessage, controlDetail, charger, notice, sessionStatus };
    bind(identify, 'click', () => {
      if (identify.disabled) return;
      const current = device.charger;
      return mutate(`${prefix}/identify`, { association: current.association,
        sessionId: current.request.sessionId, revision: current.request.revision }, identificationMessage);
    });
    bind(enabledValue, 'click', () => {
      if (enabledValue.disabled) return;
      const current = device.charger;
      return mutate(`${prefix}/control`, { association: current.association, revision: current.controls.revision,
        enabled: !current.settings.enabled }, controlMessage, 'Automatic charging preference saved. It stays in effect until changed.');
    });
    bind(pauseCharging, 'click', () => {
      if (pauseCharging.disabled || pauseCharging.hidden) return;
      const current = device.charger;
      device.pauseReceipt = { association: current.association, sessionId: current.request.sessionId, pending: true };
      return mutate(`${prefix}/pause`, { association: current.association,
        sessionId: current.request.sessionId, revision: current.request.revision }, pauseMessage, () => {
        const pause = chargingSessionPause(device.charger);
        device.pauseReceipt.requestedAt = pause?.requestedAt;
        device.pauseReceipt.pending = pause?.confirmed !== true;
        return pause?.confirmed ? 'Pause confirmed for this connection.'
          : pause?.unconfirmed ? 'Pause saved; stopping remains unconfirmed. Review the current charger status.'
            : 'Pause saved. Waiting for the charger to confirm that charging has stopped.';
      });
    });
    bind(useAutomatic, 'click', () => {
      if (useAutomatic.hidden || useAutomatic.disabled) return;
      const current = device.charger;
      const takeoverToken = hasPriorityInstruction(current) ? current.control.takeover?.token : null;
      device.takeoverReceipt = { association: current.association, sessionId: current.request.sessionId, token: takeoverToken };
      return mutate(`${prefix}/use-automatic`, { association: current.association,
        sessionId: current.request.sessionId, revision: current.request.revision,
        controlRevision: current.controls.revision, ...(takeoverToken ? { takeoverToken } : {}) }, takeoverMessage,
      () => {
        device.takeoverReceipt.pending = Boolean(takeoverToken) && device.charger.control?.takeover?.state === 'pending';
        if (!takeoverToken) return 'Automatic scheduling selected. Charger confirmation is shown in the current status.';
        return device.takeoverReceipt.pending ? takeoverPendingMessage : takeoverConfirmedMessage;
      });
    });
    bind(chargeNow, 'click', event => {
      event.preventDefault(); event.stopPropagation();
      if (chargeNow.disabled) return;
      const current = device.charger;
      const action = current.request?.chargeNow === true ? 'resume' : 'charge-now';
      return mutate(`${prefix}/${action}`, { association: current.association,
        sessionId: current.request.sessionId, revision: current.request.revision,
        ...(action === 'charge-now' && hasNativeChargingInstruction(current)
          ? { controlRevision: current.controls.revision, takeoverToken: current.control.takeover.token } : {}) }, controlMessage);
    });
    devices.set(id, device); return device;
  }
  async function mutate(path, payload, message, success = '', saved = () => {}) {
    if (busy || !writable()) return false;
    actionMessages.delete(message);
    busy = true; actionMessage(message, success ? 'Saving…' : '', { pending: true }); refreshControls();
    try {
      beforeRequest(); const result = await request(path, payload); saved(); update(result); onStatus(result);
      actionMessage(message, typeof success === 'function' ? success() : success);
      return true;
    } catch (error) {
      const detail = path.endsWith('/flexibility') ? chargingFlexibilityError(error) : chargingControlReason(error.code || error.message);
      actionMessage(message, detail || 'Could not save charging settings.', { error: true }); return false;
    }
    finally { actionMessages.set(message, status?.now ?? Date.now()); busy = false; refreshControls(); afterRequest(); }
  }
  function updateFields(group, settings, charger) {
    const session = requestKey(charger);
    if (group.currentSession !== session) {
      if (group.dirty.size) group.message.textContent = 'The connection changed. Review and edit the current values again.';
      group.dirty.clear(); group.drafts.clear(); group.draftSession = null;
    }
    group.currentSession = session;
    for (const [key, { field, input, help }] of group.fields) {
      const reading = charger?.values?.[field.reading ?? key], live = field.automatic && automaticFor(charger, reading);
      const estimate = key === 'manualSoc' && connectedSession(charger) ? currentChargeEstimate(charger) : null;
      const draft = group.dirty.has(key);
      const retainedValue = reading?.retainedForSession === true && reading.available === true && connectedSession(charger);
      const value = (draft ? group.drafts.get(key) : estimate !== null ? Number(estimate.toFixed(1)) : live || retainedValue ? reading.value : get(settings, key)) ?? '';
      if (!draft || input.value !== value) input.value = value;
      const unsupported = field.scheduling && !charger?.capabilities?.scheduling;
      const configured = get(charger.defaults ?? settings, key);
      const configuredDetail = configured == null ? '' : `Configured default: ${configured}${key === 'capacityKwh' ? ' kWh' : key === 'readyBy' ? '' : ' %'}.`;
      const retained = charger.progress?.retainedVehicleReference === true;
      const reference = retained ? { ...charger.progress.referenceSoc, available: true } : reading;
      const sourceDetail = estimate !== null
        ? `Estimated from ${retained ? 'the last ' : ''}${automaticFor(charger, reference) && vehicleCharge(reference) ? `${sourceLabel(reference, charger.vehicle)} reading` : chargeReferenceLabel(reference)}${charger.progress.hasEnergyEstimate ? ' and measured energy' : ''}.`
        : retainedValue ? 'Last vehicle value retained for this connection; current vehicle data is unavailable.'
          : key === 'manualSoc' && reading?.source === 'session-anchor' ? 'Saved manual starting charge.'
          : live && reading.source === 'session-request' ? 'Saved for this connection.'
            : live && reading.source === 'bmw-target-filter' ? 'BMW target retained after conflicting reports.'
              : live ? `Latest ${key === 'manualSoc' ? 'reading' : 'value'} from ${sourceLabel(reading, charger.vehicle)}.` : '';
      const draftDetail = key === 'manualSoc' && draft ? `Unsaved edit.${estimate !== null ? ` Current estimate: ${number(estimate, '%')}.` : ''}` : '';
      help.textContent = unsupported ? 'Scheduling is unavailable with this integration.'
        : [draftDetail, sourceDetail, field.help, configuredDetail].filter(Boolean).join(' ');
      help.hidden = !help.textContent;
    }
  }
  function refreshControls() {
    const locked = busy || !writable();
    sharedPriority.update(status?.charging, { busy, writable: writable() });
    flexibility.update(status, { busy, writable: writable() });
    for (const device of devices.values()) {
      const { charger, settings } = device, supported = charger.capabilities?.scheduling === true;
      for (const { field, input, label } of settings.fields.values()) {
        const unsupported = field.scheduling && !supported;
        input.disabled = Boolean(locked || charger.readOnly || !connectedSession(charger) || unsupported);
        if (field.type === 'time') timePicker.update(input, settings.currentSession);
        label.hidden = unsupported; label.classList.toggle('charging-field-disabled', Boolean(unsupported));
      }
      settings.save.disabled = locked || !connectedSession(charger) || settings.draftSession !== settings.currentSession
        || ![...settings.fields].some(([key, { input }]) => settings.dirty.has(key) && !input.disabled);
      device.enabledValue.parentElement.hidden = !supported;
      device.enabledValue.disabled = locked || charger.readOnly === true || !supported || !charger.controls;
      const takeover = charger.control?.takeover, sessionPause = chargingSessionPause(charger);
      const nativePriority = hasPriorityInstruction(charger), nativeChargingInstruction = hasNativeChargingInstruction(charger);
      const nativeTakeoverReady = takeover?.available === true && typeof takeover.token === 'string'
        && Boolean(takeover.token) && takeover.state !== 'pending';
      const canTakeOver = writable() && charger.readOnly !== true && supported && connectedSession(charger)
        && charger.controls && (nativePriority ? nativeTakeoverReady
          : Boolean(sessionPause) && charger.control?.sessionPause?.available === true);
      device.pauseCharging.hidden = !supported;
      device.pauseCharging.disabled = locked || charger.readOnly === true || !supported || !connectedSession(charger)
        || Boolean(sessionPause) || charger.control?.sessionPause?.available !== true;
      device.pauseCharging.title = !writable() || charger.readOnly ? 'View only'
        : !connectedSession(charger) ? 'Connect a vehicle' : sessionPause ? sessionPause.label
          : charger.control?.sessionPause?.available !== true
            ? chargingControlReason(charger.control?.sessionPause?.reason) || 'Pause requires current charger control readiness.'
            : 'Pause this connection until unplugging. Charge now and Use automatic can resume earlier.';
      device.sessionActions.hidden = !supported;
      device.pauseHelp.hidden = !supported;
      device.pauseHelp.textContent = sessionPause ? `${sessionPause.label}. Charge now requests immediate charging; Use automatic enables price scheduling.`
        : !device.pauseCharging.disabled ? 'Until unplugging. Charge now or Use automatic can resume earlier.'
          : device.pauseCharging.title;

      device.useAutomatic.hidden = !canTakeOver;
      device.useAutomatic.disabled = busy || !canTakeOver;
      const takeoverPending = takeover?.state === 'pending';
      const takeoverBlocked = (nativePriority || Boolean(sessionPause)) && supported && connectedSession(charger) && !canTakeOver;
      device.takeoverHelp.hidden = Boolean(sessionPause) && !nativePriority && canTakeOver && !takeoverPending
        || !canTakeOver && !takeoverPending && !takeoverBlocked;
      device.takeoverHelp.textContent = takeoverPending ? takeoverPendingMessage
        : canTakeOver && sessionPause && !nativePriority ? 'Use automatic clears this pause and enables price scheduling; charging may wait for a cheaper period.'
        : canTakeOver ? 'This button enables Automatic charging, replaces the current charger instruction and ends Charge now. Charger schedules stay disabled until changed in the charger controls.'
          : !writable() || charger.readOnly ? 'Restore automatic charging on the master computer.'
            : chargingControlReason(takeover?.reason) || 'Automatic control is unavailable until fresh charger readings confirm that the instruction can be replaced.';
      const chargeNowActive = charger.request?.chargeNow === true;
      device.chargeNow.hidden = !supported;
      device.chargeNowState.textContent = chargeNowActive ? 'ON' : 'OFF';
      device.chargeNow.setAttribute('aria-pressed', String(chargeNowActive));
      device.chargeNow.disabled = locked || charger.readOnly === true || !supported
        || !connectedSession(charger) || !chargeNowActive && nativeChargingInstruction && (!charger.controls || !nativeTakeoverReady)
        || !chargeNowActive && Boolean(sessionPause) && charger.control?.sessionPause?.available !== true;
      device.chargeNow.title = !supported ? 'Monitoring only' : !writable() || charger.readOnly ? 'View only'
        : !connectedSession(charger) ? 'Connect a vehicle'
          : !chargeNowActive && nativeChargingInstruction && !nativeTakeoverReady ? chargingControlReason(takeover?.reason) || 'Current charger instructions cannot be replaced yet.'
          : !chargeNowActive && sessionPause && charger.control?.sessionPause?.available !== true
            ? chargingControlReason(charger.control?.sessionPause?.reason) || 'Resume requires current charger control readiness.'
          : !chargeNowActive && sessionPause ? 'End this pause and request immediate charging until unplugging.'
          : !chargeNowActive && nativeChargingInstruction ? 'Replace the current stop or charger schedule and request immediate charging. Current limits still apply.'
          : chargeNowActive ? 'Charge now is on until unplugging. Turn off to use automatic charging.' : 'Turn on immediate charging until unplugging.';
      const identification = identificationPresentation(charger, { now: status?.now, timezone: status?.charging?.timezone });
      const connected = charger.values?.connected?.value, pauseOutstanding = charger.identification?.pauseOutstanding === true;
      const retryAvailable = charger.identification?.retryAvailable === true;
      device.identify.textContent = retryAvailable ? 'Retry Identify' : 'Identify';
      device.identify.disabled = locked || charger.readOnly === true || !connectedSession(charger)
        || charger.identification?.available !== true || charger.identification?.active === true && !retryAvailable || pauseOutstanding || currentTestOutstanding(charger);
      device.identify.title = !writable() || charger.readOnly ? 'View only'
        : identification?.recovery ? 'Waiting for the temporary identification settings to be restored'
          : connected === false ? 'Connect a vehicle' : !connectedSession(charger) ? 'Waiting for charger readings'
          : retryAvailable ? 'Restart passive identification for this connection. The current charging program still applies.'
          : charger.identification?.active ? 'Identification is already in progress'
            : charger.identification?.available !== true ? identificationBlockerDetail(charger.identification?.availabilityReason) : 'Check which vehicle is connected. This may briefly pause charging.';
      device.identificationState.textContent = identification?.state ?? (connected === false ? 'Not connected'
        : !connectedSession(charger) || charger.identification?.available !== true ? 'Unavailable' : 'Ready');
      device.identificationSection.dataset.state = identification?.recovery ? 'attention' : charger.identification?.phase === 'inconclusive' ? 'inconclusive' : 'normal';
      device.identificationStatus.textContent = identification?.detail
        ?? (connected === false ? 'Connect a vehicle to identify it.' : !connectedSession(charger) ? 'Waiting for current charger readings before identification is available.'
          : charger.identification?.available !== true ? identificationBlockerDetail(charger.identification?.availabilityReason)
            : 'A short charging test checks which vehicle is connected and may briefly pause charging. It works with automatic scheduling off or Charge now on. Other stop instructions keep priority.');
      if (identification?.detail && !identification.recovery && !charger.identification?.active
        && connectedSession(charger) && charger.identification?.available !== true
        && !device.identificationStatus.textContent.includes(identificationBlockerDetail(charger.identification?.availabilityReason)))
        device.identificationStatus.textContent += ` ${identificationBlockerDetail(charger.identification?.availabilityReason)}`;
    }
  }
  function update(next) {
    for (const [node, at] of actionMessages) if (!actionReceiptRecent(at, next?.now ?? Date.now())) {
      actionMessage(node, ''); actionMessages.delete(node);
    }
    if (Number.isSafeInteger(next?.charging?.revision) && Number.isSafeInteger(status?.charging?.revision) && next.charging.revision < status.charging.revision
      && isReadOnlyReplica(next) === isReadOnlyReplica(status) && next.charging.readOnly === status.charging.readOnly
      && replicaSnapshotKey(next) === replicaSnapshotKey(status)) return;
    status = next;
    const charging = next?.charging;
    const globalErrors = { 'charging-planning-unavailable': 'The charging plan could not be updated. The last charger instructions remain in effect.',
      'charging-reconciliation-unavailable': 'The current charging instructions could not be confirmed.' };
    const globalError = (Object.hasOwn(globalErrors, charging?.error) ? globalErrors[charging.error] : chargingControlReason(charging?.error))
      || chargingControlReason(charging?.limiterHistoryError) || '';
    const globalStatus = $('charging-status');
    const globalTrigger = setStatusDetail(globalStatus, { label: globalError ? 'Charging needs attention' : '',
      title: 'Charging status', detail: globalError, key: 'charging-status' });
    if (globalTrigger) globalTrigger.setAttribute('aria-label', `${globalError} Show details`);
    if (globalStatus) globalStatus.hidden = !globalError;
    const calendar = calendarFor(next);
    const views = chargingDisplay(charging, next?.now, calendar).chargers;
    const currentIds = new Set();
    for (const charger of charging?.chargers ?? []) {
      currentIds.add(charger.id);
      const device = devices.get(charger.id) ?? createDevice(charger), view = views.find(item => item.id === charger.id);
      const presentation = chargerSummary(charger, view, { now: next.now,
        formatTime: value => chargingTime(value, charging.timezone ?? 'Europe/Helsinki', calendar) });
      const explanation = Object.fromEntries(view.explanations);
      device.charger = charger; device.titleLabel.textContent = charger.label;
      const pauseReceipt = device.pauseReceipt, pause = chargingSessionPause(charger);
      if (pauseReceipt && (pauseReceipt.association !== charger.association
        || pauseReceipt.sessionId !== charger.request?.sessionId
        || validTime(pauseReceipt.requestedAt) && pauseReceipt.requestedAt !== charger.request?.pause?.requestedAt)) {
        actionMessage(device.pauseMessage, ''); actionMessages.delete(device.pauseMessage);
        device.pauseReceipt = null;
      }
      if (pause && pauseReceipt?.pending && actionMessages.has(device.pauseMessage) && !device.pauseMessage.matches('.form-error')
        && pauseReceipt.association === charger.association && pauseReceipt.sessionId === charger.request?.sessionId
        && pauseReceipt.requestedAt === pause?.requestedAt) {
        if (pause.confirmed) {
          pauseReceipt.pending = false; actionMessage(device.pauseMessage, 'Pause confirmed for this connection.');
        } else if (pause.unconfirmed) actionMessage(device.pauseMessage, 'Pause saved; stopping remains unconfirmed. Review the current charger status.');
      }
      const receipt = device.takeoverReceipt, takeover = charger.control?.takeover;
      if (receipt?.pending && actionMessages.has(device.takeoverMessage) && !device.takeoverMessage.matches('.form-error')
        && receipt.association === charger.association
        && receipt.sessionId === charger.request?.sessionId && receipt.token === takeover?.attemptToken) {
        if (takeover?.state === 'confirmed') {
          receipt.pending = false; actionMessage(device.takeoverMessage, takeoverConfirmedMessage);
        } else if (takeover?.state === 'blocked') {
          receipt.pending = false; actionMessage(device.takeoverMessage,
            chargingControlReason(takeover.reason) || 'Automatic scheduling could not take over. Review the charger status.', { error: true });
        }
      }
      metricDetail(device.vehicle, { label: `${charger.provider === 'easee' ? 'Easee · ' : charger.provider === 'shelly-evse' ? 'Shelly · ' : ''}${view.vehicle.label}`, title: 'Vehicle at this charger', detail: view.vehicle.detail, key: `${charger.id}:vehicle` });
      device.section.dataset.state = view.state;
      device.section.dataset.connected = String(charger.values?.connected?.value === true);
      metricDetail(device.state, { label: presentation.roleLabel, title: 'Charging control', detail: presentation.roleDetail, key: `${charger.id}:role` });
      device.state.dataset.state = presentation.roleState;
      const limiter = shellyLimiterDisplay(charger.limiter);
      const timedEvent = presentation.activity.match(/^(Starts|Scheduled start|Proposed start|Last confirmed start|Resumes|Last confirmed resume) (.+)$/)
        ?? presentation.activity.match(/^(Paused between periods) · (.+)$/);
      device.eventLabel.textContent = view.activityTiming?.label ?? (timedEvent ? timedEvent[1] === 'Scheduled start' ? 'Starts' : timedEvent[1] : '');
      device.eventLabel.hidden = !device.eventLabel.textContent;
      device.event.dataset.timing = view.activityTiming ? 'approval-pending' : 'ordinary';
      const activity = view.showMetrics ? presentation.activity : charger.values?.connected?.value === false ? 'Not connected' : 'Connection unknown';
      const notice = chargingNotice(charger, view, presentation);
      metricDetail(device.eventValue, { label: view.activityTiming?.value ?? (timedEvent ? timedEvent[2].replace(' · update awaiting confirmation', '') : activity),
        title: 'Charging activity', detail: [...new Set([presentation.activity, view.controlReason, view.identification?.detail, view.controlDetail, notice.hidden ? notice.detail : ''].filter(Boolean))].join('\n\n'), key: `${charger.id}:activity` });
      device.event.dataset.state = view.risk ? 'attention' : 'normal';
      device.overview.hidden = false;
      const defaultsPreview = view.defaultsPreview;
      device.metrics.soc.value.textContent = view.showMetrics ? view.soc : defaultsPreview?.soc ?? '—';
      device.metrics.minimum.value.textContent = view.showMetrics ? view.minimum : defaultsPreview?.minimum ?? '—';
      device.sources.textContent = defaultsPreview ? 'Configured defaults' : !view.showMetrics ? 'Awaiting data'
        : view.incompleteChargeEstimate ? 'Energy gaps' : view.soc.startsWith('≈') ? 'Estimated charge' : view.sources;
      device.metrics.minimum.value.dataset.state = view.showMetrics && view.targetHeld ? 'attention' : 'normal';
      device.targetSource.textContent = view.showMetrics && view.targetHeld ? 'Held BMW target' : '';
      device.targetSource.hidden = !device.targetSource.textContent;
      device.completion.textContent = defaultsPreview?.capacity ?? presentation.completion.value;
      const sourceDetail = defaultsPreview ? 'Configured starting charge for planning a new connection. Current vehicle charge is unknown.'
        : !view.showMetrics ? 'A confirmed vehicle connection is needed before a remembered charge reading can be shown as current.'
        : [view.soc.startsWith('≈') ? `${view.socSource}, allowing for charging losses. The battery estimate advances from the latest battery level; Added energy covers the whole connection.` : view.socSource,
          view.incompleteChargeEstimate ? view.energyNote + '. This estimate cannot establish a missed target.' : '', view.readingTime].filter(Boolean).join('\n');
      metricDetail(device.chargeLabel, { label: defaultsPreview ? 'Starting charge' : 'Charge', title: defaultsPreview ? 'Configured starting charge' : 'Current charge', detail: sourceDetail, key: `${charger.id}:source` });
      metricDetail(device.targetLabel, { label: 'Target', title: 'Target charge', detail: defaultsPreview ? 'Configured target for a new connection. This planning default does not set the vehicle’s charge limit.'
        : !view.showMetrics ? 'The target will be shown for the connected vehicle. Configured defaults are shown in Session settings.' : [`${view.minimumSource}. Estimates cover reaching this charge, which is not a command to stop the vehicle.`, view.targetDetail].filter(Boolean).join('\n\n'), key: `${charger.id}:target` });
      const completionDetail = defaultsPreview ? 'Configured usable battery capacity for planning a new connection. It is an assumption until applicable vehicle evidence or session settings replace it.'
        : presentation.completion.at !== null
        ? 'Forecast time to reach the displayed target at the expected charging power. Charging can continue after the target is reached.'
        : presentation.completion.detail;
      metricDetail(device.completionLabel, { label: defaultsPreview ? 'Capacity' : 'Est. target', title: defaultsPreview ? 'Configured battery capacity' : 'Estimated target time', detail: completionDetail, key: `${charger.id}:completion` });
      device.sessionStatus.textContent = view.showMetrics ? presentation.activity
        : `${presentation.activity.replace(/\.$/, '')}. Live readings and estimates will appear when a vehicle is confirmed connected.`;
      device.deadline.textContent = defaultsPreview?.readyBy ?? view.deadline.replace(/^Ready by /, '');
      device.deadlineLabel.textContent = defaultsPreview ? 'Default ready-by' : 'Ready by';
      device.deadlineGroup.hidden = !view.deadline && !defaultsPreview;
      device.readiness.textContent = presentation.roleState === 'uncertain' ? '' : view.readiness;
      device.readiness.hidden = !device.readiness.textContent; device.readiness.dataset.state = view.risk ? 'attention' : 'normal';
      device.remaining.hidden = false;
      energyText(device.energyValue, view.showMetrics ? view.gridEnergy : '—');
      const deliveredEnergy = charger.sessionCost?.recordedGridKwh;
      energyText(device.deliveredValue, view.showMetrics && finite(deliveredEnergy) ? number(deliveredEnergy, 'kWh') : '—');
      metricDetail(device.deliveredLabel, { label: 'Added energy', title: 'Energy added since plugging in',
        detail: view.showMetrics && finite(deliveredEnergy) ? 'Recorded grid energy since plugging in, including charging losses. It remains after charging ends and after the ready-by time, until the vehicle disconnects. New battery readings do not reset it; missing measurements are not estimated.' : 'No recorded energy total is available for this connection.', key: `${charger.id}:delivered` });
      metricDetail(device.energyLabel, { label: view.energyLabel === 'Grid remaining' ? 'Remaining' : 'To target', title: view.energyLabel,
        detail: `${view.energyNote}. ${explanation['Energy estimate'] ?? ''}`, key: `${charger.id}:energy` });
      const cost = chargingCost(charger, view, presentation, { now: next.now, prices: next.prices });
      device.cost.textContent = cost.value;
      device.facts.hidden = false;
      metricDetail(device.costLabel, { label: cost.scope === 'remaining' ? 'Est. remaining' : 'Est. cost',
        title: cost.scope === 'remaining' ? 'Estimated remaining charging cost' : 'Estimated total charging cost',
        detail: cost.detail, key: `${charger.id}:cost` });
      device.notice.hidden = notice.hidden;
      device.notice.dataset.state = notice.state;
      metricDetail(device.notice, { label: notice.label, title: 'Charging status', detail: notice.detail, key: `${charger.id}:notice` });
      const allowance = chargingAllowanceDisplay(charger.allowance, { limiter: charger.limiter,
        formatTime: at => chargingReadingTime(at, charging.timezone) });
      device.allowance.dataset.tone = charger.recorded === true ? 'neutral' : allowance.tone;
      metricDetail(device.allowance, { label: allowance.label, title: 'Available charging current',
        detail: allowance.detail, key: `${charger.id}:allowance` });
      device.priority.textContent = view.priority; device.priority.hidden = !view.priority;
      device.periodCount.textContent = view.periodCount; device.periodCount.hidden = !view.periodCount;
      device.problem.textContent = view.problem; device.problem.hidden = !view.problem;
      setStatusDetail(device.scheduleInfo, { label: 'Charging plan', title: 'Charging periods',
        detail: [explanation['Price planning'], explanation['Prices & uncertainty']].filter(Boolean).join('\n\n'), key: `${charger.id}:schedule` });
      list(device.periods, view.periodRows.map(([label, text]) => [label, text.replace(' onwards · vehicle finishes naturally', ' onwards')]));
      device.periods.hidden = !view.periodRows.length;
      list(device.explanations, view.explanations);
      const rows = view.rows.filter(([label]) => !['Estimated cost to target', 'Delivered since starting charge'].includes(label)).map(([label, text, detail]) => {
        if (label === 'Last reported Equalizer allowance') return ['Reported allowance', text.split(' · ')[0], `${text}. ${explanation['Current allocation'] ?? ''}`];
        if (label === 'Forecast charging power') return ['Forecast power', text.replace(' average during planned periods', ''), `${text}. ${explanation['Current allocation'] ?? explanation['Energy estimate'] ?? ''}`];
        if (label === 'Other scheduled charging') return ['Other charging', text.split(' · ')[0], `${text}. ${explanation['Other charging'] ?? ''}`];
        if (label === 'Saving from pauses') return [label, text.split(' compared with ')[0], text];
        if (label === 'Charging limit') return [label, text, 'The reported maximum current per phase. Actual current can be lower when supply is shared or the vehicle limits its draw.'];
        return [label, text, detail];
      });
      if (charger.limiter) rows.push(['Load balancing', limiter.label, limiter.detail]);
      const nativeCurrent = charger.values?.currentA;
      const reportedSetting = charger.provider === 'shelly-evse' && !charger.capabilities?.externalLoadBalancing
        && nativeCurrent?.available === true && finite(nativeCurrent.value) && nativeCurrent.value >= 0;
      if (reportedSetting && !['confirmed', 'idle', 'pending', 'blocked'].includes(charger.limiter?.applicationStatus))
        rows.push(['Charger setting', `${number(nativeCurrent.value, 'A')} reported`,
          `Reported native current setting per phase. This does not confirm a controller instruction or show measured charging current.${validTime(nativeCurrent.measuredAt) ? ` Measured ${chargingReadingTime(nativeCurrent.measuredAt, charging.timezone)}.` : ''}`]);
      else if (charger.limiter) rows.push(['Charger setting', limiter.setting, limiter.detail]);
      if (charger.values?.vehicleNotBefore?.available) rows.push(['Vehicle may accept from', chargingTime(charger.values.vehicleNotBefore.value, charging.timezone, calendar)]);
      if (charger.values?.vehicleCurrentA?.available) rows.push(['Vehicle current ceiling', number(charger.values.vehicleCurrentA.value, 'A')]);
      const planLabels = new Set(['Plan prices', 'Planning current', 'Forecast power', 'Other charging', 'Saving from pauses', 'Vehicle may accept from']);
      const vehicleLabels = new Set(['Last reported battery level', 'Manual starting charge', 'Configured starting charge']);
      const planRows = rows.filter(([label]) => planLabels.has(label));
      const vehicleRows = rows.filter(([label]) => vehicleLabels.has(label));
      const currentOrder = ['Drawing now', 'Load balancing', 'Reported allowance', 'Charger setting',
        'Charging limit', 'Vehicle current ceiling', 'Manual change noticed'];
      const currentRows = rows.filter(([label]) => !planLabels.has(label) && !vehicleLabels.has(label))
        .sort(([a], [b]) => currentOrder.indexOf(a) - currentOrder.indexOf(b));
      list(device.planReadings, planRows); device.planReadings.hidden = !planRows.length;
      device.planSection.hidden = !view.periodRows.length && !planRows.length;
      list(device.readings, currentRows); device.readings.hidden = !currentRows.length;
      device.currentSection.hidden = !currentRows.length;
      list(device.vehicleReadings, vehicleRows); device.vehicleReadings.hidden = !vehicleRows.length;
      device.vehicleNotes.replaceChildren(...view.vehicleNotes.map(note => make('p', note)));
      device.vehicleNotes.hidden = !view.vehicleNotes.length;
      device.vehicleNotes.dataset.state = view.recordedVehicleFeed && view.vehicleNotes.length === 1 ? 'recorded' : 'attention';
      device.vehicleSection.hidden = !vehicleRows.length && !view.vehicleNotes.length;
      const planNotes = view.notes.filter(note => !view.vehicleNotes.includes(note));
      device.notes.replaceChildren(...planNotes.map(note => make('li', note))); device.notes.hidden = !planNotes.length;
      device.controlDetail.textContent = view.controlDetail;
      device.enabledValue.textContent = charger.settings.enabled === true ? 'ON' : 'OFF';
      device.enabledValue.setAttribute('aria-checked', String(charger.settings.enabled === true));
      updateFields(device.settings, charger.settings, charger);
    }
    for (const [id, device] of devices) if (!currentIds.has(id)) {
      timePicker.remove(device.settings.fields.get('readyBy').input);
      device.section.remove(); devices.delete(id); sharedPriority.removeEntry(id);
      flexibility.removeEntry(id);
    }
    refreshControls();
  }
  refreshControls();
  return { update, refreshControls, close() { flexibility.close(); sharedPriority.close(); timePicker.close(); for (const remove of listeners) remove(); } };
}
