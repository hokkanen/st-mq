import { createHash } from 'node:crypto';
import { sharedChargingAssessment, advanceSharedAssessment, sharedAssessmentKey, sharedPlanningKey, validSharedAssessment } from './shared-assessment.js';
import { compactReportEvent, expandReportEvents } from './report-contexts.js';
import { validShellyRebootEvent, validShellyBootEpoch } from './shelly-compatibility.js';

/** The history index begins with namespace. Seek one latest report per
 * namespace instead of sorting every saved report to open an offline viewer. */
export function recordedChargingReportNamespace(store, chargerId) {
  const first = store.db.prepare('SELECT namespace FROM charging_reports ORDER BY namespace LIMIT 1');
  const next = store.db.prepare('SELECT namespace FROM charging_reports WHERE namespace>? ORDER BY namespace LIMIT 1');
  const latest = store.db.prepare(`SELECT started_at FROM charging_reports WHERE namespace=? AND charger_id=?
    AND report_id NOT IN (SELECT value FROM json_each(?)) ORDER BY started_at DESC,report_id DESC LIMIT 1`);
  let selected = null, startedAt = -Infinity;
  for (let row = first.get(); row; row = next.get(row.namespace)) {
    const report = latest.get(row.namespace, chargerId, hiddenReportIds(readChargingReportRemovals(store.db, row.namespace), chargerId));
    if (report && report.started_at > startedAt) { selected = row.namespace; startedAt = report.started_at; }
  }
  return selected;
}

const VERSION = 3, MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
// A report has no event-count bound, so its removal cannot be one transaction.
// Each batch stays well inside the controller writer's journal capture bound
// (MAIN_JOURNAL_CAPTURE_BYTES), including JSON escaping of the deleted rows.
const REMOVAL_VERSION = 1, REMOVAL_LIMIT = 64, REMOVAL_BATCH_BYTES = 1024 * 1024, REMOVAL_BATCH_ROWS = 4096;
const FILTERS = new Set(['all', 'findings', 'plans', 'charging', 'control', 'vehicle', 'evidence']);
const COVERAGE = ['identification', 'initialRelease', 'pause', 'resume', 'lateReplan', 'targetAttainment', 'completion', 'energy'];
const VEHICLES = new Set(['bmw', 'tesla']);
const SOURCES = new Set(['bmw-cardata', 'teslamate', 'bmw-target-filter', 'manual-fallback', 'session-anchor', 'session-request', 'vehicle', 'mqtt', 'easee', 'easee-ocpp', 'shelly-evse']);
const PHASES = new Set(['off', 'waiting', 'paused', 'active', 'released', 'provisional', 'identifying', 'unconfirmed', 'pause-unconfirmed', 'uncertain', 'ownership-uncertain', 'unavailable', 'yielded', 'manual', 'disconnected']);
const ID_PHASES = new Set(['waiting', 'charging', 'pausing', 'observing', 'completed', 'inconclusive']);
const ID_REASONS = new Set(['identified', 'manual-stop', 'interrupted', 'unsupported', 'telemetry-unavailable', 'charger-unavailable',
  'another-identification-active', 'awaiting-evidence', 'probe-energy-limit', 'probe-time-limit', 'telemetry-lost',
  'awaiting-stop-confirmation', 'observing-charge', 'waiting-for-charging',
  'bmw-home-unknown', 'bmw-away', 'bmw-not-plugged', 'vehicle-feed-stale', 'economic-plan-pending',
  'evidence-capacity', 'pause-timeout', 'current-control-unavailable', 'current-evidence-pending', 'current-ambiguous',
  'peer-transition-pending', 'vehicle-charging-evidence-pending']);
// Provider messages can contain URLs, identifiers or upstream payload text.
// Persist only exact supported diagnostic codes, never an arbitrary reason.
const CONTROL_ERRORS = new Set(['read-failed', 'command-failed', 'readback-failed', 'readback-mismatch',
  'access-denied', 'control-revoked', 'state-changed', 'unsupported-schedule', 'invalid-plan', 'missing-current-limit',
  'start-passed', 'ambiguous-start', 'start-out-of-range', 'charger-fault', 'charging-authorization', 'incomplete-state',
  'charger-stopped', 'pause-unconfirmed',
  'offline', 'transaction-unconfirmed', 'charger-start-unconfirmed', 'composite-unavailable', 'profile-rejected', 'retry-limit', 'storage-failed',
  'takeover-stale', 'takeover-unavailable', 'takeover-unconfirmed', 'resume-current-limit', 'status-stale',
  'ocpp-request-timeout', 'ocpp-request-aborted', 'ocpp-request-failed', 'ocpp-request-revoked',
  'ocpp-disconnected', 'ocpp-reconfigured', 'ocpp-unavailable', 'ocpp-queue-full',
  'provider-offline', 'evse-control-unavailable', 'evse-command-revoked', 'evse-command-unconfirmed',
  'evse-publish-unconfirmed', 'evse-rpc-rejected', 'evse-profile-unsupported', 'evse-current-control-unavailable', 'evse-work-state-unavailable', 'evse-read-unavailable', 'evse-read-timeout',
  'evse-native-restriction', 'evse-native-schedule-unavailable', 'evse-event-overflow', 'evse-component-mapping-unverified',
  'evse-notification-readback-required', 'evse-permission-event-overflow',
  'evse-input-persistence-pending', 'evse-source-time-pending',
  'conflicting-evse-reading', 'evse-reboot-checking', 'evse-reboot-blocked', 'evse-reboot-report-overflow',
  'identification-resume-required', 'command-unconfirmed']);
const CONTROL_REASONS = new Set([...CONTROL_ERRORS, 'manual-stop', 'manual-release', 'manual-enable', 'manual-charge-now', 'manual-schedule', 'native-schedule',
  'device-permission-held', 'session-pause',
  'takeover-pause-prepare', 'takeover-pause-install', 'takeover-pause-confirm', 'takeover-native-check',
  'takeover-native-handover', 'takeover-native-confirm', 'takeover-state-save',
  'native-current-limit', 'vehicle-current-limit', 'hardware-restriction', 'fuse-limit', 'priority-allocation', 'telemetry-fallback',
  'vehicle-not-before', 'identification-pause', 'identification-waiting', 'identification-charging',
  'economic-wait', 'charge-now', 'economic-window', 'no-headroom', 'supply-unavailable', 'within-limit']);
const PLAN_REASONS = new Set(['control-unsupported', 'disabled', 'observing', 'manual', 'released', 'disconnected', 'unavailable',
  'charge-now', 'session-pause', 'cheapest-feasible-periods', 'cheapest-feasible-start', 'minimum-already-satisfied',
  'vehicle-start-after-deadline', 'multiple-external-load-balancers', 'connection-unavailable',
  'electrical-telemetry-unavailable', 'equalizer-allowance-unavailable', 'insufficient-time', 'price-coverage-unavailable',
  'household-history-loading', 'household-history-unavailable', 'native-schedule-unavailable']);
// Planning warnings are application-owned explanations, but their prefixes may
// contain private installation labels. Keep only exact supported wording.
const PLAN_WARNINGS = [
  'Only one externally balanced charger can be included in a shared allocation.',
  'Automatic connection information is required before changing a charger schedule.',
  'Equalizer available current is unavailable; charging is allowed now.',
  'A readiness deadline has passed; charging is allowed now.',
  'No available electricity prices cover the remaining readiness horizon.',
  'No available electricity prices cover an eligible charging time before ready-by; charging is allowed now.',
  'Prices do not yet cover the full ready-by period. The schedule will be reconsidered when more prices arrive.',
  'The requested target exceeds the reported vehicle limit.',
  'Predicted charging capacity cannot deliver this minimum by its ready-by time.',
  'Household history is unavailable. Charging is allowed while preparation retries.',
  'Household history is being prepared. Charging is allowed until the forecast is ready.',
  'The charger cannot represent the proposed local start date. Charging is allowed while a supported schedule is prepared.',
];
const CHARGER_PLAN_WARNINGS = [
  'its scheduled load cannot be estimated until current and voltage are available.',
  'charging power cannot be estimated until current and voltage are available.',
  'charging current or AC voltage is unavailable; charging is allowed now.',
  'its vehicle timer prevents charging before ready-by; the controller allows charging now and the vehicle still controls its start.',
];
function planningEvidence(plan) {
  const warnings = [...new Set((Array.isArray(plan?.warnings) ? plan.warnings : []).map(warning => {
    if (PLAN_WARNINGS.includes(warning)) return warning;
    const detail = CHARGER_PLAN_WARNINGS.find(text => typeof warning === 'string' && warning.endsWith(`: ${text}`));
    return detail ? `A charger: ${detail}` : 'Additional planning warning details were not retained.';
  }))];
  const assumptions = (Array.isArray(plan?.assumptions) ? plan.assumptions : []).filter(row =>
    row?.code === 'maximum-available-current' && Number.isFinite(row.maximumCurrentA) && row.maximumCurrentA > 0
    && row.maximumCurrentA <= 1000 && ['reported-maximum', 'configured-maximum'].includes(row.source))
    .slice(0, 1).map(({ code, maximumCurrentA, source }) => ({ code, maximumCurrentA, source }));
  return { plannerReason: plan?.reason == null ? null : PLAN_REASONS.has(plan.reason) ? plan.reason : 'unavailable', warnings, assumptions };
}
const time = value => Number.isSafeInteger(value) && value >= 0;
const number = value => Number.isFinite(value) ? value : null;
const at = value => time(value) ? value : null;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clone = value => structuredClone(value);
const fresh = (value, now, age = 2 * MINUTE) => time(value) && value <= now && now - value <= age;
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const source = value => SOURCES.has(value) ? value : 'unavailable';

export function chargingDiagnosticSessionId(view) {
  const sessionId = view?.request?.sessionId ?? view?.vehicle?.sessionId;
  const connectedAt = at(view?.control?.session?.connectedAt ?? view?.progress?.connectionAt);
  return typeof view?.association === 'string' && typeof sessionId === 'string' && connectedAt !== null
    ? hash([hash(view.association), sessionId, connectedAt]) : null;
}

function field(value) {
  return { value: value?.available === false ? null : number(value?.value), source: source(value?.source),
    assumed: value?.assumed === true, measuredAt: at(value?.measuredAt), receivedAt: at(value?.receivedAt) };
}
function periods(value) {
  return (Array.isArray(value) ? value : []).filter(row => time(row?.startAt) && (row.endAt === null || time(row.endAt) && row.endAt > row.startAt))
    .map(row => ({ startAt: row.startAt, endAt: row.endAt }));
}
function planFor(view, now) {
  const plan = view.plan;
  const inputAvailable = typeof view.request?.sessionId === 'string' && view.values?.connected?.available === true
    && view.values.connected.value === true && view.telemetry?.providerConnected !== false && view.control?.snapshot?.online !== false;
  const automatic = typeof view.settings?.enabled === 'boolean' ? view.settings.enabled : null;
  const chargeNow = inputAvailable ? view.request.chargeNow === true : null;
  const state = !inputAvailable ? 'unknown' : view.request.pause ? 'manual' : automatic === false && chargeNow === false ? 'disabled'
    : ['disabled', 'observing', 'manual', 'released', 'release', 'disconnected', 'unavailable', 'waiting'].includes(plan?.state) ? plan.state : 'unknown';
  const noSchedule = !inputAvailable || ['disabled', 'observing', 'manual', 'disconnected', 'unavailable'].includes(state);
  const rows = noSchedule ? [] : periods(plan?.periods);
  if (!noSchedule && !rows.length && time(plan?.startAt)) rows.push({ startAt: plan.startAt, endAt: null });
  const installed = periods(view.control?.execution?.periods);
  const scheduleState = !inputAvailable ? 'unknown' : !rows.length ? 'none'
    : installed.length && equal(remainingPeriods(installed, now), remainingPeriods(rows, now)) ? 'installed' : 'proposed';
  const settings = Object.fromEntries(['readyBy', 'manualSoc', 'minimumSoc', 'capacityKwh'].map(key => [key,
    !inputAvailable ? null : key === 'readyBy' ? /^([01]\d|2[0-3]):[0-5]\d$/.test(view.settings?.readyBy ?? '') ? view.settings.readyBy : null
      : number(view.settings?.[key])]));
  const deadlineAt = inputAvailable ? at(view.deadlineAt ?? plan?.deadlineAt) : null;
  const priceEvidence = inputAvailable && automatic === true && rows.length ? priceIntervals(plan?.priceSnapshot, now, deadlineAt) : null;
  return { at: now, reason: 'initial-plan', state, automatic, chargeNow, scheduleState,
    ...planningEvidence(inputAvailable ? plan : null),
    inputStatus: inputAvailable ? 'available' : 'unavailable', settings, changes: [], periods: rows, deadlineAt,
    provisional: inputAvailable && plan?.provisional === true,
    feasible: inputAvailable && typeof plan?.feasible === 'boolean' ? plan.feasible : null,
    requiredGridKwh: inputAvailable ? number(view.requiredGridKwh) : null,
    vehicleId: inputAvailable && VEHICLES.has(view.vehicle?.id) && view.vehicle.state === 'identified' ? view.vehicle.id : null,
    inputs: { soc: field(inputAvailable ? view.values?.soc : null), target: field(inputAvailable ? view.values?.minimumSoc : null),
      capacity: field(inputAvailable ? view.values?.capacityKwh : null) },
    nativeStartAt: inputAvailable ? at(view.values?.vehicleNotBefore?.available ? view.values.vehicleNotBefore.value : null) : null,
    nativeStartKnown: inputAvailable && view.values?.vehicleNotBefore?.available === true
      && (view.values.vehicleNotBefore.value === null || time(view.values.vehicleNotBefore.value)),
    flexibility: inputAvailable && view.request?.flexibility ? {
      normalReadyByAt: at(view.request.flexibility.normalReadyByAt),
      checkpointAt: at(view.request.flexibility.activeDefer?.checkpointAt),
      effectiveReadyByAt: deadlineAt,
      action: ['allow', 'cancel', 'consume'].includes(view.request.flexibility.lastTransition?.action)
        ? view.request.flexibility.lastTransition.action : null,
      transitionAt: at(view.request.flexibility.lastTransition?.at),
    } : null,
    priceIntervals: priceEvidence };
}
function remainingPeriods(rows, now) {
  // A completed period disappearing, or an open release's start moving with
  // the clock, changes no remaining charging instruction.
  return rows.filter(row => row.endAt === null || row.endAt > now).map(row => ({
    startAt: Math.floor(Math.max(now, row.startAt) / MINUTE),
    endAt: row.endAt === null ? null : Math.floor(row.endAt / MINUTE) }));
}
function priceIntervals(snapshot, now, deadlineAt) {
  if (!Array.isArray(snapshot) || deadlineAt === null) return null;
  const rows = snapshot.filter(row => Array.isArray(row) && time(row[0]) && time(row[1]) && row[1] > row[0] && Number.isFinite(row[2]))
    // Preserve publication bounds for immutable storage. The event's own at /
    // deadlineAt delimit its horizon; public pages clip it when reconstructed.
    .map(([startAt, endAt, priceCtPerKwh]) => ({ startAt, endAt, priceCtPerKwh }))
    .filter(row => row.endAt > now && row.startAt < deadlineAt).sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt);
  const result = [];
  for (const row of rows) {
    const previous = result.at(-1);
    if (previous && row.startAt < previous.endAt) return null; // Conflicting coverage is unknown.
    if (previous?.endAt === row.startAt && previous.priceCtPerKwh === row.priceCtPerKwh) previous.endAt = row.endAt;
    else result.push(row);
  }
  return result;
}
function priceChanges(before, next, now) {
  if (!Array.isArray(before?.priceIntervals) || !Array.isArray(next.priceIntervals)
    || before.automatic !== true || next.automatic !== true || !time(before.deadlineAt) || !time(next.deadlineAt)) return [];
  // Compare only the shared remaining request horizon. A longer ready-by
  // horizon is a request change, not evidence of newly published rates.
  const old = before.priceIntervals, current = next.priceIntervals;
  const endAt = Math.min(before.deadlineAt, next.deadlineAt);
  const boundaries = [...new Set([now, endAt, ...[...old, ...current].flatMap(row => [row.startAt, row.endAt])])]
    .filter(value => value >= now && value <= endAt).sort((a, b) => a - b);
  const revisedBefore = [], revisedAfter = [], added = [];
  for (let index = 0; index < boundaries.length - 1; index++) {
    const startAt = boundaries[index], endAt = boundaries[index + 1];
    const previous = old.find(row => row.startAt <= startAt && row.endAt >= endAt);
    const candidate = current.find(row => row.startAt <= startAt && row.endAt >= endAt);
    if (!candidate) continue; // Expiry or missing rates does not revise an observed price.
    if (!previous) added.push({ startAt, endAt, priceCtPerKwh: candidate.priceCtPerKwh });
    else if (Math.abs(previous.priceCtPerKwh - candidate.priceCtPerKwh) > 1e-7) {
      revisedBefore.push({ startAt, endAt, priceCtPerKwh: previous.priceCtPerKwh });
      revisedAfter.push({ startAt, endAt, priceCtPerKwh: candidate.priceCtPerKwh });
    }
  }
  return [...(revisedAfter.length ? [{ field: 'prices', before: revisedBefore, after: revisedAfter }] : []),
    ...(added.length ? [{ field: 'priceAvailability', before: [], after: added }] : [])];
}
function planChanges(history, next, now) {
  const previous = history.at(-1);
  if (!previous) return [];
  const changes = [];
  const change = (field, before, after) => { if (before !== null && before !== undefined && after !== null && after !== undefined && !equal(before, after))
    changes.push({ field, before, after }); };
  change('automatic', previous.automatic, next.automatic);
  // Unavailable connection/request data is not an instruction to remove a
  // schedule, forget a vehicle, clear a timer or alter the user's settings.
  if (next.inputStatus !== 'available') return changes;
  const known = [...history].reverse().find(row => row.inputStatus === 'available');
  if (!known) return [...changes, { field: 'schedule', before: null, after: next.scheduleState }];
  change('chargeNow', known.chargeNow, next.chargeNow);
  const stateMeaning = value => value === 'released' ? 'release' : value;
  change('state', stateMeaning(known.state), stateMeaning(next.state));
  change('feasible', known.feasible, next.feasible);
  change('provisional', known.provisional, next.provisional);
  change('plannerReason', known.plannerReason, next.plannerReason);
  change('warnings', known.warnings, next.warnings);
  change('assumptions', known.assumptions, next.assumptions);
  change('flexibility', known.flexibility ?? null, next.flexibility);
  if (known.scheduleState !== 'unknown' && next.scheduleState !== 'unknown') change('schedule', known.scheduleState, next.scheduleState);
  const periodChanges = !equal(remainingPeriods(known.periods, now), remainingPeriods(next.periods, now));
  if (periodChanges) changes.push({ field: 'periods', before: clone(known.periods), after: clone(next.periods) });
  const identityUnknown = next.vehicleId === null && known.vehicleId !== null;
  if (next.vehicleId !== null && known.vehicleId !== next.vehicleId) changes.push({ field: 'vehicle', before: known.vehicleId, after: next.vehicleId });
  if (!identityUnknown) {
    change('readyBy', known.deadlineAt, next.deadlineAt);
    change('startingSoc', known.settings?.manualSoc, next.settings.manualSoc);
    for (const key of ['target', 'capacity']) {
      const after = next.inputs[key], automaticSource = item => !['manual-fallback', 'session-anchor', 'session-request', 'unavailable'].includes(item?.source);
      // A temporary fallback is an assumption, not a replacement vehicle
      // reading. Compare a recovered feed with its last comparable observation.
      const candidates = [...history].reverse().filter(row => row.inputStatus === 'available' && Number.isFinite(row.inputs?.[key]?.value));
      const reference = automaticSource(after) ? candidates.find(row => automaticSource(row.inputs[key])) ?? candidates[0] : candidates[0];
      const before = reference?.inputs[key];
      if (after.source === 'manual-fallback' && automaticSource(before)) continue;
      change(key, before?.value, after.value);
    }
    const previousTimer = [...history].reverse().find(row => row.inputStatus === 'available' && row.nativeStartKnown === true);
    if (next.nativeStartKnown && (previousTimer ? next.nativeStartAt !== previousTimer.nativeStartAt : next.nativeStartAt !== null))
      changes.push({ field: 'nativeStart', before: previousTimer?.nativeStartAt ?? null, after: next.nativeStartAt });
  }
  const previousPrices = [...history].reverse().find(row => row.inputStatus === 'available' && Array.isArray(row.priceIntervals));
  changes.push(...priceChanges(previousPrices, next, now));
  if (changes.length && !identityUnknown && next.inputs.soc.value !== null && known.inputs.soc.value !== null
    && next.inputs.soc.source !== 'manual-fallback' && next.inputs.soc.value !== known.inputs.soc.value)
    changes.push({ field: 'soc', before: known.inputs.soc.value, after: next.inputs.soc.value });
  return changes;
}
function planReason(changes, initial = false) {
  if (initial) return 'initial-plan';
  const fields = new Set(changes.map(row => row.field));
  if (fields.has('automatic') || fields.has('chargeNow')) return 'charging-choice';
  if (fields.has('flexibility')) return 'charging-flexibility';
  if (fields.has('vehicle')) return 'vehicle-identification';
  if (fields.has('readyBy') || fields.has('startingSoc')) return 'session-settings';
  if (fields.has('target')) return 'target-update';
  if (fields.has('capacity')) return 'capacity-update';
  if (fields.has('nativeStart')) return 'vehicle-start-update';
  if (fields.has('prices')) return 'price-update';
  if (fields.has('priceAvailability')) return 'price-availability';
  if (fields.has('periods')) return 'charging-periods';
  return 'schedule-state';
}
function observation(view, now) {
  const values = view.values ?? {}, control = view.control ?? {}, snapshot = control.snapshot ?? {};
  const readAt = at(snapshot.readAt ?? view.telemetry?.readAt);
  const providerLive = view.telemetry?.providerConnected !== false && snapshot.online !== false;
  const physicalFresh = providerLive && fresh(readAt, now);
  const rawError = control.errorCode || view.error || (CONTROL_ERRORS.has(control.reason) ? control.reason : null);
  const errorCode = rawError ? CONTROL_ERRORS.has(rawError) ? rawError : 'control-error' : null;
  const reasonCode = view.request?.pause ? 'session-pause' : CONTROL_REASONS.has(control.reasonCode) ? control.reasonCode
    : CONTROL_REASONS.has(control.reason) ? control.reason : errorCode;
  // A short input-admission hold blocks new Shelly commands. The controller
  // can still confirm its accepted instruction from the committed observations.
  const retainedConfirmation = snapshot.transport === 'shelly-evse' && snapshot.observationReady === true
    && control.confirmed === true && !control.pending
    && ['evse-input-persistence-pending', 'evse-source-time-pending'].includes(snapshot.commandBlockReason);
  const controlAvailability = snapshot.online === false || view.telemetry?.providerConnected === false
    || errorCode !== null || snapshot.controlReady === false && !retainedConfirmation
    || snapshot.faulted === true || snapshot.authorizationBlocked === true
    || ['unavailable', 'uncertain', 'ownership-uncertain'].includes(control.phase) ? 'unavailable'
      : readAt === null ? 'unknown' : physicalFresh ? 'available' : 'unavailable';
  const chargingField = values.charging, powerField = values.powerKw;
  const fieldFresh = item => item?.available === true && item.assumed !== true && item.retained !== true
    && fresh(item.measuredAt ?? item.receivedAt, now);
  const power = field(powerField), powerAt = power.measuredAt ?? power.receivedAt;
  const connectionAt = at(control.session?.connectedAt ?? view.progress?.connectionAt);
  const powerKw = physicalFresh && fieldFresh(powerField) && power.value >= 0 && power.value !== null
    && (connectionAt === null || powerAt >= connectionAt) ? power.value : null;
  // Charger status describes its state machine. Only measured power establishes
  // draw; even that includes vehicle auxiliaries, not solely battery charging.
  const charging = powerKw === null ? null : powerKw > 0.1;
  const reportedCharging = physicalFresh && chargingField?.available === true && chargingField.retained !== true
    && typeof chargingField.value === 'boolean' && (chargingField.measuredAt == null || at(chargingField.measuredAt) !== null && chargingField.measuredAt <= now)
    ? chargingField.value : null;
  const reportedChargingEvidence = { source: source(chargingField?.source), measuredAt: at(chargingField?.measuredAt),
    receivedAt: at(chargingField?.receivedAt) };
  const vehicleId = view.vehicle?.state === 'identified' && VEHICLES.has(view.vehicle.id) ? view.vehicle.id : null;
  const soc = field(values.soc), target = field(values.minimumSoc), nativeTarget = field(values.vehicleCeilingSoc);
  // The battery reading may advance slowly; live feed admission remains the
  // runtime's job. A cached/assumed/manual value cannot prove completion.
  const vehicleSoc = vehicleId !== null && values.soc?.available === true && !soc.assumed && values.soc.retained !== true
    && ['bmw-cardata', 'teslamate', 'mqtt', 'vehicle'].includes(soc.source)
    && fresh(soc.measuredAt ?? soc.receivedAt, now, 15 * MINUTE)
    && view.vehicleMqtt?.available !== false && view.vehicleMqtt?.reason !== 'vehicle-feed-stale';
  const activeId = view.identification?.active === true;
  const controlled = view.settings?.enabled === true || view.request?.chargeNow === true || Boolean(view.request?.pause);
  const pausedHere = Boolean(view.request?.pause);
  const confirmedSessionPause = pausedHere && control.sessionPause?.active === true
    && control.sessionPause.requestedAt === view.request.pause.requestedAt && control.sessionPause.confirmed === true;
  const manual = !pausedHere && Boolean(control.manual || ['yielded', 'manual'].includes(control.phase));
  const installed = periods(control.execution?.periods);
  const proposed = periods(view.plan?.periods);
  const applicable = installed.length ? installed : proposed;
  const finalStartAt = at(control.execution?.finalStartAt ?? view.plan?.finalStartAt);
  const open = applicable.some(row => row.startAt <= now && (row.endAt === null || row.endAt > now))
    || finalStartAt !== null && now >= finalStartAt;
  const expectation = view.request?.pause ? 'hold' : manual ? 'manual' : activeId ? 'identification' : !controlled ? 'observe'
    : control.released === true || view.request?.chargeNow === true || !installed.length && view.plan?.provisional === true ? 'allow'
      : applicable.length ? open ? 'allow' : 'hold' : 'unknown';
  const pending = Boolean(control.pending || control.confirmed === false && !confirmedSessionPause
    || ['unconfirmed', 'pause-unconfirmed', 'uncertain', 'ownership-uncertain'].includes(control.phase));
  const pauseConfirmed = physicalFresh && charging === false && !pending && controlAvailability === 'available'
    && (pausedHere ? confirmedSessionPause : control.pauseConfirmed === true || ['paused', 'waiting'].includes(control.phase));
  const releaseConfirmed = physicalFresh && !pending && controlAvailability === 'available' && ['active', 'released', 'provisional'].includes(control.phase);
  const targetApplicable = physicalFresh && values.minimumSoc?.available === true && target.value !== null && view.request != null
    && (!['manual-fallback', 'session-anchor'].includes(target.source) || vehicleId !== null);
  return { readAt, physicalFresh, charging, powerKw, power, reportedCharging, reportedChargingEvidence, targetApplicable,
    controlAvailability, errorCode, reasonCode, handoverConfirmed: typeof control.handoverConfirmed === 'boolean' ? control.handoverConfirmed : null,
    requestKnown: physicalFresh && values.connected?.available === true && values.connected.value === true && typeof view.request?.sessionId === 'string',
    automaticEnabled: typeof view.settings?.enabled === 'boolean' ? view.settings.enabled : null,
    chargeNow: view.request ? view.request.chargeNow === true : null,
    scheduleState: pausedHere ? 'none' : installed.length ? 'installed' : controlled && proposed.length ? 'proposed' : controlled ? 'unknown' : 'none',
    vehicleId, soc, target, nativeTarget, vehicleSoc, phase: PHASES.has(control.phase) ? control.phase : 'unknown',
    identification: ID_PHASES.has(view.identification?.phase) ? view.identification.phase : null,
    identificationReason: ID_REASONS.has(view.identification?.reason) ? view.identification.reason : null,
    identificationActive: activeId, expectation, instructionBasis: installed.length ? 'installed-execution' : 'proposed-plan',
    pauseConfirmed, releaseConfirmed, pending, controlled, manual, error: errorCode !== null,
    nativeStartAt: values.vehicleNotBefore?.available === true ? at(values.vehicleNotBefore.value) : null,
    supplyBlocked: values.availableCurrentA?.available === true && values.availableCurrentA.value === 0,
    deadlineAt: at(view.deadlineAt), remainingGridKwh: number(view.progress?.remainingGridKwh ?? view.requiredGridKwh),
    deliveredGridKwh: number(view.progress?.deliveredGridKwh), energyIncomplete: view.progress?.basis?.energyCoverageIncomplete !== false,
    energyAt: at(view.progress?.basis?.lastMeasuredAt), targetConflict: view.targetSelection?.conflict ?? null };
}

// Passive incident ingestion is independent of the removable recovery policy.
// Cursor and immutable rows commit together, including native cycles between views.
function deviceIncidents(record, view, now) {
  const reboot = view.control?.snapshot?.reboot;
  for (const entry of reboot?.events ?? []) {
    if (!validShellyRebootEvent(entry) || entry.sequence <= (record.rebootCursor ?? 0) || entry.at > now) continue;
    record.rebootCursor = entry.sequence;
    if (entry.connectedAt !== record.startedAt) continue;
    event(record, entry.at, 'evidence', entry.code, { incidentId: entry.incidentId, policy: entry.policy,
      ...(entry.model === undefined ? {} : { model: entry.model }),
      ...(entry.firmware === undefined ? {} : { firmware: entry.firmware }), reboot: clone(entry.reboot) });
    if (entry.code === 'shelly-reboot-reconciliation' && record.rebootIssueId !== entry.incidentId) {
      // One occurrence per boot, even if an earlier boot is still unresolved.
      finding(record, 'reboot-state-reconciliation', false, entry.at, 'attention', 'superseded-by-reboot');
      record.rebootIssueId = entry.incidentId;
      finding(record, 'reboot-state-reconciliation', true, entry.at);
    }
    if (entry.code === 'shelly-reboot-restored' && record.rebootIssueId === entry.incidentId)
      finding(record, 'reboot-state-reconciliation', false, entry.at, 'attention', 'reboot-control-reconciled');
    if (entry.code === 'shelly-reboot-superseded' && record.rebootIssueId === entry.incidentId)
      finding(record, 'reboot-state-reconciliation', false, entry.at, 'attention', 'superseded-by-reboot');
  }
  for (const entry of view.control?.compatibility?.events ?? []) {
    if (!Number.isSafeInteger(entry.sequence) || entry.sequence <= (record.permissionCursor ?? 0)
      || !time(entry.at) || entry.at > now) continue;
    record.permissionCursor = entry.sequence;
    event(record, entry.at, 'evidence', entry.code, Object.fromEntries(
      ['policy', 'sourceAt', 'receivedAt', 'origin', 'attempt', 'currentA', 'startAt', 'acceptedAt', 'model', 'firmware']
        .filter(key => entry[key] !== undefined).map(key => [key, entry[key]])));
    if (entry.code === 'shelly-pause-interrupted') {
      finding(record, 'sys-pause-interruption', true, entry.at);
      finding(record, 'sys-pause-interruption', false, entry.at, 'attention', 'evidence-reconciled');
    }
    if (entry.code === 'shelly-sys-off') finding(record, 'sys-permission-interruption', true, entry.at);
    if (['shelly-permission-restored', 'shelly-recovery-restored'].includes(entry.code))
      finding(record, 'sys-permission-interruption', false, entry.at, 'attention', 'native-permission-restored');
    if (entry.code === 'shelly-recovery-waiting') finding(record, 'sys-startup-recovery', true, entry.at);
    if (entry.code === 'shelly-recovery-restored') finding(record, 'sys-startup-recovery', false, entry.at, 'attention', 'sustained-draw-observed');
    if (entry.code === 'shelly-recovery-cancelled') finding(record, 'sys-startup-recovery', false, entry.at, 'attention', 'request-changed');
  }
}

function event(record, now, kind, code, extra = {}) {
  record.events.push({ sequence: ++record.counts.events, at: now, kind, code, ...extra });
}
function verify(record, key, now) {
  if (record.coverage[key].state !== 'verified') {
    record.coverage[key] = { state: 'verified', at: now };
    event(record, now, 'check', key);
  }
}
function finding(record, code, active, now, severity = 'attention', resolution = null) {
  const current = record.findings.find(row => row.code === code && row.resolvedAt === null);
  if (active && !current) {
    const summary = record.findings.find(row => row.code === code);
    if (summary) {
      Object.assign(summary, { count: summary.count + 1, lastAt: now, activeFirstAt: now, resolvedAt: null, context: clone(record.findingContext) });
      delete summary.resolution;
    }
    else record.findings.push({ code, severity, firstAt: now, activeFirstAt: now, lastAt: now, resolvedAt: null,
      context: clone(record.findingContext), count: 1 });
    record.counts.findings++;
    event(record, now, 'finding', code, { severity, episode: summary?.count ?? 1, context: clone(record.findingContext) });
  } else if (active && current && code === 'control-unconfirmed') {
    const cause = context => ['basis', 'automaticEnabled', 'chargeNow', 'errorCode', 'reasonCode'].map(key => context?.[key]);
    if (!equal(cause(current.context), cause(record.findingContext))) {
      current.context = clone(record.findingContext); current.lastAt = now;
      event(record, now, 'finding-update', code, { severity: current.severity, episode: current.count, context: clone(record.findingContext) });
    }
  } else if (!active && current) {
    current.resolvedAt = now; current.lastAt = now;
    if (resolution) current.resolution = resolution; else delete current.resolution;
    event(record, now, 'recovery', code, { severity: current.severity, episode: current.count,
      context: clone(record.findingContext), ...(resolution ? { resolution } : {}) });
  }
}
function condition(record, code, active, now, delay, severity = 'attention') {
  if (!active) { delete record.pendingChecks[code]; finding(record, code, false, now, severity); return; }
  const firstAt = record.pendingChecks[code] ??= now;
  if (now - firstAt >= delay) finding(record, code, true, now, severity);
}
function targetReached(current, record, now) {
  return current.physicalFresh && current.vehicleSoc && current.target.value !== null && current.soc.value !== null
    && current.soc.value >= current.target.value && (current.soc.measuredAt ?? current.soc.receivedAt) >= record.startedAt
    && (current.soc.measuredAt ?? current.soc.receivedAt) <= now;
}
function controlContext(current) {
  return { basis: current.instructionBasis, confirmed: current.pauseConfirmed || current.releaseConfirmed,
    automaticEnabled: current.automaticEnabled, chargeNow: current.chargeNow,
    availability: current.controlAvailability, physicalKnown: current.charging !== null,
    errorCode: current.errorCode, reasonCode: current.reasonCode, handoverConfirmed: current.handoverConfirmed };
}
function assess(record, current, now, idleProcessing = false) {
  record.findingContext = controlContext(current);
  const previous = record.current;
  // A lapse is not a continuous observation of a failure. In particular,
  // restart cannot convert time spent offline into a verified physical pause.
  const gap = record.observedAt !== null && now - record.observedAt > 3 * MINUTE;
  if (gap) { record.pendingChecks = {}; event(record, now, 'evidence', 'observation-gap',
    { fromAt: record.observedAt, toAt: now }); }
  current.physicalUnknownSince = current.charging === null ? previous?.physicalUnknownSince ?? now : null;
  if (current.charging === null && previous?.charging !== null) event(record, now, 'evidence', 'physical-evidence-lost',
    { fromAt: now, toAt: null, lastKnownAt: record.observedAt,
      source: previous?.power?.source ?? 'unavailable',
      measuredAt: previous?.power?.measuredAt ?? null, receivedAt: previous?.power?.receivedAt ?? null, physicalKnown: false });
  if (current.charging !== null && previous?.charging === null) event(record, now, 'evidence', 'physical-evidence-restored',
    { fromAt: previous.physicalUnknownSince ?? record.observedAt, toAt: now,
      source: current.power.source,
      measuredAt: current.power.measuredAt, receivedAt: current.power.receivedAt, physicalKnown: true });
  if (previous && previous.expectation !== current.expectation) record.expectationAt = now;
  if (!previous || previous.charging !== current.charging || gap && current.charging !== null) {
    const transition = !gap && previous?.charging !== null && typeof previous?.charging === 'boolean'
      && (current.power.measuredAt ?? current.power.receivedAt) > (previous.power?.measuredAt ?? previous.power?.receivedAt ?? Infinity);
    const code = current.charging === null ? 'physical-unknown' : current.charging
      ? transition ? 'charging-started' : 'charging-observed' : transition ? 'charging-stopped' : 'not-charging-observed';
    event(record, now, 'physical', code, { source: current.power.source, basis: 'measured-power',
      measuredAt: current.charging === null ? null : current.power.measuredAt,
      receivedAt: current.charging === null ? null : current.power.receivedAt, powerKw: current.powerKw });
  }
  if (!previous || previous.reportedCharging !== current.reportedCharging) {
    event(record, now, 'charger-status', current.reportedCharging === null ? 'charger-status-unknown'
      : current.reportedCharging ? 'charger-reports-charging' : 'charger-reports-not-charging',
    { ...current.reportedChargingEvidence, powerKw: current.powerKw,
      powerMeasuredAt: current.power.measuredAt, powerReceivedAt: current.power.receivedAt });
  }
  const materialControl = row => {
    const context = controlContext(row);
    if (idleProcessing && previous?.physicalFresh && current.physicalFresh
      && previous.charging === false && current.charging === false
      && !previous.pending && !current.pending && previous.manual === current.manual
      && previous.expectation === 'hold' && current.expectation === 'hold'
      && !previous.error && !current.error && !gap) {
      delete context.availability; delete context.confirmed;
    }
    return context;
  };
  if (!previous || previous.phase !== current.phase || !equal(materialControl(previous), materialControl(current)))
    event(record, now, 'control', current.phase, controlContext(current));
  if (current.identification !== null && (!previous || previous.identification !== current.identification
    || previous.identificationReason !== current.identificationReason))
    event(record, now, 'identification', current.identification, { reasonCode: current.identificationReason });
  if (previous?.vehicleId !== current.vehicleId && current.vehicleId) event(record, now, 'vehicle', 'identified', { vehicleId: current.vehicleId });
  if (current.vehicleId) { record.vehicleId = current.vehicleId; verify(record, 'identification', now); }
  if (current.charging === true) {
    if (!record.firstChargingAt) record.firstChargingAt = now;
    if (current.expectation === 'allow' && current.releaseConfirmed) verify(record, 'initialRelease', now);
    if (record.coverage.pause.state === 'verified' && current.expectation === 'allow' && current.releaseConfirmed)
      verify(record, 'resume', now);
  }
  if (current.expectation === 'hold' && current.pauseConfirmed && record.firstChargingAt) verify(record, 'pause', now);
  if (current.deliveredGridKwh > 0 && !current.energyIncomplete && fresh(current.energyAt, now, 5 * MINUTE)) verify(record, 'energy', now);
  const withdrawnTarget = record.outcome.target !== undefined && current.target.source === 'manual-fallback'
    && record.outcome.targetSource !== 'manual-fallback' && current.target.value !== record.outcome.target;
  const reached = !withdrawnTarget && targetReached(current, record, now);
  // A withdrawn vehicle target may expose the configured fallback while the
  // charger remains online. That is not a newly requested target. A configured
  // target can change only when it was already the confirmed target's basis.
  const targetChanged = record.outcome.state === 'target-confirmed' && current.targetApplicable
    && record.outcome.target !== current.target.value
    && (current.target.source !== 'manual-fallback' || record.outcome.targetSource === 'manual-fallback');
  if (reached) {
    if (targetChanged) record.coverage.targetAttainment = { state: 'not-exercised' };
    verify(record, 'targetAttainment', now);
    if (record.outcome.state !== 'target-confirmed' || targetChanged) {
      record.outcome = { state: 'target-confirmed', at: now, basis: 'vehicle-reading', target: current.target.value, targetSource: current.target.source };
      event(record, now, 'outcome', 'target-confirmed', { measuredAt: current.soc.measuredAt, receivedAt: current.soc.receivedAt, target: current.target.value });
    }
  } else if (targetChanged) {
    record.outcome = { state: 'in-progress', at: now, basis: 'target-changed' };
    record.coverage.targetAttainment = { state: 'not-exercised' };
    event(record, now, 'outcome', 'target-changed');
  } else if (record.outcome.state !== 'target-confirmed') {
    const missed = !withdrawnTarget && current.targetApplicable && current.physicalFresh && current.vehicleSoc
      && current.deadlineAt !== null && now >= current.deadlineAt
      && (current.soc.measuredAt ?? current.soc.receivedAt) >= current.deadlineAt
      && (current.soc.measuredAt ?? current.soc.receivedAt) >= record.startedAt
      && current.soc.value !== null && current.target.value !== null && current.soc.value < current.target.value;
    const estimated = current.remainingGridKwh !== null && current.remainingGridKwh <= 0;
    const priorMiss = record.outcome.state === 'deadline-missed';
    const changedRequest = priorMiss && (current.requestKnown && time(current.deadlineAt) && time(record.outcome.deadlineAt)
      && current.deadlineAt !== record.outcome.deadlineAt || current.targetApplicable && record.outcome.target !== undefined
      && current.target.value !== record.outcome.target
      && (current.target.source !== 'manual-fallback' || record.outcome.targetSource === 'manual-fallback'));
    const state = missed || priorMiss && !changedRequest ? 'deadline-missed' : estimated ? 'target-estimated' : 'in-progress';
    if (record.outcome.state !== state || missed && (record.outcome.target !== current.target.value || record.outcome.deadlineAt !== current.deadlineAt)) {
      record.outcome = { state, at: now, basis: missed ? 'vehicle-reading' : estimated ? 'energy-estimate' : 'observation',
        ...(missed ? { target: current.target.value, targetSource: current.target.source, deadlineAt: current.deadlineAt } : {}) };
      event(record, now, 'outcome', state, missed ? { measuredAt: current.soc.measuredAt, receivedAt: current.soc.receivedAt,
        target: current.target.value, deadlineAt: current.deadlineAt } : {});
    }
    if (missed) finding(record, 'deadline-missed', true, now);
    else if (changedRequest) finding(record, 'deadline-missed', false, now, 'attention', 'request-changed');
  }
  if (reached) finding(record, 'deadline-missed', false, now);
  finding(record, 'deadline-unverified', current.deadlineAt !== null && now >= current.deadlineAt
    && !['target-confirmed', 'deadline-missed'].includes(record.outcome.state), now, 'unknown');
  // Requested readiness and native vehicle completion are separate. A stopped
  // charger, manual target or energy estimate alone proves neither completion.
  const targetConflict = current.targetConflict ?? record.findings.some(row => row.code === 'target-conflict' && row.resolvedAt === null);
  if (current.physicalFresh && current.vehicleSoc && current.charging === false && current.nativeTarget.value !== null
    && !current.nativeTarget.assumed && ['bmw-cardata', 'teslamate', 'mqtt', 'vehicle'].includes(current.nativeTarget.source)
    && current.soc.value >= current.nativeTarget.value && (current.soc.measuredAt ?? current.soc.receivedAt) >= record.startedAt
    && !targetConflict) verify(record, 'completion', now);
  const settling = now - record.expectationAt < 2 * MINUTE;
  condition(record, 'charging-during-hold', !gap && !settling && current.physicalFresh && current.charging === true
    && current.expectation === 'hold', now, 2 * MINUTE);
  condition(record, 'control-unconfirmed', current.controlled && (current.pending || current.error), now, 3 * MINUTE);
  condition(record, 'telemetry-unavailable', !current.physicalFresh || current.charging === null, now, 5 * MINUTE, 'unknown');
  const waiting = !settling && current.physicalFresh && current.charging === false && current.expectation === 'allow'
    && current.releaseConfirmed && record.outcome.state !== 'target-confirmed' && current.remainingGridKwh > 0;
  condition(record, 'permitted-without-draw', waiting && !current.supplyBlocked
    && !(current.nativeStartAt !== null && current.nativeStartAt > now), now, 10 * MINUTE);
  finding(record, 'vehicle-timer', waiting && current.nativeStartAt !== null && current.nativeStartAt > now, now, 'explained');
  finding(record, 'supply-unavailable', waiting && current.supplyBlocked, now, 'explained');
  finding(record, 'manual-priority', current.manual, now, 'explained');
  if (current.targetConflict !== null) finding(record, 'target-conflict', current.targetConflict, now, 'explained');
  finding(record, 'identification-inconclusive', current.identification === 'inconclusive' && !current.vehicleId, now, 'unknown');
  if (previous?.vehicleId && !current.vehicleId) finding(record, 'identity-unavailable', true, now, 'unknown');
  if (current.vehicleId) finding(record, 'identity-unavailable', false, now, 'unknown');
  record.current = current;
  record.observedAt = now;
}
function finish(record, now, reason, evidence = {}) {
  record.endedAt = now; record.endReason = reason;
  if (!['target-confirmed', 'deadline-missed'].includes(record.outcome.state))
    record.outcome = { state: reason === 'unplugged' ? 'completion-unknown' : 'interrupted', at: now, basis: reason };
  event(record, now, 'session', reason, evidence);
}
function newRecord(view, now, id, startedAt) {
  return { version: VERSION, id, chargerId: view.id, association: hash(view.association), startedAt, observedFrom: now,
    observedAt: null, endedAt: null, endReason: null, saved: false, savedAt: null,
    vehicleId: null, expectationAt: now, firstChargingAt: null, current: null,
    outcome: { state: 'in-progress', at: now, basis: 'observation' },
    coverage: Object.fromEntries(COVERAGE.map(key => [key, { state: 'not-exercised' }])),
    findings: [], planContext: [], events: [], counts: { events: 0, plans: 0, findings: 0 }, pendingChecks: {}, shared: null };
}
function publicReport(record, now) {
  if (record?.version !== VERSION) throw unsupported();
  // Observer comparison context can hold large price and plan arrays. Detach
  // only the public projection; copying discarded context serves no reader.
  const omitted = new Set(['pendingChecks', 'expectationAt', 'planContext', 'events', 'findingContext', 'association', 'permissionCursor', 'rebootCursor', 'rebootIssueId']);
  const result = clone(Object.fromEntries(Object.keys(record).filter(key => !omitted.has(key))
    .map(key => [key, record[key]])));
  const stale = result.endedAt === null && !fresh(result.observedAt, now, 3 * MINUTE);
  const active = result.findings.filter(row => row.resolvedAt === null);
  const issues = result.findings.filter(row => row.severity === 'attention');
  const plan = record.planContext?.at(-1);
  // Stored public summaries already contain this projection; only observer
  // checkpoints carry the private comparison context used to produce it.
  if (record.planContext) result.planning = { at: plan?.at ?? null,
    state: !plan || plan.inputStatus !== 'available' ? 'unknown' : plan.automatic !== true || plan.chargeNow === true ? 'inactive'
      : plan.feasible === false || plan.provisional === true ? 'degraded' : plan.assumptions?.length ? 'assumed' : 'available',
    plannerReason: plan?.plannerReason ?? null, warnings: clone(plan?.warnings ?? []), assumptions: clone(plan?.assumptions ?? []) };
  result.behavior = active.some(row => row.severity === 'attention') ? 'attention'
    : stale || !result.current?.physicalFresh || result.current?.charging === null || result.current?.pending || result.current?.error
      || result.current?.expectation === 'unknown' || active.some(row => row.severity === 'unknown') ? 'insufficient-evidence'
      : active.some(row => row.severity === 'explained') || issues.length || result.planning?.state === 'degraded' ? 'explained'
        : result.coverage.initialRelease.state === 'verified' || result.coverage.pause.state === 'verified' ? 'expected' : 'observing';
  result.attentionCount = active.filter(row => row.severity === 'attention').length;
  result.recoveredCount = issues.reduce((sum, row) => sum + row.count - (row.resolvedAt === null ? 1 : 0), 0);
  result.evidenceStale = stale;
  result.evaluatedAt = record.observedAt;
  return result;
}

// Keep unchanged comparison/price context ahead of frequently changing fields.
// The journal's reversible text splice can then leave that prefix untouched.
// This changes JSON spelling only; all fields and the current format stay exact.
function checkpointText(record) {
  const { version, id, chargerId, association, startedAt, observedFrom, planContext,
    coverage, findings, outcome, ...current } = record;
  return JSON.stringify({ version, id, chargerId, association, startedAt, observedFrom,
    planContext, coverage, findings, outcome, ...current });
}

// These are comparison references, not retained history. Keep the latest plan
// for each comparison used by planChanges; the complete plans live in SQL events.
function planContext(history, next) {
  const all = [...history, next], keep = new Set([all.at(-1)]);
  const latest = predicate => { const found = all.findLast(predicate); if (found) keep.add(found); };
  latest(row => row.inputStatus === 'available');
  latest(row => row.inputStatus === 'available' && row.nativeStartKnown === true);
  latest(row => row.inputStatus === 'available' && Array.isArray(row.priceIntervals));
  for (const key of ['target', 'capacity']) {
    latest(row => row.inputStatus === 'available' && Number.isFinite(row.inputs?.[key]?.value));
    latest(row => row.inputStatus === 'available' && Number.isFinite(row.inputs?.[key]?.value)
      && !['manual-fallback', 'session-anchor', 'session-request', 'unavailable'].includes(row.inputs[key].source));
  }
  return all.filter(row => keep.has(row));
}
function category(kind) {
  if (['finding', 'finding-update', 'recovery'].includes(kind)) return 'findings';
  if (kind === 'plan' || kind === 'shared') return 'plans';
  if (['physical', 'charger-status', 'outcome', 'session', 'check'].includes(kind)) return 'charging';
  if (['vehicle', 'identification'].includes(kind)) return 'vehicle';
  return kind;
}
function chargerId(value) {
  if (!['charger1', 'charger2'].includes(value)) throw new TypeError('Unknown charging point');
  return value;
}
function reportId(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new TypeError('Invalid charging report identifier');
  return value;
}
function pageLimit(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) throw new TypeError('Report page limit must be between 1 and 100');
  return value;
}
const unsupported = () => new Error('Unsupported charging diagnostics; start a fresh development database');
function validateRecord(row, id) {
  const keys = 'association,chargerId,counts,coverage,current,endReason,endedAt,events,expectationAt,findings,firstChargingAt,id,observedAt,observedFrom,outcome,pendingChecks,planContext,saved,savedAt,startedAt,vehicleId,version';
  if (!row || row.version !== VERSION || row.chargerId !== id || Object.keys(row).filter(key => !['shared', 'permissionCursor', 'rebootCursor', 'rebootIssueId'].includes(key)).sort().join(',') !== keys
    || !/^[a-f0-9]{64}$/.test(row.id) || !/^[a-f0-9]{64}$/.test(row.association)
    || !time(row.startedAt) || !time(row.observedFrom) || !time(row.observedAt) || row.observedAt < row.startedAt
    || !time(row.expectationAt) || row.firstChargingAt !== null && !time(row.firstChargingAt)
    || row.endedAt !== null && (!time(row.endedAt) || row.endedAt < row.startedAt)
    || typeof row.saved !== 'boolean' || row.savedAt !== null && !time(row.savedAt) || row.saved !== (row.savedAt !== null)
    || row.shared !== undefined && !validSharedAssessment(row.shared)
    || row.permissionCursor !== undefined && !time(row.permissionCursor)
    || row.rebootCursor !== undefined && !time(row.rebootCursor)
    || row.rebootIssueId !== undefined && !validShellyBootEpoch(row.rebootIssueId)
    || !row.current || !row.outcome || !row.coverage || COVERAGE.some(name => !row.coverage[name])
    || Object.keys(row.coverage).some(name => !COVERAGE.includes(name)) || !row.pendingChecks
    || !row.counts || ['events', 'plans', 'findings'].some(key => !time(row.counts[key]))
    || !Array.isArray(row.events) || row.events.length || !Array.isArray(row.planContext) || row.planContext.length > 8
    || !Array.isArray(row.findings) || row.findings.length > 24) throw unsupported();
  return row;
}

/** Reports queued for removal are hidden from every reader at once, then their
 * owned rows are deleted in journal-bounded batches. Absent state means none. */
export const chargingReportRemovalKey = key => `${key}:removals`;
export function readChargingReportRemovals(db, key) {
  const row = db.prepare('SELECT value FROM state WHERE key=?').get(chargingReportRemovalKey(key));
  const saved = row ? JSON.parse(row.value) : null;
  if (saved === null) return [];
  if (!saved || saved.version !== REMOVAL_VERSION || Object.keys(saved).sort().join(',') !== 'reports,version'
    || !Array.isArray(saved.reports) || !saved.reports.length || saved.reports.length > REMOVAL_LIMIT) throw unsupported();
  const seen = new Set();
  for (const entry of saved.reports) {
    if (!entry || Object.keys(entry).sort().join(',') !== 'chargerId,reportId' || !['charger1', 'charger2'].includes(entry.chargerId)
      || typeof entry.reportId !== 'string' || !/^[a-f0-9]{64}$/.test(entry.reportId)
      || seen.has(`${entry.chargerId}:${entry.reportId}`)) throw unsupported();
    seen.add(`${entry.chargerId}:${entry.reportId}`);
  }
  return saved.reports;
}
const hiddenReportIds = (removals, chargerId) => JSON.stringify(removals.filter(row => row.chargerId === chargerId).map(row => row.reportId));

export function readChargingDiagnosticState(db, key, saved) {
  if (saved !== undefined && saved !== null && (saved.version !== VERSION || Object.keys(saved).sort().join(',') !== 'chargers,version'
    || !saved.chargers || Array.isArray(saved.chargers))) throw unsupported();
  const state = { version: VERSION, chargers: {} };
  for (const [id, slot] of Object.entries(saved?.chargers ?? {})) {
    if (!['charger1', 'charger2'].includes(id) || !slot || Object.keys(slot).sort().join(',') !== 'association,closedThrough,currentId'
      || !/^[a-f0-9]{64}$/.test(slot.association) || slot.closedThrough !== null && !time(slot.closedThrough)
      || slot.currentId !== null && !/^[a-f0-9]{64}$/.test(slot.currentId)) throw unsupported();
    const row = slot.currentId === null ? null : db.prepare(
      'SELECT checkpoint FROM charging_reports WHERE namespace=? AND charger_id=? AND report_id=?').get(key, id, slot.currentId);
    if (slot.currentId !== null && !row) throw unsupported();
    const current = row ? validateRecord(JSON.parse(row.checkpoint), id) : null;
    if (current && (current.endedAt !== null || current.association !== slot.association)) throw unsupported();
    state.chargers[id] = { association: slot.association, closedThrough: slot.closedThrough, current };
  }
  return state;
}

/** Observer only. Complete immutable event history is stored separately from
 * bounded current checkpoints and report summaries. Construction and queries
 * never write, so the same reader is safe for history viewers and replicas.
 */
export class ChargingSessionDiagnostics {
  constructor({ store, key = 'charging:session-diagnostics', clock = Date.now, retentionDays = 30 }) {
    if (!Number.isSafeInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650)
      throw new TypeError('Charging report retention must be between 1 and 3650 days');
    this.store = store; this.key = key; this.clock = clock; this.retentionDays = retentionDays;
    const saved = store.getState(key);
    this.state = readChargingDiagnosticState(store.db, key, saved);
    this.removalsPending = readChargingReportRemovals(store.db, key).length > 0;
    this.lastSavedAt = 0; this.lastPrunedAt = 0; this.removalRetryAt = 0; this.removalFailures = 0;
    this.onRemovalQueued = null;
  }
  writable() {
    if (this.store.readOnly) throw new Error('Charging reports are read-only');
  }
  removals() { return readChargingReportRemovals(this.store.db, this.key); }
  hidden(id, report) { return this.removals().some(row => row.chargerId === id && row.reportId === report); }
  /** Hide one completed report from every reader in this small write. Its rows
   * are removed later by maintain(), one bounded batch per independent write. */
  queueRemoval(id, report) {
    const removals = this.removals();
    if (removals.some(row => row.chargerId === id && row.reportId === report)) return false;
    if (removals.length >= REMOVAL_LIMIT) {
      throw Object.assign(new Error('Earlier report removals are still in progress. Try again shortly.'), { code: 'removal-busy' });
    }
    this.store.setState(chargingReportRemovalKey(this.key), { version: REMOVAL_VERSION, reports: [...removals, { chargerId: id, reportId: report }] });
    this.store.afterCommit(() => { this.removalsPending = true; this.removalRetryAt = 0; this.onRemovalQueued?.(); });
    return true;
  }
  queueExpiredReport(now) {
    const removals = this.removals();
    const row = this.store.db.prepare(`SELECT charger_id,report_id FROM charging_reports WHERE namespace=? AND saved_at IS NULL
      AND ended_at IS NOT NULL AND ended_at<=? AND NOT EXISTS (SELECT 1 FROM json_each(?) j
        WHERE json_extract(j.value,'$.chargerId')=charger_id AND json_extract(j.value,'$.reportId')=report_id)
      ORDER BY ended_at LIMIT 1`).get(this.key, now - this.retentionDays * DAY, JSON.stringify(removals));
    return row ? this.queueRemoval(row.charger_id, row.report_id) : false;
  }
  /** Delete owned rows of the oldest queued report within one batch budget:
   * events first (they reference contexts), then contexts, then the report. */
  removeBatch() {
    const removals = this.removals();
    if (!removals.length) return { pending: 0, removed: null };
    const [{ chargerId: id, reportId: report }] = removals, scope = [this.key, id, report];
    let bytes = 0, rows = 0;
    const take = (table, size) => {
      const ids = [];
      for (const row of this.store.db.prepare(`SELECT id,${size} AS bytes FROM ${table}
        WHERE namespace=? AND charger_id=? AND report_id=? ORDER BY id LIMIT ?`).iterate(...scope, REMOVAL_BATCH_ROWS - rows)) {
        if (ids.length + rows && bytes + row.bytes > REMOVAL_BATCH_BYTES) break;
        ids.push(row.id); bytes += row.bytes;
      }
      if (ids.length) this.store.db.prepare(`DELETE FROM ${table} WHERE id IN (SELECT value FROM json_each(?))`).run(JSON.stringify(ids));
      rows += ids.length;
      return ids.length;
    };
    const remaining = table => this.store.db.prepare(`SELECT 1 FROM ${table} WHERE namespace=? AND charger_id=? AND report_id=? LIMIT 1`).get(...scope);
    take('charging_report_events', 'length(category)+length(payload)+128');
    if (remaining('charging_report_events')) return { pending: removals.length, removed: null };
    take('charging_report_contexts', 'length(kind)+length(digest)+length(payload)+128');
    if (remaining('charging_report_contexts')) return { pending: removals.length, removed: null };
    this.store.db.prepare('DELETE FROM charging_reports WHERE namespace=? AND charger_id=? AND report_id=?').run(...scope);
    const rest = removals.slice(1);
    this.store.setState(chargingReportRemovalKey(this.key), rest.length ? { version: REMOVAL_VERSION, reports: rest } : null);
    this.store.afterCommit(() => { this.removalsPending = rest.length > 0; });
    return { pending: rest.length, removed: { chargerId: id, reportId: report } };
  }
  maintenanceDue(now = this.clock()) {
    return !this.store.readOnly && now >= this.removalRetryAt && (this.removalsPending || now - this.lastPrunedAt >= HOUR);
  }
  /** One independent bounded maintenance step. Callers run it as its own write,
   * never inside another transaction whose journal capture it would share. */
  maintain(now = this.clock()) {
    this.writable();
    if (!time(now)) throw new TypeError('Charging report maintenance requires a UTC timestamp');
    return this.store.transaction(() => {
      const checkExpiry = !this.removals().length && now - this.lastPrunedAt >= HOUR;
      const queued = checkExpiry && this.queueExpiredReport(now);
      const result = this.removeBatch();
      // A queued expiry continues the backlog one report at a time.
      this.store.afterCommit(() => {
        if (checkExpiry) this.lastPrunedAt = queued ? 0 : now;
        this.removalFailures = 0; this.removalRetryAt = 0;
      });
      return result;
    });
  }
  maintenanceFailed(now = this.clock()) {
    this.removalFailures = Math.min(this.removalFailures + 1, 7);
    this.removalRetryAt = now + Math.min(HOUR, MINUTE * 2 ** (this.removalFailures - 1));
  }
  rpcReportId(association, connection) {
    const record = this.state.chargers.charger2?.current;
    // The runtime retains its canonical request/session identity across native
    // recovery. An adapter-local session token cannot reconstruct that report.
    return record && typeof association === 'string' && record.association === hash(association)
      && connection?.connected === true && record.startedAt === connection.connectedAt ? record.id : null;
  }
  recordRpcDiagnostic(code, rpc) {
    this.writable();
    if (!['shelly-rpc-timeout', 'shelly-rpc-late-reply', 'shelly-command-checked'].includes(code)
      || !time(rpc?.at) || typeof rpc.reportId !== 'string' || !/^[a-f0-9]{64}$/.test(rpc.reportId)) return false;
    const row = this.store.db.prepare('SELECT checkpoint FROM charging_reports WHERE namespace=? AND charger_id=? AND report_id=?')
      .get(this.key, 'charger2', rpc.reportId);
    if (!row || this.hidden('charger2', rpc.reportId)) return false; // No report resurrection after deletion/expiry.
    const previous = this.state, slot = previous.chargers.charger2;
    const active = slot?.current?.id === rpc.reportId;
    const record = clone(active ? slot.current : validateRecord(JSON.parse(row.checkpoint), 'charger2'));
    event(record, rpc.at, 'evidence', code, { rpc: clone(rpc) });
    return this.store.transaction(() => {
      this.persist(record, this.clock());
      if (active) {
        const next = { ...previous, chargers: { ...previous.chargers, charger2: { ...slot, current: record } } };
        this.store.afterRollback?.(() => { if (this.state === next) this.state = previous; });
        this.state = next;
      }
      return true;
    });
  }
  persist(record, now, saveMetadata = false) {
    const existing = this.store.db.prepare('SELECT saved_at FROM charging_reports WHERE namespace=? AND charger_id=? AND report_id=?')
      .get(this.key, record.chargerId, record.id);
    if (existing && !saveMetadata) { record.savedAt = existing.saved_at; record.saved = existing.saved_at !== null; }
    const pending = record.events;
    record.events = [];
    delete record.findingContext;
    const checkpoint = checkpointText(record);
    // Active reports are projected from this checkpoint/RAM by every reader.
    // Their complete public summary need not be saved again beside each update.
    // Closed reports retain a frozen summary for bounded history listing.
    if (existing && !saveMetadata && record.endedAt === null) {
      this.store.db.prepare('UPDATE charging_reports SET checkpoint=? WHERE namespace=? AND charger_id=? AND report_id=?')
        .run(checkpoint, this.key, record.chargerId, record.id);
    } else this.store.db.prepare(`INSERT INTO charging_reports(namespace,charger_id,report_id,association,started_at,ended_at,saved_at,summary,checkpoint)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(namespace,charger_id,report_id) DO UPDATE SET
      ended_at=excluded.ended_at,saved_at=excluded.saved_at,summary=excluded.summary,checkpoint=excluded.checkpoint`)
      .run(this.key, record.chargerId, record.id, record.association, record.startedAt, record.endedAt,
        record.savedAt, JSON.stringify(publicReport(record, now)), checkpoint);
    const insert = this.store.db.prepare(`INSERT INTO charging_report_events(namespace,charger_id,report_id,at,category,payload,
      price_context_id,proposed_context_id,adopted_context_id) VALUES(?,?,?,?,?,?,?,?,?)`);
    for (const entry of pending) {
      const compact = compactReportEvent(this.store.db, this.key, record, entry);
      insert.run(this.key, record.chargerId, record.id, entry.at, category(entry.kind), compact.payload,
        compact.price, compact.proposed, compact.adopted);
    }
  }
  observe(chargers, now = this.clock(), coordination = null, { project = true } = {}) {
    this.writable();
    if (!time(now) || !Array.isArray(chargers)) throw new TypeError('Charging diagnostics require runtime views and a UTC timestamp');
    // Publish the bounded working copy only after its SQL transaction commits.
    // Failed writes cannot consume events or create duplicate episodes on retry.
    const state = clone(this.state), touched = new Map();
    const shared = sharedChargingAssessment(chargers, coordination, now);
    let changed = false;
    for (const view of chargers) {
      if (!['charger1', 'charger2'].includes(view.id) || typeof view.association !== 'string') continue;
      const association = hash(view.association);
      let slot = state.chargers[view.id];
      if (!slot || slot.association !== association) {
        if (slot?.current) {
          finish(slot.current, now, 'equipment-replaced');
          touched.set(`${slot.current.chargerId}:${slot.current.id}`, slot.current);
        }
        slot = state.chargers[view.id] = { association, closedThrough: null, current: null }; changed = true;
      }
      const connected = view.values?.connected;
      const nowConnected = connected?.available === true ? connected.value : null;
      const connectedAt = at(view.control?.session?.connectedAt ?? view.progress?.connectionAt);
      const id = chargingDiagnosticSessionId(view);
      const liveConnection = view.telemetry?.providerConnected !== false && view.control?.snapshot?.online !== false
        && fresh(view.control?.snapshot?.readAt ?? view.telemetry?.readAt, now);
      const freshDisconnect = nowConnected === false && connected.retained !== true && liveConnection
        && (connected.measuredAt == null || time(connected.measuredAt) && connected.measuredAt <= now);
      if (slot.current && (freshDisconnect || id && id !== slot.current.id && nowConnected === true && connectedAt > slot.current.startedAt)) {
        // Drain boot evidence into its original report before retiring scope.
        deviceIncidents(slot.current, view, now);
        finish(slot.current, now, freshDisconnect ? 'unplugged' : 'connection-replaced', freshDisconnect
          ? { source: source(connected.source), measuredAt: at(connected.measuredAt), receivedAt: at(connected.receivedAt) } : {});
        touched.set(`${slot.current.chargerId}:${slot.current.id}`, slot.current); slot.closedThrough = slot.current.startedAt; slot.current = null; changed = true;
      }
      if (!slot.current && nowConnected === true && id && connectedAt <= now && (slot.closedThrough === null || connectedAt > slot.closedThrough)) {
        // A completed physical connection cannot become active again through a
        // replayed view. A fresh connection has a new scoped report identifier.
        const exists = this.store.db.prepare('SELECT ended_at FROM charging_reports WHERE namespace=? AND charger_id=? AND report_id=?')
          .get(this.key, view.id, id);
        if (!exists) {
          slot.current = newRecord(view, now, id, connectedAt);
          event(slot.current, now, 'session', connectedAt < now ? 'observation-started' : 'connected'); changed = true;
        }
      }
      const record = slot.current;
      if (!record || now < record.observedAt || id && id !== record.id) continue;
      const before = JSON.stringify([record.findings, record.coverage, record.pendingChecks]);
      deviceIncidents(record, view, now);
      const sharedAssessment = advanceSharedAssessment(record.shared, shared);
      const processingOnly = execution => execution
        && (execution.commandReady || execution.commandBlockReason === 'input-processing');
      const idleProcessing = view.id === 'charger2' && view.control?.snapshot?.observationReady === true
        && processingOnly(record.shared?.current.execution) && processingOnly(sharedAssessment.current.execution);
      if (!record.shared || sharedAssessmentKey(record.shared.current) !== sharedAssessmentKey(sharedAssessment.current)) {
        const planning = !record.shared || sharedPlanningKey(record.shared.current) !== sharedPlanningKey(sharedAssessment.current);
        event(record, now, planning ? 'shared' : 'evidence', planning ? 'shared-charging-context' : 'shared-charging-evidence',
          { shared: clone(sharedAssessment.current) });
      }
      record.shared = sharedAssessment;
      // SQL already preserves the complete semantic history; the checkpoint
      // needs only its current comparison reference and cumulative coverage.
      record.shared.history = [];
      const current = observation(view, now), plan = planFor(view, now), previousPlan = record.planContext.at(-1);
      assess(record, current, now, idleProcessing);
      if (['consistent', 'inconsistent'].includes(record.shared.current.priority))
        finding(record, 'shared-priority-mismatch', record.shared.current.priority === 'inconsistent', now);
      const sharedModels = [record.shared.current.proposed.state, record.shared.current.adopted.state];
      if (sharedModels.includes('inconsistent') || sharedModels.every(state => ['feasible', 'shortfall'].includes(state)))
        finding(record, 'shared-allocation-inconsistent', sharedModels.includes('inconsistent'), now);
      if (['consistent', 'inconsistent'].includes(record.shared.current.execution.state))
        finding(record, 'shared-current-mismatch', record.shared.current.execution.state === 'inconsistent', now);
      const changes = planChanges(record.planContext, plan, now);
      if (changes.length || !previousPlan && plan.inputStatus === 'available') {
        plan.changes = changes; plan.reason = planReason(changes, !previousPlan);
        record.planContext = planContext(record.planContext, plan); record.counts.plans++;
        event(record, now, 'plan', plan.reason, { index: record.counts.plans, changes: clone(changes), plan });
        if (changes.some(change => change.field === 'vehicle' && change.before === null) && record.firstChargingAt !== null)
          verify(record, 'lateReplan', now);
      }
      changed ||= record.events.length > 0 || before !== JSON.stringify([record.findings, record.coverage, record.pendingChecks]);
      touched.set(`${record.chargerId}:${record.id}`, record);
    }
    // Expiry is separate maintenance: observation shares its caller's charging
    // transaction and journal bound, while a report removal is unbounded.
    if (changed || now - this.lastSavedAt >= MINUTE) {
      this.store.transaction(() => {
        for (const record of touched.values()) this.persist(record, now);
        this.store.setState(this.key, { version: VERSION, chargers: Object.fromEntries(Object.entries(state.chargers)
          .map(([id, slot]) => [id, { association: slot.association, closedThrough: slot.closedThrough, currentId: slot.current?.id ?? null }])) });
      });
      this.lastSavedAt = now;
    }
    this.state = state;
    return project ? this.status(now) : null;
  }
  listReports({ chargerId: id, savedOnly = false, before = null, after = null, limit = 20 } = {}) {
    chargerId(id); pageLimit(limit);
    if (typeof savedOnly !== 'boolean') throw new TypeError('savedOnly must be boolean');
    if (before !== null && after !== null) throw new TypeError('Select one report paging direction');
    const clauses = ['namespace=?', 'charger_id=?', 'report_id NOT IN (SELECT value FROM json_each(?))'],
      values = [this.key, id, hiddenReportIds(this.removals(), id)];
    if (savedOnly) clauses.push('saved_at IS NOT NULL');
    const base = clauses.join(' AND '), baseValues = [...values];
    if (before !== null || after !== null) {
      const token = before ?? after;
      if (typeof token !== 'string' || token.length > 256 || !/^[A-Za-z0-9_-]+$/.test(token)) throw new TypeError('Invalid report cursor');
      const bytes = Buffer.from(token, 'base64url');
      if (bytes.toString('base64url') !== token) throw new TypeError('Invalid report cursor');
      let cursor;
      try { cursor = JSON.parse(bytes.toString()); } catch { throw new TypeError('Invalid report cursor'); }
      if (!Array.isArray(cursor) || cursor.length !== 2 || !time(cursor[0])) throw new TypeError('Invalid report cursor');
      reportId(cursor[1]); clauses.push(`(started_at,report_id)${after !== null ? '>' : '<'}(?,?)`); values.push(...cursor);
    }
    const rows = this.store.db.prepare(`SELECT report_id,association,started_at,summary FROM charging_reports WHERE ${clauses.join(' AND ')}
      ORDER BY started_at ${after !== null ? 'ASC' : 'DESC'},report_id ${after !== null ? 'ASC' : 'DESC'} LIMIT ?`).all(...values, limit);
    if (after !== null) rows.reverse();
    const cursor = (row, operator) => row && this.store.db.prepare(`SELECT 1 FROM charging_reports WHERE ${base}
      AND (started_at,report_id)${operator}(?,?) LIMIT 1`).get(...baseValues, row.started_at, row.report_id)
      ? Buffer.from(JSON.stringify([row.started_at, row.report_id])).toString('base64url') : null;
    const active = this.state.chargers[id]?.current;
    return { reports: rows.map(row => active?.id === row.report_id
      ? this.present(active, this.clock()) : this.present(JSON.parse(row.summary), this.clock(), row.association)),
      nextBefore: cursor(rows.at(-1), '<'), nextAfter: cursor(rows[0], '>') };
  }
  getReport({ chargerId: id, reportId: report } = {}) {
    chargerId(id); reportId(report);
    const active = this.state.chargers[id]?.current;
    if (active?.id === report) return this.present(active, this.clock());
    const row = this.store.db.prepare('SELECT association,summary FROM charging_reports WHERE namespace=? AND charger_id=? AND report_id=?').get(this.key, id, report);
    return row && !this.hidden(id, report) ? this.present(JSON.parse(row.summary), this.clock(), row.association) : null;
  }
  reportEvents({ chargerId: id, reportId: report, filter = 'all', before = null, limit = 50 } = {}) {
    chargerId(id); reportId(report); pageLimit(limit);
    if (!FILTERS.has(filter)) throw new TypeError('Unknown report event filter');
    if (!this.getReport({ chargerId: id, reportId: report })) return null;
    const clauses = ['namespace=?', 'charger_id=?', 'report_id=?'], values = [this.key, id, report];
    if (filter !== 'all') { clauses.push('category=?'); values.push(filter); }
    if (before !== null) {
      if (typeof before !== 'string' || !/^[1-9][0-9]*$/.test(before) || !Number.isSafeInteger(Number(before))) throw new TypeError('Invalid event cursor');
      clauses.push('id<?'); values.push(Number(before));
    }
    const rows = this.store.db.prepare(`SELECT id,payload,price_context_id,proposed_context_id,adopted_context_id
      FROM charging_report_events WHERE ${clauses.join(' AND ')} ORDER BY id DESC LIMIT ?`)
      .all(...values, limit + 1);
    const more = rows.length > limit; if (more) rows.pop();
    return { events: expandReportEvents(this.store.db, this.key, id, report, rows), nextBefore: more ? String(rows.at(-1).id) : null };
  }
  saveReport({ chargerId: id, reportId: report, saved } = {}) {
    this.writable(); chargerId(id); reportId(report);
    if (typeof saved !== 'boolean') throw new TypeError('saved must be boolean');
    const row = this.store.db.prepare('SELECT checkpoint FROM charging_reports WHERE namespace=? AND charger_id=? AND report_id=?').get(this.key, id, report);
    if (!row || this.hidden(id, report)) return null;
    const record = clone(this.state.chargers[id]?.current?.id === report ? this.state.chargers[id].current : JSON.parse(row.checkpoint));
    const now = this.clock(); record.saved = saved; record.savedAt = saved ? record.savedAt ?? now : null;
    this.store.transaction(() => {
      this.persist(record, now, true);
      // Removing saved protection from an already expired report hides it now;
      // bounded maintenance removes its owned rows.
      if (!saved && record.endedAt !== null && record.endedAt <= now - this.retentionDays * DAY) this.queueRemoval(id, report);
    });
    if (this.state.chargers[id]?.current?.id === report) this.state.chargers[id].current = record;
    return this.getReport({ chargerId: id, reportId: report });
  }
  deleteReport({ chargerId: id, reportId: report } = {}) {
    this.writable(); chargerId(id); reportId(report);
    const row = this.store.db.prepare('SELECT ended_at FROM charging_reports WHERE namespace=? AND charger_id=? AND report_id=?').get(this.key, id, report);
    if (!row || this.hidden(id, report)) return false;
    if (row.ended_at === null) { const error = new Error('An active session report cannot be deleted'); error.code = 'active-report'; throw error; }
    return this.store.transaction(() => this.queueRemoval(id, report));
  }
  present(record, now, association = record.association) {
    const result = publicReport(record, now), currentAssociation = this.state.chargers[record.chargerId]?.association;
    // This is present-day equipment context, not a rewritten historical field.
    // Without a recorded current scope there is no basis to label either way.
    if (typeof currentAssociation === 'string' && typeof association === 'string')
      result.previousEquipment = association !== currentAssociation;
    return result;
  }
  status(now = this.clock()) {
    const removals = this.removals();
    return { version: VERSION, retention: { days: this.retentionDays },
      chargers: ['charger1', 'charger2'].flatMap(id => {
        const slot = this.state.chargers[id];
        const rows = this.store.db.prepare(`SELECT association,summary FROM charging_reports WHERE namespace=? AND charger_id=? AND ended_at IS NOT NULL
          AND report_id NOT IN (SELECT value FROM json_each(?)) ORDER BY started_at DESC,report_id DESC LIMIT 5`)
          .all(this.key, id, hiddenReportIds(removals, id));
        if (!slot && !rows.length) return [];
        return [{ id, current: slot?.current ? this.present(slot.current, now) : null,
          recent: rows.slice(0, 4).map(row => this.present(JSON.parse(row.summary), now, row.association)), hasMore: rows.length > 4 }];
      }) };
  }
}
