import { resolveChargingDeadline } from './settings.js';
import { TIME_ZONE } from '../domain/prices.js';
import { EASEE_MIN_PAUSE_MS as MIN_PRICE_PAUSE_MS, delayedScheduleFor, easeeScheduleTakeoverSupported, easeeSessionPauseSupported, easeeTakeoverFingerprint, effectiveScheduleFingerprint, manualScheduleWindow, nextLocalOccurrence, scheduleFingerprint } from './easee.js';
import { createHash, randomUUID } from 'node:crypto';
import { chargingModeledShortfall, chargingPlanInputsUnavailable, chargingServiceRelease, continuingChargingServiceRelease } from './plan-inputs.js';
import { admittedChargingDeadlineRevision } from './flexibility.js';
import { validateAdmittedSourceTime } from '../domain/time-evidence.js';
import { createControlAttempt } from '../storage/control-attempt.js';

const copy = value => structuredClone(value);
const isTime = value => Number.isSafeInteger(value) && value >= 0;
const boundaryId = value => typeof value === 'string' && value.length > 0 && value.length <= 128;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fields = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
const fingerprint = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const optionalTime = value => value == null || isTime(value);
const optionalId = value => value == null || boundaryId(value);
function validVehicleDisconnect(value) {
  if (value == null) return true;
  if (!fields(value, ['source', 'readingId', 'endedConnectedAt', 'measuredAt', 'receivedAt', 'admittedAt',
    'cleanupPending', 'awaitingConnection', 'reconnected'])
    || !['easee-stream', 'bmw-cardata'].includes(value.source) || !boundaryId(value.readingId)
    || !isTime(value.endedConnectedAt)
    || typeof value.cleanupPending !== 'boolean' || typeof value.awaitingConnection !== 'boolean'
    || !validateAdmittedSourceTime({ sourceTime: value.measuredAt, receivedAt: value.receivedAt, admittedAt: value.admittedAt })) return false;
  const reconnect = value.reconnected;
  return reconnect === undefined || fields(reconnect, ['readingId', 'measuredAt', 'receivedAt', 'admittedAt', 'retained'])
    && boundaryId(reconnect.readingId) && reconnect.readingId !== value.readingId && reconnect.retained === false
    && reconnect.measuredAt > value.measuredAt && (value.source === 'easee-stream' || reconnect.receivedAt > value.receivedAt)
    && validateAdmittedSourceTime({ sourceTime: reconnect.measuredAt, receivedAt: reconnect.receivedAt, admittedAt: reconnect.admittedAt });
}
function validPeriods(periods) {
  return Array.isArray(periods) && periods.length > 0 && periods.every((period, index) =>
    fields(period, ['startAt', 'endAt']) && isTime(period.startAt)
    && (index === periods.length - 1 && period.endAt === null || isTime(period.endAt) && period.endAt > period.startAt)
    && (index === 0 || isTime(periods[index - 1].endAt) && period.startAt >= periods[index - 1].endAt));
}
const validExecution = value => value == null || fields(value, ['planId', 'periods', 'finalStartAt', 'deadlineAt', 'pauseConfirmedThrough'])
  && optionalId(value.planId) && validPeriods(value.periods) && value.finalStartAt === value.periods.at(-1).startAt
  && optionalTime(value.deadlineAt) && optionalTime(value.pauseConfirmedThrough);
const validOwned = value => value == null || fields(value, ['planId', 'startAt', 'fingerprint', 'activeFingerprint', 'schedule',
  'confirmedAt', 'requestedAt', 'scheduleRequestedAt', 'purpose', 'identificationId', 'identificationConnectedAt', 'periods', 'finalStartAt'])
  && optionalId(value.planId) && isTime(value.startAt) && fingerprint(value.fingerprint) && fingerprint(value.activeFingerprint)
  && object(value.schedule) && isTime(value.confirmedAt) && optionalTime(value.requestedAt) && optionalTime(value.scheduleRequestedAt)
  && (value.periods === undefined ? value.finalStartAt === undefined
    : validPeriods(value.periods) && value.finalStartAt === value.periods.at(-1).startAt);
const validPending = value => value == null || fields(value, ['action', 'kind', 'planId', 'startAt', 'expectedFingerprint',
  'expectedActiveFingerprint', 'previousFingerprint', 'previousActiveFingerprint', 'startedAt', 'installRequestedAt', 'pauseRequestedAt',
  'purpose', 'identificationId', 'identificationConnectedAt', 'execution', 'periods', 'finalStartAt'])
  && isTime(value.startedAt) && fingerprint(value.previousFingerprint) && fingerprint(value.previousActiveFingerprint)
  && optionalTime(value.installRequestedAt) && optionalTime(value.pauseRequestedAt) && validExecution(value.execution)
  && (value.action === 'clear' ? ['delayed', 'daily', 'weekly'].includes(value.kind)
    : value.action === 'install' && optionalId(value.planId) && isTime(value.startAt)
      && fingerprint(value.expectedFingerprint) && fingerprint(value.expectedActiveFingerprint))
  && (value.periods === undefined ? value.finalStartAt === undefined
    : validPeriods(value.periods) && value.finalStartAt === value.periods.at(-1).startAt);
const validManual = value => value == null || fields(value, ['kind', 'detectedAt', 'reason', 'fingerprint', 'activeFingerprint',
  'windowEndAt', 'cycleEndsAt', 'resumeAt', 'resumeReason', 'repeating', 'startsAt'])
  && ['stop', 'schedule', 'window', 'enable', 'charge-now'].includes(value.kind)
  && isTime(value.detectedAt) && isTime(value.cycleEndsAt) && typeof value.reason === 'string'
  && fingerprint(value.fingerprint) && fingerprint(value.activeFingerprint)
  && (value.windowEndAt === null || isTime(value.windowEndAt))
  && (value.resumeAt === null || isTime(value.resumeAt))
  && (value.resumeReason === null || value.resumeReason === 'window-end')
  && (value.kind === 'window' ? value.repeating === true && isTime(value.startsAt)
    && isTime(value.windowEndAt) && value.resumeAt === value.windowEndAt && value.resumeReason === 'window-end'
    : value.resumeAt === null && value.resumeReason === null);
const validSessionPauseCommand = value => value == null || fields(value,
  ['connectedAt', 'requestedAt', 'stage', 'dispatchedAt', 'baselineReasonAt', 'baselineDynamicAt', 'reasonAt', 'dynamicCurrentAt', 'enabledAt', 'supersededAt'])
  && (value.supersededAt == null || value.stage === 'confirmed' && isTime(value.supersededAt) && value.supersededAt > value.requestedAt)
  && isTime(value.connectedAt) && isTime(value.requestedAt) && value.requestedAt >= value.connectedAt
  && ['dispatched', 'accepted', 'confirmed'].includes(value.stage) && isTime(value.dispatchedAt)
  && value.dispatchedAt >= value.requestedAt && isTime(value.baselineReasonAt) && isTime(value.baselineDynamicAt)
  && (value.stage === 'confirmed' ? [value.reasonAt, value.dynamicCurrentAt, value.enabledAt].every(isTime)
    : [value.reasonAt, value.dynamicCurrentAt, value.enabledAt].every(optionalTime));
const nativeStopAt = snapshot => Math.max(snapshot.enabled === false ? snapshot.observations?.[31]?.at ?? 0 : 0,
  snapshot.reason === 53 ? snapshot.reasonAt ?? 0 : 0,
  snapshot.dynamicChargerPaused ? snapshot.observations?.[48]?.at ?? 0 : 0);
// Inactive cached recurrences are not instructions to this charging session.
const activeFingerprint = effectiveScheduleFingerprint;
const STOP_REASON = 'The charger reports paused or disabled. A stop instruction is preventing automatic scheduling.';
const RELEASE_REASON = 'Charging is released and may continue beyond the minimum and deadline.';
const MAX_IDENTIFICATION_PAUSE_MS = 5 * 60_000;
const identificationFields = ['purpose', 'identificationId', 'identificationConnectedAt'];
const validSession = value => value == null || typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => ['connected', 'connectedAt', 'lastDisconnectedAt', 'observedAt', 'instruction',
    'enabled', 'stopped', 'mode', 'modeAt', 'waitingForScheduleAt', 'delayedReleaseAt'].includes(key))
  && [true, false, null].includes(value.connected) && [true, false, null].includes(value.enabled)
  && typeof value.stopped === 'boolean' && isTime(value.observedAt)
  && (value.mode === null || Number.isFinite(value.mode))
  && [value.connectedAt, value.lastDisconnectedAt, value.modeAt, value.waitingForScheduleAt, value.delayedReleaseAt]
    .every(at => at === null || isTime(at))
  && (value.connected === true ? isTime(value.connectedAt) : value.connected !== false || value.connectedAt === null)
  && typeof value.instruction === 'string' && /^[a-f0-9]{64}$/.test(value.instruction);
// Automatic permission freezes native instructions, not operating-mode or
// readiness telemetry. Actual writes retain the stricter complete preflight.
const automaticInstructionFingerprint = snapshot => createHash('sha256').update(JSON.stringify([
  activeFingerprint(snapshot.schedule), snapshot.enabled,
  snapshot.enabled === false ? snapshot.observations?.[31]?.at ?? null : null,
  snapshot.limits?.dynamicChargerA === 0 ? ['zero-current', Math.max(snapshot.observations?.[48]?.at ?? 0,
    snapshot.reason === 53 ? snapshot.reasonAt ?? 0 : 0)] : snapshot.reason === 53 ? ['stop', snapshot.reasonAt] : null,
])).digest('hex');
const validAutomaticTakeover = value => value == null || typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => ['connectedAt', 'fingerprint'].includes(key)) && isTime(value.connectedAt)
  && typeof value.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(value.fingerprint);
const validTakeoverPending = value => value == null || typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => ['connectedAt', 'requestedAt', 'stage', 'beforeSchedule', 'afterSchedule', 'enabledAt', 'reasonAt', 'dynamicCurrentAt'].includes(key))
  && [value.connectedAt, value.enabledAt, value.reasonAt].every(at => at === null || isTime(at)) && isTime(value.requestedAt)
  && (value.dynamicCurrentAt == null || isTime(value.dynamicCurrentAt))
  && ['schedule', 'schedule-disable', 'enable', 'resume'].includes(value.stage)
  && [value.beforeSchedule, value.afterSchedule].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
function validIdentificationOwnership(value) {
  if (value == null) return true;
  if (!object(value)) return false;
  if (!identificationFields.some(key => Object.hasOwn(value, key))) return true;
  const requestedAt = value.scheduleRequestedAt ?? value.installRequestedAt ?? value.startedAt;
  return value.purpose === 'identification' && boundaryId(value.identificationId)
    && isTime(value.identificationConnectedAt) && isTime(requestedAt)
    && value.identificationConnectedAt <= requestedAt && isTime(value.startAt)
    && value.startAt > requestedAt && value.startAt - requestedAt <= MAX_IDENTIFICATION_PAUSE_MS;
}
const DIAGNOSTICS = {
  'read-failed': 'Easee could not be read. Automatic control will retry when the connection recovers.',
  'command-failed': 'Easee did not confirm the charging instruction. Its current state will be checked again.',
  'readback-failed': 'Easee charging confirmation could not be read. Its current state will be checked again.',
  'readback-mismatch': 'Easee has not confirmed the requested charging instruction. Its current state will be checked again.',
  'access-denied': 'Easee rejected access. Check the Easee connection credentials.',
  'control-revoked': 'Charger control authority changed before the command completed.',
  'state-changed': 'Easee changed during the check. The current instruction will be read again before making changes.',
  'unsupported-schedule': 'This Easee schedule type cannot be released through the available API. Disable it in Easee to resume automatic charging.',
  'resume-current-limit': 'The charger has a separate current limit that cannot safely be preserved while clearing its pause. Release that restriction at the charger before using automatic.',
  'takeover-stale': 'The charger instruction changed. Review its current status before using automatic again.',
  'takeover-unconfirmed': 'Automatic control is unconfirmed. Review the charger status before retrying with the “Use automatic” button in Charging controls.',
  'invalid-plan': 'The proposed start or charging limit is invalid. A new plan will be requested.',
  'missing-current-limit': 'Easee has not supplied a usable charger current limit. Another reading will be requested before scheduling.',
  'start-passed': 'The proposed pause became too short while Easee was being checked. The current instruction will be read again before further changes.',
  'ambiguous-start': 'The proposed start falls in a repeated daylight-saving hour, which Easee cannot identify uniquely. A new unambiguous plan is needed.',
  'start-out-of-range': 'Easee accepts only the next occurrence of a local start time. This proposed date is farther ahead; planning will retry closer to the start.',
};

export function validateChargingOwnershipState(initialState) {
  if (initialState != null && (!fields(initialState, ['version', 'phase', 'owned', 'pending', 'manual', 'released', 'disconnected',
    'execution', 'handoverConfirmed', 'reason', 'session', 'errorCode', 'automaticTakeover', 'takeoverPending', 'vehicleDisconnect',
    'lastManualResume', 'lastMissedTransition', 'lastReadAt', 'provisional', 'sessionPauseCommand']) || initialState.version !== 5
    || ['owned', 'pending', 'manual', 'execution', 'vehicleDisconnect', 'lastManualResume', 'lastMissedTransition']
      .some(key => initialState[key] != null && !object(initialState[key]))
    || ['released', 'disconnected', 'provisional'].some(key => initialState[key] !== undefined && typeof initialState[key] !== 'boolean')
    || initialState.handoverConfirmed != null && typeof initialState.handoverConfirmed !== 'boolean'
    || !optionalTime(initialState.lastReadAt) || !validOwned(initialState.owned) || !validPending(initialState.pending)
    || !validManual(initialState.manual) || !validExecution(initialState.execution) || !validIdentificationOwnership(initialState.owned)
    || !validIdentificationOwnership(initialState.pending) || !validTakeoverPending(initialState.takeoverPending)
    || !validAutomaticTakeover(initialState.automaticTakeover) || !validSession(initialState.session)
    || !validSessionPauseCommand(initialState.sessionPauseCommand) || !validVehicleDisconnect(initialState.vehicleDisconnect))) throw new Error('Unsupported charging ownership; start a fresh development database');
}

/** Durable native instruction ownership and observed manual priority. */
export function createChargingController({ adapter, initialState = null, saveState = () => {}, clock = Date.now,
  canControl = () => false, getPlan, getMaximumAmps, getIdentification } = {}) {
  validateChargingOwnershipState(initialState);
  const previous = initialState ? copy(initialState) : {};
  let state = { phase: 'off', owned: null, pending: null, manual: null, released: false,
    disconnected: false, execution: null, handoverConfirmed: true, reason: 'Automatic charging is off.',
    ...previous, version: 5, session: previous.session ?? null, errorCode: null };
  let desired = { enabled: false, plan: null, readyBy: '06:00', timezone: TIME_ZONE }, snapshot = null, closed = false, generation = 0, queue = Promise.resolve();
  let planningRevision = null, identification = null;
  let takeoverState = null, takeoverAttempt = null;
  const backendChangeOwner = randomUUID();
  const permitted = () => !closed && canControl() === true;
  const chargeNowActive = () => desired.chargeNow?.connectedAt === state.session?.connectedAt
    && Number.isSafeInteger(desired.chargeNow?.connectedAt) && snapshot?.pluggedIn === true
    && !state.vehicleDisconnect?.awaitingConnection;
  const controlRequested = () => desired.enabled === true || chargeNowActive() || sessionPauseActive() || identification !== null;
  const takeoverToken = () => snapshot ? createHash('sha256').update(JSON.stringify([
    easeeTakeoverFingerprint(snapshot), state.session?.connectedAt ?? null, state.session?.lastDisconnectedAt ?? null])).digest('hex') : null;
  const takeoverStatus = () => {
    const supported = easeeScheduleTakeoverSupported(snapshot?.schedule);
    const available = !closed && snapshot?.online === true && snapshot.controlKnown
      && !snapshot.faulted && !snapshot.authorizationBlocked && snapshot.readAt <= clock()
      && clock() - snapshot.readAt <= 60_000 && typeof adapter.takeover === 'function' && supported;
    return { available, token: available ? takeoverToken() : null, reason: takeoverState === 'blocked' ? state.reason : available ? null
      : snapshot?.schedule && !supported ? 'This charger schedule cannot be replaced through the supported controls.'
        : 'Fresh charger state and control access are required to use automatic.',
      ...(takeoverState ? { state: takeoverState, attemptToken: takeoverAttempt } : {}) };
  };
  const pauseScope = () => desired.sessionPause && desired.sessionPause.connectedAt === state.session?.connectedAt
    && state.session?.connected === true && !state.vehicleDisconnect?.awaitingConnection;
  const pauseSupersededAt = () => {
    const owned = state.sessionPauseCommand;
    if (pauseScope() && owned?.requestedAt === desired.sessionPause.requestedAt && isTime(owned.supersededAt)) return owned.supersededAt;
    if (!pauseScope() || snapshot?.online !== true || !snapshot.controlKnown || snapshot.enabled !== true || snapshot.stopped
      || !(snapshot.limits?.dynamicChargerA > 0)) return null;
    if (!owned) {
      const at = Math.max(snapshot.observations?.[31]?.at ?? 0, snapshot.observations?.[48]?.at ?? 0);
      return state.manual?.kind === 'enable' && state.manual.detectedAt > desired.sessionPause.requestedAt
        && at > desired.sessionPause.requestedAt && at <= clock() ? at : null;
    }
    if (owned.connectedAt !== state.session?.connectedAt || owned.stage !== 'confirmed') return null;
    const at = snapshot.observations?.[48]?.at;
    return isTime(at) && at > Math.max(owned.dynamicCurrentAt ?? 0, desired.sessionPause.requestedAt) && at <= clock() ? at : null;
  };
  const sessionPauseActive = () => Boolean(pauseScope() && pauseSupersededAt() === null);
  const ownsSessionPause = () => state.sessionPauseCommand?.stage === 'confirmed'
    && state.sessionPauseCommand.connectedAt === state.session?.connectedAt && snapshot?.dynamicChargerPaused === true
    && snapshot.reasonAt === state.sessionPauseCommand.reasonAt
    && snapshot.observations?.[48]?.at === state.sessionPauseCommand.dynamicCurrentAt
    && snapshot.observations?.[31]?.at === state.sessionPauseCommand.enabledAt;
  const sessionPauseStatus = () => {
    const active = sessionPauseActive(), available = !closed && snapshot?.online === true && snapshot.controlKnown
      && snapshot.pluggedIn === true && !snapshot.faulted && !snapshot.authorizationBlocked
      && isTime(snapshot.readAt) && snapshot.readAt <= clock() && clock() - snapshot.readAt <= 60_000
      && typeof adapter.pauseSession === 'function' && easeeSessionPauseSupported(snapshot);
    return { available, active, ...(pauseScope() ? { requestedAt: desired.sessionPause.requestedAt } : {}),
      ...(pauseSupersededAt() !== null ? { supersededAt: pauseSupersededAt() } : {}),
      confirmed: Boolean(active && snapshot?.online === true && snapshot.controlKnown && snapshot.stopped
        && snapshot.mode !== 3 && isTime(snapshot.modeAt) && snapshot.modeAt <= clock() && snapshot.powerKw === 0
        && snapshot.powerAt >= desired.sessionPause.requestedAt && clock() - snapshot.powerAt <= 60_000
        && (!state.sessionPauseCommand || state.sessionPauseCommand.stage === 'confirmed')),
      reason: available ? null : 'A fresh charger connection without a separate current restriction is required to pause.' };
  };
  const status = () => ({ ...copy(state), enabled: desired.enabled === true, planningRevision, takeover: takeoverStatus(),
    sessionPause: sessionPauseStatus(),
    takeoverRequired: Boolean(['stop', 'schedule', 'window'].includes(state.manual?.kind)
      || snapshot?.schedule && snapshot.schedule.enabled !== 'none' && !ownsCurrent()
      || snapshot?.stopped && !ownsSessionPause()),
    externalStopAt: state.manual?.kind === 'stop' && (!state.sessionPauseCommand
      || state.sessionPauseCommand.stage === 'confirmed' && !ownsSessionPause()) ? state.manual.detectedAt : null,
    identification: identification ? copy(identification) : null, snapshot: snapshot ? copy(snapshot) : null });
  const currentFingerprint = () => activeFingerprint(snapshot.schedule);
  const ownsCurrent = () => state.owned && state.owned.activeFingerprint === currentFingerprint();
  const admittedDisconnect = (event, now) => ['bmw-cardata', 'easee-stream'].includes(event?.source)
    && boundaryId(event.readingId) && isTime(event.measuredAt) && isTime(event.receivedAt)
    && isTime(event.endedConnectedAt) && validateAdmittedSourceTime({ sourceTime: event.measuredAt,
      receivedAt: event.receivedAt, admittedAt: event.admittedAt, now });
  function ownedBackendChangeProof(schedule, ownerGeneration = generation) {
    const now = clock();
    const disconnect = desired.vehicleDisconnect;
    // A retained event for an earlier session is still evidence, but
    // observeVehicleDisconnect cannot attach it to this current connection.
    const earlierDisconnect = admittedDisconnect(disconnect, now)
      && disconnect.endedConnectedAt < state.session?.connectedAt
      && disconnect.measuredAt < state.session?.connectedAt;
    if (!permitted() || !snapshot || snapshot.online !== true || !snapshot.controlKnown
      || !isTime(snapshot.readAt) || snapshot.readAt > now || now - snapshot.readAt > 60_000
      || snapshot.pluggedIn !== true || snapshot.enabled !== true || stopped(snapshot)
      || snapshot.faulted || snapshot.authorizationBlocked || snapshot.mode !== 2 || snapshot.reason !== 54
      || !(snapshot.limits?.dynamicChargerA > 0) || !(snapshot.limits?.chargerA > 0)
      || state.session?.connected !== true || !isTime(state.session.connectedAt) || state.session.connectedAt > now
      || !isTime(state.owned?.confirmedAt) || state.owned.confirmedAt > now
      || state.owned.confirmedAt < state.session.connectedAt || !ownsCurrent() || state.owned.purpose
      || state.pending || state.manual || state.takeoverPending || state.automaticTakeover
      || state.vehicleDisconnect?.awaitingConnection || state.vehicleDisconnect?.cleanupPending
      || identification || desired.chargeNow || desired.takeover || desired.replan
      || disconnect && !earlierDisconnect && disconnect.readingId !== state.vehicleDisconnect?.readingId)
      return null;
    try {
      if (schedule?.enabled !== 'delayed' || snapshot.schedule.enabled !== 'delayed'
        || state.owned.fingerprint !== snapshot.fingerprint || scheduleFingerprint(schedule) !== snapshot.fingerprint
        || state.owned.activeFingerprint !== activeFingerprint(schedule)) return null;
      return createHash('sha256').update(JSON.stringify([backendChangeOwner, ownerGeneration, state.owned,
        state.session, state.vehicleDisconnect ?? null, snapshot.controlFingerprint,
        easeeTakeoverFingerprint(snapshot), [22, 23, 24, 47, 48, 100, 104, 111, 112, 113]
          .map(id => snapshot.observations?.[id] ?? null)])).digest('hex');
    } catch { return null; }
  }
  async function persist() {
    const saved = copy(state);
    validateChargingOwnershipState(saved);
    await saveState(saved);
  }
  async function phase(value, reason, errorCode = null) { state.phase = value; state.reason = reason; state.errorCode = errorCode; await persist(); }
  const cycleEnd = now => resolveChargingDeadline(now, desired.readyBy, desired.timezone);
  function manual(kind, now, reason, extra = {}) {
    state.execution = null;
    const cycleEndsAt = cycleEnd(now), windowEndAt = extra.windowEndAt ?? extra.resumeAt ?? null;
    const resumeAt = kind === 'window' && isTime(windowEndAt) ? windowEndAt : null;
    state.manual = { kind, detectedAt: now, reason, fingerprint: snapshot.fingerprint,
      activeFingerprint: currentFingerprint(), ...extra, windowEndAt, cycleEndsAt, resumeAt,
      resumeReason: resumeAt !== null ? 'window-end' : null };
  }
  function yieldSchedule(now) {
    const window = manualScheduleWindow(snapshot.schedule, now);
    manual(window ? 'window' : 'schedule', now, 'An observed change to the Easee schedule has temporary priority.', window ?? {});
  }
  function confirmedOwned(now, pending) {
    return { planId: pending.planId, startAt: pending.startAt, fingerprint: snapshot.fingerprint,
      activeFingerprint: currentFingerprint(), schedule: copy(snapshot.schedule), confirmedAt: now,
      ...(isTime(pending.pauseRequestedAt) && pending.pauseRequestedAt <= now ? { requestedAt: pending.pauseRequestedAt } : {}),
      scheduleRequestedAt: pending.installRequestedAt,
      ...(pending.purpose === 'identification' ? { purpose: pending.purpose, identificationId: pending.identificationId,
        identificationConnectedAt: pending.identificationConnectedAt } : {}),
      ...(pending.periods ? { periods: copy(pending.periods), finalStartAt: pending.finalStartAt } : {}) };
  }
  function normalExpiry(now) {
    return state.owned && now >= state.owned.startAt && snapshot.schedule.enabled === 'none';
  }
  const stopped = value => typeof value.stopped === 'boolean' ? value.stopped
    : value.enabled === false || value.reason === 53;
  async function observeVehicleDisconnect(now) {
    const event = desired.vehicleDisconnect;
    if (!admittedDisconnect(event, now)) return;
    const prior = copy(state);
    const known = state.vehicleDisconnect;
    if (known?.source !== event.source || known?.readingId !== event.readingId) {
      // Several live stream edges may arrive before a fresh controller read.
      // A later disconnect supersedes the pending reconnect for that same old
      // connection, even though its durable session is already closed.
      const pendingStreamBoundary = event.source === 'easee-stream' && known?.awaitingConnection
        && known.endedConnectedAt === event.endedConnectedAt && state.session?.connectedAt === null
        && event.measuredAt > known.measuredAt;
      if (state.session?.connectedAt !== event.endedConnectedAt && !pendingStreamBoundary
        || event.measuredAt <= (state.session?.lastDisconnectedAt ?? -1)) return;
      state.vehicleDisconnect = { source: event.source, readingId: event.readingId,
        measuredAt: event.measuredAt, receivedAt: event.receivedAt, endedConnectedAt: event.endedConnectedAt,
        cleanupPending: true, awaitingConnection: true, ...(event.admittedAt === undefined ? {} : { admittedAt: event.admittedAt }) };
      state.session = { ...state.session, connected: false, connectedAt: null,
        lastDisconnectedAt: event.measuredAt, waitingForScheduleAt: null, delayedReleaseAt: null };
      state.disconnected = true; state.released = false; state.provisional = false; state.execution = null;
      delete state.lastMissedTransition;
      state.manual = null; state.automaticTakeover = null;
    } else if (known.endedConnectedAt !== event.endedConnectedAt || known.measuredAt !== event.measuredAt
      || known.receivedAt !== event.receivedAt) return;
    const reconnected = event.reconnected, boundary = state.vehicleDisconnect;
    if (boundary.awaitingConnection && reconnected?.retained === false
      && boundaryId(reconnected.readingId) && reconnected.readingId !== boundary.readingId
      && isTime(reconnected.measuredAt) && isTime(reconnected.receivedAt)
      && reconnected.measuredAt > boundary.measuredAt
      // Stream source events may arrive together or out of order. Their source
      // clocks establish the edge order; BMW delivery keeps its stricter rule.
      && (boundary.source === 'easee-stream' || reconnected.receivedAt > boundary.receivedAt)
      && validateAdmittedSourceTime({ sourceTime: reconnected.measuredAt, receivedAt: reconnected.receivedAt, admittedAt: reconnected.admittedAt, now })
      && (!boundary.reconnected || reconnected.measuredAt > boundary.reconnected.measuredAt))
      boundary.reconnected = { readingId: reconnected.readingId, measuredAt: reconnected.measuredAt,
        receivedAt: reconnected.receivedAt, retained: false, ...(reconnected.admittedAt === undefined ? {} : { admittedAt: reconnected.admittedAt }) };
    if (JSON.stringify(prior.vehicleDisconnect) === JSON.stringify(state.vehicleDisconnect)) return;
    try { await persist(); } catch (error) {
      // A failed commit observer cannot undo the already durable boundary.
      if (error?.committed !== true) state = prior;
      throw error;
    }
  }
  const staleDisconnect = () => snapshot.pluggedIn === false && state.session?.connected === true
      && isTime(snapshot.disconnectedAt) && snapshot.disconnectedAt < Math.max(
        state.session.connectedAt ?? 0, state.session.modeAt ?? 0, state.manual?.detectedAt ?? 0);
  function observedConnection(now) {
    const boundary = state.vehicleDisconnect;
    if (staleDisconnect()) return null;
    if (!boundary?.awaitingConnection || snapshot.pluggedIn !== true) return snapshot.pluggedIn;
    // A change-reported connected value can survive a quick unplug/replug.
    // Keep that raw Easee reading intact, but do not reuse it as a new session.
    if (snapshot.online !== true || !snapshot.controlKnown || !isTime(snapshot.readAt)
      || snapshot.readAt < boundary.receivedAt || snapshot.readAt > now) return null;
    const pilot = snapshot.observations?.[100];
    const positiveTimes = [[2, 3, 4, 6, 7, 8].includes(snapshot.mode) ? snapshot.modeAt : null,
      ['B', 'C', 'D'].includes(pilot?.value) ? pilot.at : null];
    const disconnectedAt = Math.max(boundary.measuredAt, state.session?.lastDisconnectedAt ?? 0);
    const freshEasee = positiveTimes.some(at => isTime(at) && at > disconnectedAt && at <= now);
    const freshVehicle = boundary.reconnected && boundary.reconnected.measuredAt > disconnectedAt
      && snapshot.readAt >= boundary.reconnected.receivedAt;
    return freshEasee || freshVehicle ? true : null;
  }
  function remember(now, connection = observedConnection(now)) {
    const prior = state.session;
    const previousDisconnect = prior?.lastDisconnectedAt ?? (prior?.connected === false ? prior.observedAt ?? null : null);
    const disconnectedAt = isTime(snapshot.disconnectedAt) && snapshot.disconnectedAt <= now ? snapshot.disconnectedAt : now;
    state.session = { connected: typeof connection === 'boolean' ? connection : prior?.connected ?? null,
      connectedAt: connection === true ? prior?.connected === true ? prior.connectedAt : now
        : connection === false ? null : prior?.connectedAt ?? null,
      // Identification may arrive before the first connected poll, but never
      // borrow events from before the last source-reported disconnect. Missing
      // source clocks fall back conservatively to receipt time; older cached
      // events cannot rewind the boundary, including across restart.
      lastDisconnectedAt: connection === false ? Math.max(previousDisconnect ?? 0, disconnectedAt) : previousDisconnect,
      observedAt: now, instruction: currentFingerprint(), enabled: snapshot.enabled,
      stopped: stopped(snapshot), mode: snapshot.mode,
      modeAt: snapshot.modeAt ?? null,
      waitingForScheduleAt: snapshot.schedule.enabled !== 'none' && connection === true
        && snapshot.reason === 54 && snapshot.mode !== 3 ? now
        : prior?.instruction === currentFingerprint() ? prior.waitingForScheduleAt ?? null : null,
      delayedReleaseAt: snapshot.schedule.enabled === 'delayed' ? prior?.instruction === currentFingerprint()
        ? prior.delayedReleaseAt : nextLocalOccurrence(snapshot.schedule.delayed.startTime, snapshot.schedule.delayed.timezone, now) : null };
    if (connection === true && state.vehicleDisconnect?.awaitingConnection) state.vehicleDisconnect.awaitingConnection = false;
  }
  function rememberOwnInstruction(now) {
    if (state.session) {
      state.session.instruction = currentFingerprint(); state.session.delayedReleaseAt = state.owned?.startAt ?? null;
      state.session.waitingForScheduleAt = null;
    }
    observeSession(now);
  }
  function observeSession(now) {
    // Readable scheduling state is useful even without a connected vehicle.
    // Offline cached data cannot establish a manual change or a disconnect.
    if (snapshot.online !== true || !snapshot.controlKnown || !isTime(snapshot.readAt)
      || snapshot.readAt > now || now - snapshot.readAt > 60_000) return;
    const prior = state.session, connection = observedConnection(now);
    const newConnection = connection === true && prior?.connected !== true;
    if (prior) {
      const scheduleChanged = prior.instruction !== currentFingerprint();
      const nativeExpiry = snapshot.schedule.enabled === 'none' && isTime(prior.delayedReleaseAt) && now >= prior.delayedReleaseAt;
      if (scheduleChanged && !ownsCurrent() && !normalExpiry(now) && !nativeExpiry) {
        state.owned = null;
        if (snapshot.schedule.enabled === 'none') {
          state.released = snapshot.pluggedIn === true;
          manual('charge-now', now, 'The Easee schedule was removed. Immediate charging has temporary priority.');
        } else yieldSchedule(now);
      }
      // Easee's Charge now command can bypass the native delayed start without
      // changing /schedules. A fresh charging observation after a verified wait,
      // before our release time, establishes that override. Initial plug-in
      // charging and an unconfirmed pause do not meet this evidence threshold.
      if (!scheduleChanged && !state.manual && ownsCurrent() && now < state.owned.startAt
        && snapshot.pluggedIn === true && isTime(prior.waitingForScheduleAt)
        && snapshot.mode === 3 && snapshot.reason !== 54
        && isTime(snapshot.modeAt) && snapshot.modeAt >= (prior.modeAt ?? prior.waitingForScheduleAt)) {
        state.released = true;
        manual('charge-now', now, 'Charging started in Easee before the scheduled release. Manual charging has priority until the vehicle is unplugged.');
      }
      if (snapshot.controlKnown && !snapshot.faulted && !snapshot.authorizationBlocked
        && ![5, 7, 8].includes(snapshot.mode) && ![55, 56].includes(snapshot.reason)) {
        if ((prior.enabled !== snapshot.enabled || prior.stopped !== stopped(snapshot)) && stopped(snapshot)) {
          manual('stop', nativeStopAt(snapshot) || now, STOP_REASON);
        } else if (prior.enabled === false && snapshot.enabled === true || prior.stopped && !stopped(snapshot)) {
          state.released = snapshot.pluggedIn === true;
          if (!scheduleChanged || !['window', 'schedule'].includes(state.manual?.kind))
            manual('enable', now, 'Charging was enabled outside automatic control. That instruction has temporary priority.');
        }
      }
    } else if (snapshot.schedule.enabled !== 'none' && !ownsCurrent()) {
      yieldSchedule(now);
    }
    if (snapshot.controlKnown && connection === false) {
      state.disconnected = true; state.released = false; state.provisional = false; state.execution = null;
      delete state.lastMissedTransition;
      state.manual = null; state.automaticTakeover = null; state.sessionPauseCommand = null;
      // A passed release time does not remove a native delayed schedule. Keep
      // exact ownership until normal readback or guarded disconnect cleanup
      // confirms it is gone; otherwise commissioning sees an orphaned delay.
    } else if (connection === true) {
      state.disconnected = false;
      if (prior?.connected === false) state.released = false;
    }
    remember(now, connection);
    if (newConnection) {
      // Automatic permission applies to each physical connection. A restart
      // with the same saved connection is not a new permission to replace edits.
      state.manual = null; state.released = false; state.execution = null;
      state.automaticTakeover = desired.enabled && (stopped(snapshot)
        || snapshot.schedule.enabled !== 'none' && !ownsCurrent())
        ? { connectedAt: state.session.connectedAt, fingerprint: automaticInstructionFingerprint(snapshot) } : null;
      if (!desired.enabled && snapshot.schedule.enabled !== 'none' && !ownsCurrent()) yieldSchedule(now);
      if (!desired.enabled && stopped(snapshot)) manual('stop', nativeStopAt(snapshot) || now, STOP_REASON);
    }
  }
  function executionFor(plan) {
    if (!Array.isArray(plan?.periods) || !plan.periods.length) return null;
    const periods = plan.periods.map(period => ({ startAt: period.startAt, endAt: period.endAt }));
    if (periods.some((period, index) => !isTime(period.startAt)
      || index < periods.length - 1 && (!isTime(period.endAt) || period.endAt <= period.startAt)
      || index === periods.length - 1 && period.endAt !== null && (!isTime(period.endAt) || period.endAt <= period.startAt)
      || index > 0 && period.startAt < periods[index - 1].endAt)) return null;
    return { planId: plan.id ?? plan.planId ?? null, periods,
      finalStartAt: periods.at(-1).startAt, deadlineAt: plan.deadlineAt ?? null };
  }
  function priceRevisionExecution(plan, now) {
    const prior = state.execution, revision = plan?.priceRevision, revised = executionFor(plan);
    const serviceRelease = chargingServiceRelease(plan, now);
    if (!prior || !revision || !revised || !revised.planId || revised.planId === prior.planId
      || revision.previousPlanId !== prior.planId || !isTime(revision.at) || revision.at > now
      || !serviceRelease && (revision.at < prior.periods[0].startAt || plan.feasible !== true || plan.provisional === true)
      || !Number.isFinite(plan.requiredGridKwh) || plan.requiredGridKwh <= 0
      || !isTime(plan.deadlineAt) || plan.deadlineAt <= now
      || !admittedChargingDeadlineRevision(plan, prior.deadlineAt, desired.deadlineRequest, state.session?.connectedAt)
      || revised.periods[0].startAt < revision.at) return null;
    // Retain elapsed automatic history, including the part of a running period
    // before this proposal. A continuous revision must not invent a pause.
    const elapsed = prior.periods.filter(period => period.startAt < revision.at).map(period => ({
      startAt: period.startAt, endAt: Math.min(period.endAt ?? revision.at, revision.at),
    }));
    const periods = [];
    for (const period of [...elapsed, ...revised.periods]) {
      const previous = periods.at(-1);
      if (previous?.endAt === period.startAt) previous.endAt = period.endAt;
      else periods.push({ ...period });
    }
    return { ...revised, periods,
      finalStartAt: periods.at(-1).startAt,
      pauseConfirmedThrough: prior.pauseConfirmedThrough <= revision.at ? prior.pauseConfirmedThrough ?? null : null };
  }
  function recordMissedTransition(now) {
    const execution = state.execution;
    if (!execution) return;
    for (let index = 0; index < execution.periods.length - 1; index++) {
      const pauseAt = execution.periods[index].endAt, resumeAt = execution.periods[index + 1].startAt;
      if (isTime(pauseAt) && resumeAt > pauseAt && resumeAt <= now
        && resumeAt > (execution.pauseConfirmedThrough ?? 0)
        && resumeAt > (state.lastMissedTransition?.resumeAt ?? 0)) {
        state.lastMissedTransition = { pauseAt, resumeAt, noticedAt: now };
      }
    }
  }
  async function waitingPhase(plannedPause, pauseRequested = false) {
    if ((plannedPause || pauseRequested) && snapshot.mode === 3) {
      await phase('pause-unconfirmed', 'Easee accepted the next start, but still reports charging. The planned pause is awaiting a fresh charger reading; charging may continue until it is confirmed.', 'pause-unconfirmed');
    } else if (!plannedPause) {
      await phase('waiting', state.execution?.periods.length > 1 ? 'The first charging start is confirmed in Easee. Later pauses require the connection to remain available.'
        : 'The delayed start is confirmed in Easee. Charging stays enabled after release.');
    } else if (snapshot.reason === 54 && isTime(state.owned?.scheduleRequestedAt)
      && snapshot.reasonAt >= state.owned.scheduleRequestedAt && snapshot.reasonAt <= clock()
      && snapshot.modeAt >= state.owned.scheduleRequestedAt && snapshot.modeAt <= clock()) {
      if (state.execution && state.owned) state.execution.pauseConfirmedThrough = Math.max(
        state.execution.pauseConfirmedThrough ?? 0, state.owned.startAt);
      await phase('paused', 'The next start is confirmed in Easee and charging is paused between planned periods.');
    } else {
      await phase('pause-unconfirmed', 'The next start is confirmed in Easee, but the charger has not yet reported waiting for that schedule. The next reading will check whether the planned pause took effect.', 'pause-unconfirmed');
    }
  }
  async function clearCurrent(kind, expectedGeneration, cleanup = false, guardNative = false) {
    if (!['delayed', 'daily', 'weekly'].includes(kind)) throw Object.assign(new Error('Unsupported schedule'), { code: 'unsupported-schedule' });
    const attempt = adapter.controlAttempt?.() ?? createControlAttempt();
    try {
    const expectedFingerprint = snapshot.fingerprint, expectedControlFingerprint = snapshot.controlFingerprint;
    state.pending = { action: 'clear', kind, previousFingerprint: expectedFingerprint,
      previousActiveFingerprint: currentFingerprint(), startedAt: clock() };
    await persist();
    snapshot = await adapter.clear({ kind, expectedFingerprint, expectedControlFingerprint,
      attempt,
      ...(guardNative ? { expectedNativeFingerprint: easeeTakeoverFingerprint(snapshot) } : {}),
      canMutate: () => permitted() && generation === expectedGeneration && (cleanup || controlRequested()) });
    state.lastReadAt = snapshot.readAt;
    if (snapshot.schedule.enabled !== 'none') throw Object.assign(new Error('Schedule handover mismatch'), { code: 'readback-mismatch' });
    state.pending = null; state.owned = null;
    if (state.vehicleDisconnect?.cleanupPending) state.vehicleDisconnect.cleanupPending = false;
    rememberOwnInstruction(clock());
    } catch (cause) { attempt.fail(cause); throw cause; }
    finally { attempt.finish(); }
  }
  async function takeOver(expectedGeneration, token, automatic = false) {
    takeoverState = 'blocked'; takeoverAttempt = token;
    if (!token || token !== takeoverToken()) throw Object.assign(new Error('Stale automatic handover'), { code: 'takeover-stale' });
    if (!permitted() || !takeoverStatus().available || !(desired.enabled || chargeNowActive())) throw Object.assign(new Error('Control unavailable'), { code: 'control-revoked' });
    const plan = chargeNowActive() ? { startAt: clock(), periods: [{ startAt: clock(), endAt: null }] } : snapshot.pluggedIn === true
      ? typeof getPlan === 'function' ? await getPlan(copy(snapshot), { takeover: true }) : desired.plan : null;
    if (snapshot.pluggedIn === true && (!plan || !isTime(plan.startAt)))
      throw Object.assign(new Error('Automatic handover needs a charging plan'), { code: 'invalid-plan' });
    const now = clock(), execution = executionFor(plan);
    const active = execution?.periods.some(period => period.startAt <= now && (period.endAt === null || period.endAt > now));
    const startAt = execution && !active ? execution.periods.find(period => period.startAt > now)?.startAt ?? plan.startAt : plan?.startAt;
    const pause = startAt > now ? { startAt, timezone: desired.timezone,
      maximumAmps: typeof getMaximumAmps === 'function' ? getMaximumAmps(copy(snapshot)) : desired.maximumAmps } : null;
    const priorManual = state.manual;
    takeoverState = 'pending';
    snapshot = await adapter.takeover({ expectedSnapshot: copy(snapshot), pause,
      canMutate: () => permitted() && expectedGeneration === generation && (desired.enabled === true || chargeNowActive())
        && !sessionPauseActive(),
      beforeWrite: async ({ stage, before }) => {
        if (stage === 'schedule') {
          const expectedSchedule = pause ? { ...before.schedule, enabled: 'delayed', delayed: delayedScheduleFor(pause, clock()) } : null;
          state.pending = pause ? { action: 'install', planId: plan.id ?? plan.planId ?? null, startAt,
            expectedFingerprint: scheduleFingerprint(expectedSchedule), expectedActiveFingerprint: activeFingerprint(expectedSchedule),
            previousFingerprint: before.fingerprint, previousActiveFingerprint: activeFingerprint(before.schedule),
            startedAt: clock(), installRequestedAt: clock(), ...(execution ? { execution: copy(execution) } : {}) }
            : { action: 'clear', kind: before.schedule.enabled, previousFingerprint: before.fingerprint,
              previousActiveFingerprint: activeFingerprint(before.schedule), startedAt: clock() };
        }
        state.takeoverPending = { connectedAt: state.session?.connectedAt ?? null, requestedAt: clock(), stage,
          beforeSchedule: activeFingerprint(before.schedule),
          afterSchedule: stage === 'schedule' ? pause ? state.pending.expectedActiveFingerprint : activeFingerprint({ enabled: 'none' })
            : activeFingerprint(before.schedule), enabledAt: before.observations?.[31]?.at ?? null,
          reasonAt: before.reasonAt ?? null, dynamicCurrentAt: before.observations?.[48]?.at ?? null };
        await persist();
      },
      afterWrite: async ({ stage, snapshot: observed }) => {
        snapshot = observed;
        if (stage === 'schedule') {
          state.owned = pause ? confirmedOwned(clock(), state.pending) : null;
          state.pending = null;
          // This confirmed instruction replaces the previous connection's
          // delay. Its cleanup obligation must not clear the new waiting plan.
          if (state.vehicleDisconnect?.cleanupPending) state.vehicleDisconnect.cleanupPending = false;
        }
        // Record only positively confirmed own changes as the new baseline.
        remember(clock()); await persist();
      } });
    if (expectedGeneration !== generation || !permitted()) throw Object.assign(new Error('Control changed'), { code: 'control-revoked' });
    const unresolved = state.takeoverPending;
    state.manual = null; state.released = false; state.execution = execution; state.provisional = false;
    if (priorManual) state.lastManualResume = { at: clock(), deadlineAt: priorManual.cycleEndsAt, reason: automatic ? 'connection' : 'explicit' };
    remember(clock()); state.takeoverPending = null; state.automaticTakeover = null; state.sessionPauseCommand = null;
    try { await persist(); } catch (error) {
      if (error?.committed !== true) state.takeoverPending = unresolved;
      throw error;
    }
    takeoverState = 'confirmed';
  }
  function rememberPause() {
    if (state.session) Object.assign(state.session, { enabled: snapshot.enabled, stopped: stopped(snapshot),
      mode: snapshot.mode, modeAt: snapshot.modeAt ?? null });
  }
  async function refreshIdentification(now) {
    const next = typeof getIdentification === 'function' ? await getIdentification(copy(snapshot)) : null;
    if (next != null && (typeof next !== 'object' || Array.isArray(next)
      || Object.keys(next).some(key => !['id', 'connectedAt', 'phase', 'pauseUntil'].includes(key))
      || !boundaryId(next.id) || !isTime(next.connectedAt) || next.connectedAt > now
      || !['waiting', 'charging', 'pausing'].includes(next.phase)
      || next.phase === 'pausing' && (!isTime(next.pauseUntil) || next.pauseUntil - now > MAX_IDENTIFICATION_PAUSE_MS)
      || next.phase !== 'pausing' && next.pauseUntil !== undefined)) throw Object.assign(new Error('Invalid identification request'), { code: 'invalid-plan' });
    identification = next && next.connectedAt === state.session?.connectedAt && snapshot.pluggedIn === true
      && !state.vehicleDisconnect?.awaitingConnection && (next.phase !== 'pausing' || next.pauseUntil > now)
      ? copy(next) : null;
  }
  async function identify(expectedGeneration) {
    const request = identification, now = clock();
    state.execution = null; state.released = false; state.provisional = false;
    if (request.phase !== 'pausing') {
      if (ownsCurrent()) await clearCurrent(snapshot.schedule.enabled, expectedGeneration);
      await phase('identifying', request.phase === 'waiting' ? 'Vehicle identification is pending until charging starts.'
        : 'Charging briefly to identify the connected vehicle.');
      return;
    }
    const startAt = request.pauseUntil;
    const maximumAmps = typeof getMaximumAmps === 'function' ? getMaximumAmps(copy(snapshot)) : desired.maximumAmps;
    const delayed = delayedScheduleFor({ startAt, timezone: desired.timezone, maximumAmps }, now);
    const expectedState = { ...copy(snapshot.schedule), enabled: 'delayed', delayed };
    const expectedActiveFingerprint = activeFingerprint(expectedState);
    if (ownsCurrent() && state.owned.purpose === 'identification' && state.owned.identificationId === request.id
      && currentFingerprint() === expectedActiveFingerprint) {
      await phase('identifying', 'Waiting for the charger and vehicle to confirm the identification pause.');
      return;
    }
    const pending = { action: 'install', planId: request.id, startAt, purpose: 'identification',
      identificationId: request.id, identificationConnectedAt: request.connectedAt,
      expectedFingerprint: scheduleFingerprint(expectedState), expectedActiveFingerprint,
      previousFingerprint: snapshot.fingerprint, previousActiveFingerprint: currentFingerprint(), startedAt: now };
    state.pending = pending;
    const attempt = adapter.controlAttempt?.() ?? createControlAttempt();
    try { await phase('identifying', 'Requesting a brief charging pause to identify the connected vehicle.'); }
    catch (cause) { attempt.fail(cause); attempt.finish(); throw cause; }
    snapshot = await adapter.installDelayed({ startAt, timezone: desired.timezone, maximumAmps,
      attempt,
      identification: { id: request.id, connectedAt: request.connectedAt }, allowChargingPause: true,
      expectedFingerprint: snapshot.fingerprint, expectedControlFingerprint: snapshot.controlFingerprint,
      canMutate: () => permitted() && expectedGeneration === generation && identification?.id === request.id
        && identification.connectedAt === state.session?.connectedAt && clock() < startAt,
      beforeWrite: async before => {
        const previous = state.pending, witnessed = { ...pending, installRequestedAt: clock(),
          ...(before.mode === 3 ? { pauseRequestedAt: clock() } : {}) };
        state.pending = witnessed;
        try { await persist(); } catch (error) {
          if (error?.committed !== true) state.pending = previous;
          throw error;
        }
        Object.assign(pending, witnessed);
      } });
    state.lastReadAt = snapshot.readAt;
    if (currentFingerprint() !== expectedActiveFingerprint) throw Object.assign(new Error('Schedule readback mismatch'), { code: 'readback-mismatch' });
    state.owned = confirmedOwned(clock(), pending); state.pending = null;
    rememberOwnInstruction(clock());
    if (state.manual) await phase('yielded', state.manual.reason);
    else await phase('identifying', 'Waiting for the charger and vehicle to confirm the identification pause.');
  }
  async function reconcile(expectedGeneration, refreshed = false, backendChange = null) {
    let now = clock(), operation = 'read-failed';
    let preparedInstall = null;
    const previousIdentification = identification !== null || state.owned?.purpose === 'identification';
    if (closed || expectedGeneration !== generation) return status();
    if (!adapter?.read) {
      await phase(desired.enabled ? 'unavailable' : 'off', desired.enabled ? 'The Easee connection is not configured.' : 'Automatic charging is off.');
      return status();
    }
    try {
      if (desired.replan === true) {
        state.released = false; state.execution = null; state.provisional = false; state.phase = 'unavailable';
        await persist(); planningRevision = desired.controlsRevision ?? null; desired.replan = false;
      }
      await observeVehicleDisconnect(now);
      if (expectedGeneration !== generation || closed) return status();
      snapshot = await adapter.read(...(backendChange ? [{ forceRest: true }] : [])); now = clock(); state.lastReadAt = snapshot.readAt;
      if (expectedGeneration !== generation || closed) return status();
      if (backendChange && ownedBackendChangeProof(snapshot.schedule, expectedGeneration - 1) !== backendChange.proof)
        throw Object.assign(new Error('Owned cloud handover changed'), { code: 'state-changed' });
      // An older source-reported unplug cannot reset ownership or lower the
      // source watermark on repeated reads. Leave raw observations untouched.
      // Missing source clocks retain the direct-read receipt fallback.
      if (staleDisconnect()) {
        await phase('unavailable', 'Waiting for current charger connection evidence.', 'incomplete-state'); return status();
      }
      // A timeout can follow a successful cloud write. Recover durable intent
      // before interpreting the newly observed instruction as an app edit.
      if (state.pending?.action === 'install') {
        const expected = state.pending.expectedActiveFingerprint;
        if (currentFingerprint() === expected) {
          state.owned = confirmedOwned(now, state.pending);
          if (state.pending.execution) {
            state.execution = copy(state.pending.execution);
            state.released = now >= state.execution.finalStartAt;
          }
          state.pending = null;
          // Own writes are never external session actions, including recovery.
          if (state.session) state.session.instruction = currentFingerprint();
        } else {
          const unchanged = currentFingerprint() === state.pending.previousActiveFingerprint;
          state.pending = null; if (!unchanged) state.owned = null;
        }
      } else if (state.pending?.action === 'clear') {
        if (snapshot.schedule.enabled === 'none') {
          state.owned = null;
          if (state.session) state.session.instruction = currentFingerprint();
        }
        state.pending = null;
      }
      const externalResumeAt = pauseSupersededAt();
      if (state.sessionPauseCommand && externalResumeAt !== null) state.sessionPauseCommand.supersededAt = externalResumeAt;
      if (state.sessionPauseCommand?.supersededAt && desired.sessionPause
        && desired.sessionPause.requestedAt > state.sessionPauseCommand.requestedAt) state.sessionPauseCommand = null;
      const userPause = state.sessionPauseCommand;
      if (userPause && userPause.connectedAt === state.session?.connectedAt
        && userPause.stage === 'accepted' && snapshot.online === true && snapshot.controlKnown
        && snapshot.dynamicChargerPaused && snapshot.observations?.[48]?.at >= userPause.baselineDynamicAt
        && (snapshot.observations[48].at > userPause.baselineDynamicAt || snapshot.observations[48].at >= userPause.dispatchedAt)
        && snapshot.reasonAt >= userPause.baselineReasonAt
        && (snapshot.reasonAt > userPause.baselineReasonAt || snapshot.reasonAt >= userPause.dispatchedAt)) {
        Object.assign(userPause, { stage: 'confirmed', reasonAt: snapshot.reasonAt,
          dynamicCurrentAt: snapshot.observations[48].at, enabledAt: snapshot.observations[31].at });
        rememberPause();
      } else if (ownsSessionPause()) rememberPause();
      if (sessionPauseActive()) {
        identification = null; state.execution = null; state.released = false; state.provisional = false; state.automaticTakeover = null;
        observeSession(now);
        if (!sessionPauseActive()) { await persist(); return status(); }
        if (observedConnection(now) === false) { state.sessionPauseCommand = null; await persist(); return status(); }
        if (!permitted()) { await phase('unavailable', 'This instance has no charger control authority.', 'control-revoked'); return status(); }
        if (!sessionPauseStatus().available) {
          await phase('pause-unconfirmed', sessionPauseStatus().reason, 'resume-current-limit'); return status();
        }
        if (!snapshot.stopped && !state.sessionPauseCommand) {
          const request = copy(desired.sessionPause);
          snapshot = await adapter.pauseSession({ expectedSnapshot: copy(snapshot),
            canMutate: () => permitted() && expectedGeneration === generation && sessionPauseActive()
              && desired.sessionPause.requestedAt === request.requestedAt,
            beforeWrite: async before => {
              const previous = state.sessionPauseCommand;
              state.sessionPauseCommand = { ...request, stage: 'dispatched', dispatchedAt: clock(),
                baselineReasonAt: before.reasonAt, baselineDynamicAt: before.observations[48].at };
              try { await persist(); } catch (error) {
                if (error?.committed !== true) state.sessionPauseCommand = previous;
                throw error;
              }
            },
            afterWrite: async () => { state.sessionPauseCommand.stage = 'accepted'; await persist(); } });
          const command = state.sessionPauseCommand;
          if (snapshot.dynamicChargerPaused && snapshot.observations[48].at >= command.baselineDynamicAt
            && (snapshot.observations[48].at > command.baselineDynamicAt || snapshot.observations[48].at >= command.dispatchedAt)
            && snapshot.reasonAt >= command.baselineReasonAt
            && (snapshot.reasonAt > command.baselineReasonAt || snapshot.reasonAt >= command.dispatchedAt)) {
            Object.assign(command, { stage: 'confirmed', reasonAt: snapshot.reasonAt,
              dynamicCurrentAt: snapshot.observations[48].at, enabledAt: snapshot.observations[31].at });
            rememberPause();
          }
        }
        await phase(sessionPauseStatus().confirmed ? 'paused' : 'pause-unconfirmed', sessionPauseStatus().confirmed
          ? 'Charging is paused until unplugging or a new charging instruction.'
          : 'Pause requested. Waiting for fresh charger confirmation.');
        return status();
      }
      // Only an explicit runtime resume may release this application's exact
      // hold. Its guarded native takeover installs an economic wait first.
      if (state.sessionPauseCommand && !desired.sessionPause && ownsSessionPause() && (desired.enabled || chargeNowActive())
        && !desired.takeover) {
        await takeOver(expectedGeneration, takeoverToken());
        now = clock();
      }
      if (state.takeoverPending && !desired.takeover) {
        const unresolved = state.takeoverPending;
        const newerStop = snapshot.stopped && (snapshot.enabled === false && snapshot.observations?.[31]?.at > Math.max(unresolved.enabledAt ?? 0, unresolved.requestedAt)
          || [52, 53].includes(snapshot.reason) && snapshot.reasonAt > Math.max(unresolved.reasonAt ?? 0, unresolved.requestedAt)
          || snapshot.dynamicChargerPaused && snapshot.observations?.[48]?.at > Math.max(unresolved.dynamicCurrentAt ?? 0, unresolved.requestedAt));
        const differentSchedule = snapshot.online === true && ![unresolved.beforeSchedule, unresolved.afterSchedule].includes(currentFingerprint())
          && !(ownsCurrent() || normalExpiry(now));
        const differentConnection = snapshot.pluggedIn === false || unresolved.connectedAt !== (state.session?.connectedAt ?? null)
          || state.session?.connected === false && snapshot.pluggedIn === true;
        if (newerStop || differentSchedule || differentConnection) state.takeoverPending = null;
        else if (desired.enabled === true) {
          await phase('unconfirmed', DIAGNOSTICS['takeover-unconfirmed'], 'takeover-unconfirmed'); return status();
        }
      }
      observeSession(now);
      if (state.automaticTakeover && (!desired.enabled || state.session?.connected === false
        || state.automaticTakeover.connectedAt !== state.session?.connectedAt)) state.automaticTakeover = null;
      if (state.automaticTakeover && snapshot.online === true && snapshot.controlKnown
        && !snapshot.faulted && !snapshot.authorizationBlocked
        && state.automaticTakeover.fingerprint !== automaticInstructionFingerprint(snapshot)) {
        // Freeze the first instruction. A newer external change wins even if
        // planning or fresh control readiness delayed the initial takeover.
        state.automaticTakeover = null;
        if (stopped(snapshot)) manual('stop', nativeStopAt(snapshot) || now, STOP_REASON);
        else if (snapshot.schedule.enabled !== 'none' && !ownsCurrent()) yieldSchedule(now);
        else manual('enable', now, 'Charging was enabled outside automatic control. That instruction has temporary priority.');
      }
      if (desired.takeover) {
        const token = desired.takeover; desired.takeover = null;
        await takeOver(expectedGeneration, token);
        now = clock();
      } else if (state.automaticTakeover && snapshot.controlKnown && !easeeScheduleTakeoverSupported(snapshot.schedule)) {
        await phase('unavailable', takeoverStatus().reason, 'unsupported-schedule'); return status();
      } else if (state.automaticTakeover && snapshot.pluggedIn === true && takeoverStatus().available && permitted()) {
        await persist();
        await takeOver(expectedGeneration, takeoverToken(), true);
        now = clock();
      }
      if (state.owned && !ownsCurrent()) {
        if (normalExpiry(now) && (!state.execution || now >= state.execution.finalStartAt)) state.released = snapshot.pluggedIn === true;
        state.owned = null;
      }
      await refreshIdentification(now);
      if (closed || expectedGeneration !== generation) return status();
      if (backendChange) {
        if (identification) throw Object.assign(new Error('Identification needs the current backend'), { code: 'state-changed' });
        // Only a current, exact own delay may reach the existing cleanup path.
        // This is integration handback, never new automatic takeover authority.
        backendChange.prepared = true;
        desired = { ...desired, enabled: false, takeover: null };
      }
      if (previousIdentification && !identification) {
        state.execution = null; state.released = false; state.provisional = false;
      }
      // Only a temporary identification restriction is released on completion.
      // Reset automatic execution even if charging had been released earlier.
      if (state.owned?.purpose === 'identification' && (!identification
        || state.owned.identificationId !== identification.id)) {
        // A future economic plan can replace the delay in one write. Releasing
        // first would briefly restart charging between the two restrictions.
        if (ownsCurrent() && (!desired.enabled || chargeNowActive() || identification || now >= state.owned.startAt)) {
          operation = 'command-failed'; await clearCurrent('delayed', expectedGeneration, true);
        }
        state.execution = null; state.released = false; state.provisional = false;
      }
      if (!controlRequested()) {
        if (snapshot.online === true && isTime(state.manual?.resumeAt) && now >= state.manual.resumeAt) {
          state.lastManualResume = { at: now, deadlineAt: state.manual.cycleEndsAt, reason: state.manual.resumeReason };
          state.manual = null; state.released = false;
        }
        state.handoverConfirmed = false;
        if (ownsCurrent()) {
          if (!permitted()) { await phase('off', 'Control is off; charger handover is unconfirmed.', 'control-revoked'); return status(); }
          operation = 'command-failed'; await clearCurrent('delayed', expectedGeneration, true, Boolean(backendChange));
        }
        state.pending = null; state.execution = null; state.handoverConfirmed = true;
        await phase('off', snapshot.schedule.enabled === 'none' ? 'Automatic charging is off.'
          : 'Automatic charging is off; the current Easee schedule is preserved.');
        return status();
      }
      state.handoverConfirmed = null;
      if (!permitted()) { await phase('unavailable', 'This instance has no charger control authority.', 'control-revoked'); return status(); }
      if (snapshot.online !== true) { await phase('unavailable', 'Easee is offline. Automatic control will retry when it reconnects.', 'offline'); return status(); }
      if (snapshot.faulted || snapshot.mode === 5 || snapshot.reason === 56) { await phase('unavailable', 'Easee reports a charger fault. Check the charger before charging.', 'charger-fault'); return status(); }
      if (snapshot.authorizationBlocked || [7, 8].includes(snapshot.mode) || snapshot.reason === 55) {
        await phase('unavailable', 'Easee is waiting for charging authorization.', 'charging-authorization'); return status();
      }
      if (!snapshot.controlKnown || !isTime(snapshot.readAt) || snapshot.readAt > now || now - snapshot.readAt > 60_000) {
        await phase('unavailable', 'Easee has not supplied enough fresh charger state to confirm control.', 'incomplete-state'); return status();
      }
      if (stopped(snapshot)) {
        await phase(state.manual?.kind === 'stop' ? 'yielded' : 'unavailable', state.manual?.kind === 'stop' ? STOP_REASON
          : STOP_REASON, state.manual?.kind === 'stop' ? null : 'charger-stopped');
        return status();
      }
      if (state.vehicleDisconnect?.cleanupPending) {
        state.execution = null; state.released = false; state.provisional = false;
        if (state.manual?.kind === 'stop') state.manual = null;
      }
      recordMissedTransition(now);
      // Zero power, target completion and passed deadlines never reset release.
      if (state.execution && now >= state.execution.finalStartAt
        || !state.execution && state.owned && now >= state.owned.startAt) {
        state.released = true;
      }
      if (state.manual) {
        const prior = state.manual;
        // A user's enable must not remain blocked by our earlier delayed start.
        // Relinquish only the exact active instruction we still own.
        if (['enable', 'charge-now'].includes(prior.kind) && ownsCurrent()) {
          operation = 'command-failed'; await clearCurrent('delayed', expectedGeneration);
        }
        const ended = isTime(prior.resumeAt) && now >= prior.resumeAt;
        if (ended) {
          state.lastManualResume = { at: now, deadlineAt: prior.cycleEndsAt, reason: prior.resumeReason };
          state.manual = null; state.execution = null;
          state.released = false;
        } else { await phase('yielded', prior.reason); return status(); }
      }
      if (identification) { operation = 'command-failed'; await identify(expectedGeneration); return status(); }
      if (chargeNowActive() && !state.manual) {
        // A session override releases only our own restriction. External native
        // instructions and all device protections continue to take precedence.
        if (ownsCurrent()) { operation = 'command-failed'; await clearCurrent(snapshot.schedule.enabled, expectedGeneration); }
        state.execution = null; state.released = true; state.provisional = false;
        await phase('released', 'Charge Now is active for this connection. Charger and vehicle limits still apply.');
        return status();
      }
      if (!desired.enabled) { await phase('off', 'Automatic charging is off.'); return status(); }
      if (state.vehicleDisconnect?.cleanupPending) {
        if (ownsCurrent()) {
          operation = 'command-failed'; await clearCurrent('delayed', expectedGeneration);
        } else state.vehicleDisconnect.cleanupPending = false;
        state.execution = null; state.released = false; state.provisional = false;
      }
      if (snapshot.pluggedIn !== true || state.vehicleDisconnect?.awaitingConnection) {
        if (snapshot.pluggedIn === false && ownsCurrent()) {
          operation = 'command-failed'; await clearCurrent('delayed', expectedGeneration);
        }
        await phase('disconnected', state.vehicleDisconnect?.awaitingConnection
          ? 'The previous vehicle disconnected. Waiting for fresh connection evidence before starting a new charging session.'
          : snapshot.pluggedIn === false ? 'Connect a vehicle to plan automatic charging.'
            : 'Waiting for Easee to confirm whether a vehicle is connected.'); return status();
      }
      let plan = typeof getPlan === 'function' ? await getPlan(copy(snapshot)) : desired.plan;
      now = clock();
      const priceExecution = priceRevisionExecution(plan, now);
      if (!priceExecution && (chargingModeledShortfall(plan) || chargingPlanInputsUnavailable(plan)) && !state.provisional) {
        // Reuse only this connection's adopted program. It keeps its original
        // transitions until an executable replacement is admitted.
        if (state.execution) plan = { ...copy(state.execution), startAt: state.execution.periods[0].startAt };
        else if (ownsCurrent() && state.owned.purpose !== 'identification'
          && state.owned.confirmedAt >= state.session.connectedAt)
          plan = { id: state.owned.planId, startAt: state.owned.startAt };
      }
      if (plan?.priceRevision && !priceExecution
        && !(snapshot.schedule.enabled === 'none' && continuingChargingServiceRelease(plan, now, state))) plan = null;
      if (state.released && !state.provisional && !priceExecution) {
        // Take over a pre-existing stopping schedule without interrupting a
        // charge already underway. Only its restriction is removed.
        if (snapshot.schedule.enabled !== 'none' && !ownsCurrent()) {
          operation = 'command-failed'; await clearCurrent(snapshot.schedule.enabled, expectedGeneration);
        }
        await phase('released', RELEASE_REASON); return status();
      }
      let execution = priceExecution ?? (state.execution && now >= state.execution.periods[0].startAt
        ? state.execution : executionFor(plan));
      if (!priceExecution && execution && now >= execution.periods[0].startAt && now < execution.finalStartAt
        && !execution.periods.some(period => period.startAt <= now && now < period.endAt)
        && (plan?.id ?? plan?.planId) !== execution.planId) {
        const revised = executionFor(plan);
        const remaining = revised?.periods.filter(period => period.endAt === null || period.endAt > now);
        if (remaining?.length) {
          const elapsed = execution.periods.filter(period => isTime(period.endAt) && period.endAt <= now);
          const previousEnd = elapsed.at(-1)?.endAt ?? 0;
          remaining[0] = { ...remaining[0], startAt: Math.max(previousEnd, remaining[0].startAt) };
          execution = { ...revised, periods: [...elapsed, ...remaining],
            pauseConfirmedThrough: execution.pauseConfirmedThrough ?? null };
        }
      }
      let plannedPause = false;
      if (execution && !plan?.provisional && now >= execution.periods[0].startAt) {
        if (now >= execution.finalStartAt) {
          if (snapshot.schedule.enabled !== 'none') { operation = 'command-failed'; await clearCurrent(snapshot.schedule.enabled, expectedGeneration); }
          state.execution = copy(execution); state.provisional = false;
          state.released = true; await phase('released', RELEASE_REASON); return status();
        }
        const current = execution.periods.find(period => period.startAt <= now && now < period.endAt);
        if (current) {
          // Equalizer or vehicle zero power does not shorten this interval. A
          // verified price revision may move its end before the next period.
          if (snapshot.schedule.enabled !== 'none' && (!ownsCurrent() || state.owned.startAt > now)) { operation = 'command-failed'; await clearCurrent(snapshot.schedule.enabled, expectedGeneration); }
          state.execution = copy(execution); state.provisional = false; state.released = false;
          await phase('active', 'This charging period is open. A planned pause follows before the next cheaper period.'); return status();
        }
        const next = execution.periods.find(period => period.startAt > now);
        if (next) {
          plannedPause = true;
          plan = { ...plan, id: execution.planId, startAt: next.startAt };
        }
      }
      if (!plan || !isTime(plan.startAt)) { await phase('unavailable', 'Waiting for a charging plan.'); return status(); }
      if (plan.startAt <= now) {
        if (snapshot.schedule.enabled !== 'none') { operation = 'command-failed'; await clearCurrent(snapshot.schedule.enabled, expectedGeneration); }
        state.provisional = plan.provisional === true || plan.feasible === false;
        state.released = !state.provisional; state.manual = null; state.execution = null;
        await phase(state.provisional ? 'provisional' : 'released', state.provisional
          ? 'Charging is allowed while planning inputs are incomplete or insufficient. The schedule will be reconsidered when the forecast improves.' : RELEASE_REASON); return status();
      }
      state.provisional = false;
      const pauseRequested = plannedPause || snapshot.mode === 3;
      const maximumAmps = typeof getMaximumAmps === 'function' ? getMaximumAmps(copy(snapshot)) : desired.maximumAmps;
      operation = 'invalid-plan';
      const delayed = delayedScheduleFor({ startAt: plan.startAt, timezone: desired.timezone, maximumAmps }, now);
      const expectedState = { ...copy(snapshot.schedule), enabled: 'delayed', delayed };
      const expectedFingerprint = scheduleFingerprint(expectedState), expectedActiveFingerprint = activeFingerprint(expectedState);
      if (state.owned && currentFingerprint() === expectedActiveFingerprint) {
        delete state.owned.purpose; delete state.owned.identificationId; delete state.owned.identificationConnectedAt;
        state.owned.planId = plan.id ?? plan.planId ?? null;
        state.execution = execution ? copy(execution) : null; state.released = false;
        await waitingPhase(plannedPause, pauseRequested); return status();
      }
      if (plan.startAt - now < MIN_PRICE_PAUSE_MS) {
        // The minimum applies to a new native economic pause, not the time
        // remaining on an already adopted program. Keep its absolute release
        // and execution rather than preparing an unsendable replacement.
        if (ownsCurrent() && state.owned.fingerprint === snapshot.fingerprint
          && state.owned.purpose !== 'identification' && state.session?.connected === true
          && isTime(state.session.connectedAt) && state.owned.confirmedAt >= state.session.connectedAt
          && state.owned.confirmedAt <= now && state.owned.startAt > now
          && state.owned.schedule.enabled === 'delayed'
          && Number.isInteger(state.owned.schedule.delayed?.maximumAmps)
          && state.owned.schedule.delayed.maximumAmps >= 6 && state.owned.schedule.delayed.maximumAmps <= 80
          && scheduleFingerprint(state.owned.schedule) === state.owned.fingerprint
          && state.owned.schedule.delayed.maximumAmps <= maximumAmps) {
          const retainedPause = state.execution && now >= state.execution.periods[0].startAt
            && now < state.execution.finalStartAt
            && !state.execution.periods.some(period => period.startAt <= now && now < period.endAt);
          await waitingPhase(Boolean(retainedPause), isTime(state.owned.requestedAt));
        } else await phase('unavailable', 'The proposed economic pause is shorter than ten minutes. The current native instruction is unchanged; waiting for a usable plan.', 'invalid-plan');
        return status();
      }
      state.pending = { action: 'install', planId: plan.id ?? plan.planId ?? null, startAt: plan.startAt,
        expectedFingerprint, expectedActiveFingerprint, previousFingerprint: snapshot.fingerprint,
        previousActiveFingerprint: currentFingerprint(), startedAt: now,
        ...(execution ? { execution: copy(execution), periods: copy(execution.periods), finalStartAt: execution.finalStartAt } : {}) };
      preparedInstall = state.pending;
      const pending = copy(state.pending);
      const attempt = adapter.controlAttempt?.() ?? createControlAttempt();
      try { await phase('unconfirmed', 'The delayed start is being confirmed with Easee.'); }
      catch (cause) { attempt.fail(cause); attempt.finish(); throw cause; }
      operation = 'command-failed';
      snapshot = await adapter.installDelayed({ startAt: plan.startAt, timezone: desired.timezone, maximumAmps,
        attempt,
        allowChargingPause: pauseRequested,
        expectedFingerprint: snapshot.fingerprint, expectedControlFingerprint: snapshot.controlFingerprint,
        canMutate: () => permitted() && expectedGeneration === generation && desired.enabled === true && !sessionPauseActive(),
        beforeWrite: async before => {
          // API preflight may consume the minimum gap after runtime planning.
          // Refresh before writing, including while Equalizer limits output.
          if (priceExecution && plan.startAt - clock() < MIN_PRICE_PAUSE_MS)
            throw Object.assign(new Error('The proposed price pause is now too short'), { code: 'state-changed' });
          // Persist the schedule boundary for causal confirmation. Only an
          // actually charging guarded read supplies a vehicle pause witness.
          const prior = state.pending, witnessed = { ...pending, installRequestedAt: clock(),
            ...(before.mode === 3 ? { pauseRequestedAt: clock() } : {}) };
          state.pending = witnessed;
          preparedInstall = witnessed;
          try { await persist(); } catch (error) {
            if (error?.committed !== true) { state.pending = prior; preparedInstall = prior; }
            throw error;
          }
          pending.installRequestedAt = witnessed.installRequestedAt;
          if (witnessed.pauseRequestedAt !== undefined) pending.pauseRequestedAt = witnessed.pauseRequestedAt;
        } });
      state.lastReadAt = snapshot.readAt;
      if (currentFingerprint() !== expectedActiveFingerprint) throw Object.assign(new Error('Schedule readback mismatch'), { code: 'readback-mismatch' });
      state.owned = confirmedOwned(clock(), pending); state.execution = execution ? copy(execution) : null;
      state.released = false; state.pending = null;
      rememberOwnInstruction(clock());
      // OFF during POST still records the actual result for queued cleanup.
      if (expectedGeneration !== generation || desired.enabled !== true) { await persist(); return status(); }
      if (state.manual) await phase('yielded', state.manual.reason);
      else await waitingPhase(plannedPause, pauseRequested);
    } catch (error) {
      if (takeoverState === 'pending') takeoverState = 'blocked';
      const errorCode = Object.hasOwn(DIAGNOSTICS, error?.code) ? error.code : operation;
      if (errorCode === 'start-passed' && error.notDispatched === true
        && preparedInstall !== null && state.pending === preparedInstall && state.pending.action === 'install') {
        // Only the adapter's immediate pre-request refusal proves this exact
        // preparation was never sent. Network and readback errors stay pending.
        state.pending = null;
        if (!backendChange && !refreshed && !closed && expectedGeneration === generation) return reconcile(expectedGeneration, true);
      }
      if (errorCode === 'state-changed') {
        // The pre-write guard guarantees no command was sent. A fresh read
        // distinguishes harmless telemetry movement from an actual app edit.
        state.pending = null;
        if (!backendChange && !refreshed && !closed && expectedGeneration === generation) return reconcile(expectedGeneration, true);
      }
      if (!controlRequested()) {
        state.handoverConfirmed = false;
        await phase('off', 'Control is off; charger handover is unconfirmed.', errorCode);
      } else {
        const cause = errorCode === 'invalid-plan' && typeof error?.publicReason === 'string'
          ? `${error.publicReason} Planning will retry after refreshing its inputs.` : DIAGNOSTICS[errorCode];
        const consequence = state.owned ? ' The previously confirmed Easee instruction remains recorded and will be checked before any change.'
          : state.pending ? ' The latest command is unconfirmed; the charger may already have accepted it.' : ' No new charging restriction was installed.';
        await phase(state.pending ? 'unconfirmed' : 'unavailable', `${cause}${consequence}`, errorCode);
      }
    }
    return status();
  }
  return {
    supportsIdentification: true,
    status,
    ownedBackendChangeProof: schedule => ownedBackendChangeProof(schedule),
    releaseOwnedForBackendChange(proof) {
      if (!fingerprint(proof)) return Promise.reject(new Error('Current owned cloud handover proof is required.'));
      const expectedGeneration = ++generation;
      const attempt = { proof, prepared: false };
      queue = queue.catch(() => {}).then(() => reconcile(expectedGeneration, false, attempt));
      return queue.then(result => ({ ...result, backendChangePrepared: attempt.prepared }));
    },
    update(input = {}) {
      if (Object.hasOwn(input, 'resume')) throw new Error('Unsupported charging control field: resume');
      if (input.sessionPause != null && (!fields(input.sessionPause, ['connectedAt', 'requestedAt'])
        || !isTime(input.sessionPause.connectedAt) || !isTime(input.sessionPause.requestedAt)
        || input.sessionPause.requestedAt < input.sessionPause.connectedAt || input.sessionPause.requestedAt > clock()))
        throw new Error('Invalid session pause');
      if (typeof input.takeover !== 'string' && takeoverState !== 'pending') { takeoverState = null; takeoverAttempt = null; }
      desired = { ...desired, ...input, enabled: input.enabled ?? desired.enabled,
        takeover: typeof input.takeover === 'string' ? input.takeover : null };
      const expectedGeneration = ++generation;
      queue = queue.catch(() => {}).then(() => reconcile(expectedGeneration));
      return queue.then(result => expectedGeneration === generation || closed ? result : queue);
    },
    invalidate() { generation++; },
    close() { closed = true; generation++; return queue.catch(() => {}); },
  };
}
