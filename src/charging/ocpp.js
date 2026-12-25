import { createHash, randomInt } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { chargingModeledShortfall, chargingPlanInputsUnavailable, chargingServiceRelease, continuingChargingServiceRelease } from './plan-inputs.js';
import { admittedChargingDeadlineRevision } from './flexibility.js';
import { resolveChargingDeadline } from './settings.js';
import { TIME_ZONE } from '../domain/prices.js';
import { EASEE_MIN_PAUSE_MS as MIN_PAUSE_MS, easeeScheduleTakeoverSupported, effectiveScheduleFingerprint, manualScheduleWindow, nextLocalOccurrence, normalizeScheduleState } from './easee.js';
import { validateAdmittedSourceTime } from '../domain/time-evidence.js';
import { createControlAttempt } from '../storage/control-attempt.js';

const KIND = 'ocpp-tx-pause', MAX_PAUSE_MS = 48 * 3600_000;
const MAX_ATTEMPTS = 3, MAX_AGE_MS = 60_000;
// Wait after each unconfirmed attempt. The last one repeats, so a command that
// failed during an outage is tried again instead of blocking control for good.
const RETRY_DELAYS_MS = [30_000, 120_000, 10 * 60_000];
const MAX_IDENTIFICATION_PAUSE_MS = 5 * 60_000;
const STATUSES = ['Available', 'Preparing', 'Charging', 'SuspendedEV', 'SuspendedEVSE', 'Finishing', 'Reserved', 'Unavailable', 'Faulted'];
const clone = value => structuredClone(value);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const time = value => Number.isSafeInteger(value) && value >= 0;
const id = value => Number.isSafeInteger(value) && value > 0 && value < 2147483647;
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 200;
const fields = (value, names) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => names.includes(key));
const fail = code => Object.assign(new Error(code), { code });
const iso = value => new Date(value).toISOString();
const instant = value => typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
const fresh = (at, now) => time(at) && at <= now && now - at <= MAX_AGE_MS;
const scopeValid = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validLocalStop = value => fields(value, ['transactionId', 'at', 'receivedAt', 'reason'])
  && id(value.transactionId) && time(value.at) && time(value.receivedAt)
  && value.at - value.receivedAt <= 1000 && ['Remote', 'Local', 'DeAuthorized'].includes(value.reason);
function validIdentificationOwnership(value) {
  if (value.purpose === 'session-pause') return time(value.connectedAt) && time(value.requestedAt)
    && value.connectedAt <= value.requestedAt && value.startAt === null
    && value.requestedAt >= value.validFrom && value.requestedAt - value.validFrom < 1000
    && !['identificationId', 'identificationConnectedAt', 'mode'].some(key => Object.hasOwn(value, key));
  if (Object.hasOwn(value, 'connectedAt')) return false;
  if (!['purpose', 'identificationId', 'identificationConnectedAt', 'mode'].some(key => Object.hasOwn(value, key))) return true;
  return value.purpose === 'identification' && text(value.identificationId) && value.identificationId.length <= 128
    && time(value.identificationConnectedAt) && time(value.requestedAt)
    && value.requestedAt >= value.validFrom && value.requestedAt - value.validFrom < 1000
    && value.identificationConnectedAt <= value.requestedAt && value.startAt > value.requestedAt
    && (value.mode === 'probe' ? value.startAt - value.requestedAt <= MAX_PAUSE_MS
      : value.mode === undefined && value.startAt - value.requestedAt <= MAX_IDENTIFICATION_PAUSE_MS);
}

/** A user pause belongs to the physical connection and has no timer expiry. */
export function ocppSessionPauseInstruction({ profileId, transactionId, connectedAt, now }) {
  if (!id(profileId) || !id(transactionId) || !time(connectedAt) || !time(now)
    || now % 1000 || connectedAt > now + 999) throw fail('invalid-plan');
  const payload = { connectorId: 1, csChargingProfiles: { chargingProfileId: profileId, transactionId,
    stackLevel: 0, chargingProfilePurpose: 'TxProfile', chargingProfileKind: 'Absolute',
    validFrom: iso(now), chargingSchedule: { startSchedule: iso(now),
      chargingRateUnit: 'A', chargingSchedulePeriod: [{ startPeriod: 0, limit: 0 }] } } };
  return { profileId, transactionId, startAt: null, validFrom: now, purpose: 'session-pause', connectedAt,
    payload, fingerprint: hash(payload) };
}
const instructionActive = (instruction, now) => instruction != null
  && (instruction.purpose === 'session-pause' || now < instruction.startAt);
const verificationUntil = (instruction, now) => instruction.purpose === 'session-pause' ? now + 60_000 : instruction.startAt;

/** A restriction expires on the charger. No guessed positive current is written. */
export function ocppPauseInstruction({ profileId, transactionId, startAt, now }) {
  if (!id(profileId) || !id(transactionId) || !time(startAt) || !time(now)
    || startAt % 1000 || now % 1000 || startAt <= now || startAt - now > MAX_PAUSE_MS) throw fail('invalid-plan');
  const payload = { connectorId: 1, csChargingProfiles: { chargingProfileId: profileId, transactionId,
    stackLevel: 0, chargingProfilePurpose: 'TxProfile', chargingProfileKind: 'Absolute',
    validFrom: iso(now), validTo: iso(startAt), chargingSchedule: { startSchedule: iso(now),
      duration: (startAt - now) / 1000, chargingRateUnit: 'A', chargingSchedulePeriod: [{ startPeriod: 0, limit: 0 }] } } };
  return { profileId, transactionId, startAt, validFrom: now, payload, fingerprint: hash(payload) };
}

/** Composite output verifies the effective envelope, never individual ownership. */
export function normalizeOcppComposite(response, { now, duration }) {
  const schedule = response?.chargingSchedule, startAt = instant(response?.scheduleStart);
  if (response?.status !== 'Accepted' || response.connectorId !== 1 || !time(startAt)
    || Math.abs(startAt - now) > 10_000 || schedule?.chargingRateUnit !== 'A'
    || !Number.isSafeInteger(schedule.duration) || schedule.duration <= 0 || schedule.duration < duration
    || !Array.isArray(schedule.chargingSchedulePeriod) || !schedule.chargingSchedulePeriod.length
    || schedule.chargingSchedulePeriod.length > 24) throw fail('composite-unavailable');
  const periods = schedule.chargingSchedulePeriod.map((row, index, rows) => {
    if (!Number.isSafeInteger(row.startPeriod) || row.startPeriod < 0 || row.startPeriod >= schedule.duration
      || index === 0 && row.startPeriod !== 0 || index > 0 && row.startPeriod <= rows[index - 1].startPeriod
      || !Number.isFinite(row.limit) || row.limit < 0 || row.limit > 1000
      || row.numberPhases !== undefined && ![1, 2, 3].includes(row.numberPhases)) throw fail('composite-unavailable');
    return { startAt: startAt + row.startPeriod * 1000, limit: row.limit };
  });
  return { startAt, endAt: startAt + schedule.duration * 1000, periods };
}
const coversZero = (composite, from, until) => composite.startAt <= from && composite.endAt >= until
  && composite.periods.every((row, index) => row.startAt >= until
    || (composite.periods[index + 1]?.startAt ?? composite.endAt) <= from || row.limit === 0);

function snapshotFor(value, scope, now) {
  if (!fields(value, ['transport', 'scope', 'connectionId', 'readAt', 'online', 'connectorStatus', 'statusAt', 'statusReceivedAt',
    'transactionId', 'transactionStartedAt', 'transactionConfirmedAt', 'transactionProvenance', 'transactionConfirmed', 'pluggedIn', 'powerKw', 'powerAt', 'powerReceivedAt', 'appControl', 'instructionRevision', 'nativeStop', 'limits', 'supply', 'externalLoadBalancing', 'allowanceTelemetry'])
    || value.transport !== 'ocpp' || value.scope !== scope || typeof value.online !== 'boolean'
    || !time(value.readAt) || value.readAt > now || ![true, false, null].includes(value.pluggedIn)
    || value.allowanceTelemetry != null && !fields(value.allowanceTelemetry, ['availableCurrentA', 'maxCurrentA'])
    || value.externalLoadBalancing !== undefined && ![true, false, null].includes(value.externalLoadBalancing)
    || value.instructionRevision !== undefined && !time(value.instructionRevision)
    || value.nativeStop != null && (!validLocalStop(value.nativeStop)
      || value.nativeStop.at > now || value.nativeStop.receivedAt > now)
    || value.online && (!text(value.connectionId) || !STATUSES.includes(value.connectorStatus)
      || !time(value.statusAt) || value.statusAt > now || !fresh(value.readAt, now))
    || value.transactionId !== null && !id(value.transactionId)
    || value.transactionId !== null && (value.transactionProvenance === 'meter-values'
      ? value.transactionStartedAt !== null || !time(value.transactionConfirmedAt) || value.transactionConfirmedAt > now
      : !time(value.transactionStartedAt) || value.transactionStartedAt > now)
    || value.transactionProvenance !== undefined && value.transactionProvenance !== null
      && !['start-transaction', 'meter-values'].includes(value.transactionProvenance)
    || typeof value.transactionConfirmed !== 'boolean'
    || value.transactionConfirmed && value.transactionId === null
    || value.powerKw !== null && (!Number.isFinite(value.powerKw) || value.powerKw < 0)
    || value.powerAt !== null && (!time(value.powerAt) || value.powerAt > now)
    || ['statusReceivedAt', 'powerReceivedAt'].some(key => value[key] != null && (!time(value[key]) || value[key] > now))) throw fail('read-failed');
  if (value.appControl != null && (!validAppControl(value.appControl) || value.appControl.readAt > now
    || [value.appControl.enabledAt, value.appControl.stopAt].some(at => at !== null && at > now))) throw fail('read-failed');
  return clone(value);
}

function validAppControl(value) {
  if (!fields(value, ['readAt', 'enabled', 'enabledAt', 'stopped', 'stopAt', 'controlKnown', 'faulted', 'authorizationBlocked', 'schedule'])
    || !time(value.readAt) || ![true, false, null].includes(value.enabled)
    || ![value.stopped, value.controlKnown, value.faulted, value.authorizationBlocked].every(item => typeof item === 'boolean')
    || ![value.enabledAt, value.stopAt].every(at => at === null || time(at))) return false;
  try { return value.schedule === null || JSON.stringify(normalizeScheduleState(value.schedule)) === JSON.stringify(value.schedule); }
  catch { return false; }
}
export const appFingerprint = value => value ? hash([value.controlKnown, value.enabled, value.enabledAt, value.stopped, value.stopAt, value.faulted,
  value.authorizationBlocked, value.schedule ? effectiveScheduleFingerprint(value.schedule) : null]) : null;
const appInstructionFingerprint = value => value ? hash([value.enabled, value.enabledAt, value.stopped, value.stopped ? value.stopAt : null,
  value.schedule ? effectiveScheduleFingerprint(value.schedule) : null]) : null;
const appStopped = value => value?.controlKnown && !value.faulted && !value.authorizationBlocked && value.stopped;
// Whole-second source precision still uses the original event receipt to order
// a Stop in the same bucket. Re-reading it cannot make a superseded Stop new.
export const ocppLocalStopAfter = (stop, boundary) => time(stop?.at) && time(stop?.receivedAt)
  && (stop.at > boundary || stop.at >= Math.floor(boundary / 1000) * 1000 && stop.receivedAt > boundary);
export const ocppLocalStopInSession = (stop, session) => time(session?.connectedAt) && time(stop?.at)
  && (stop.at > session.connectedAt
    || ocppLocalStopAfter(stop, session.connectedAt) && stop.transactionId === session.transactionId);
// Disappearance is not an instruction. Production snapshots carry the local
// observation revision; injected adapters may supply the observations directly.
const instructionChanged = (before, after) => before.instructionRevision !== undefined && after.instructionRevision !== undefined
  ? before.instructionRevision !== after.instructionRevision
  : after.appControl != null && appFingerprint(before.appControl) !== appFingerprint(after.appControl);
const scheduleIdentity = app => app?.schedule ? effectiveScheduleFingerprint(app.schedule) : hash(null);
const HANDOVER_STEPS = {
  'takeover-pause-prepare': 'Automatic handover could not prepare the planned charging pause.',
  'takeover-pause-install': 'Automatic handover could not install the planned charging pause.',
  'takeover-pause-confirm': 'Automatic handover could not confirm the planned charging pause.',
  'takeover-native-check': 'Automatic handover could not verify the current charger instructions.',
  'takeover-native-handover': 'Automatic handover could not replace the previous charger instructions.',
  'takeover-native-confirm': 'Automatic handover could not confirm that the previous charger instructions were cleared.',
  'takeover-state-save': 'Automatic handover could not save its confirmed ownership.',
};
function handoverFailure(step, error) {
  // Preserve only the operation and code; upstream messages may contain private data.
  return Object.assign(new Error('Native automatic handover failed'), { code: error?.code, handoverStep: step });
}
async function handoverOperation(step, operation) {
  try { return await operation(); }
  catch (error) { throw handoverFailure(step, error); }
}

export function createOcppScheduleAdapter({ request, readSnapshot, isCurrent = () => false,
  scope, clock = Date.now, canControl = () => false, takeoverNative, setStartPermission = () => {}, recordStartAdmission = () => {}, readCurrentSupply,
  readDeviceInfo = () => null, readAllowanceTelemetry = null, requestMeterReadback,
  controlAttempt = () => createControlAttempt(), controlPending = () => null, readStartOutcome = () => null } = {}) {
  if (!scopeValid(scope) || typeof request !== 'function' || typeof readSnapshot !== 'function') throw fail('invalid-ocpp-adapter');
  const adapter = {
    scope, ownershipNamespace: 'ocpp', supportsTakeover: typeof takeoverNative === 'function', controlAttempt,
    capabilities: { scheduling: true, currentControl: false, externalLoadBalancing: true, minimumPauseMs: MIN_PAUSE_MS },
    ...(typeof readCurrentSupply === 'function' ? { readCurrentSupply } : {}),
    ...(typeof requestMeterReadback === 'function' ? { requestMeterReadback(snapshot, { signal, guard = () => false } = {}) {
      return requestMeterReadback({ signal, guard: () => canControl() && guard() && isCurrent(snapshot) });
    } } : {}),
    setStartPermission, recordStartAdmission, controlPending, readStartOutcome,
    deviceInfo: () => readDeviceInfo(),
    async read({ signal, forceAppRefresh = false } = {}) { return snapshotFor(await readSnapshot({ signal, forceAppRefresh }), scope, clock()); },
    async composite(snapshot, until, { signal, guard = () => true, diagnostic = false } = {}) {
      const now = clock(), duration = Math.max(60, Math.ceil((until - now) / 1000));
      if (duration > MAX_PAUSE_MS / 1000 + 60) throw fail('invalid-plan');
      const reply = await request('GetCompositeSchedule', { connectorId: 1, duration, chargingRateUnit: 'A' },
        { signal, guard: () => canControl() && guard() && isCurrent(snapshot), ...(diagnostic ? { diagnosticRead: true } : {}) });
      if (!isCurrent(snapshot) || !guard()) throw fail('control-revoked');
      return normalizeOcppComposite(reply, { now, duration });
    },
    async install(instruction, snapshot, { signal, guard = () => true, beforeWrite = () => {}, takeover = false, attempt } = {}) {
      if (!validInstruction(instruction)) throw fail('invalid-plan');
      const tooShort = () => instruction.purpose === undefined && instruction.startAt - clock() < MIN_PAUSE_MS;
      const unsentPause = () => Object.assign(fail('invalid-plan'), { unsentShortPause: true });
      const allowed = () => canControl() && guard() && isCurrent(snapshot) && snapshot.transactionConfirmed
        && snapshot.transactionId === instruction.transactionId
        && (instruction.purpose === 'session-pause'
          || instruction.startAt - clock() >= (instruction.purpose === 'identification' ? 1000 : MIN_PAUSE_MS));
      if (!allowed()) throw tooShort() ? unsentPause() : fail('control-revoked');
      const before = await adapter.read({ signal });
      if (!allowed()) throw tooShort() ? unsentPause() : fail('control-revoked');
      if (!before.online || !fresh(before.readAt, clock())
        || before.connectionId !== snapshot.connectionId || !before.transactionConfirmed
        || before.transactionId !== instruction.transactionId || before.pluggedIn !== true
        || ['Unavailable', 'Faulted', 'Reserved'].includes(before.connectorStatus)
        || before.appControl?.faulted || before.appControl?.authorizationBlocked
        || instructionChanged(snapshot, before)) throw fail('control-revoked');
      await beforeWrite(before);
      const sendAllowed = () => allowed() && isCurrent(before, { unchangedStatus: true });
      if (!sendAllowed()) throw tooShort() ? unsentPause() : fail('control-revoked');
      // A natural stop while queued cannot become our identity response. This
      // extra guard runs only before send: a successful command is expected to
      // change Charging to SuspendedEVSE before its acknowledgement can arrive.
      let permittedToSend = false;
      const beforeSend = () => {
        const permitted = sendAllowed();
        permittedToSend ||= permitted;
        return permitted;
      };
      let reply;
      try { reply = await request('SetChargingProfile', clone(instruction.payload), { signal, guard: allowed, beforeSend, attempt }); }
      catch (error) {
        if (!permittedToSend && error?.code === 'ocpp-request-revoked' && tooShort()) throw unsentPause();
        throw error;
      }
      if (reply?.status !== 'Accepted') throw fail('profile-rejected');
    },
    async takeover(snapshot, { signal, guard = () => false, beforeWrite = () => {} } = {}) {
      if (typeof takeoverNative !== 'function') throw fail('takeover-unavailable');
      const allowed = () => canControl() && guard() && isCurrent(snapshot, { requireTransaction: false });
      const before = await handoverOperation('takeover-native-check', async () => {
        const value = await adapter.read({ signal });
        if (!allowed() || instructionChanged(snapshot, value)) throw fail('takeover-stale');
        return value;
      });
      const app = await handoverOperation('takeover-native-handover', async () => {
        const value = await takeoverNative({ expectedAppControl: clone(before.appControl), expectedSnapshot: clone(before), signal, canMutate: allowed, beforeWrite });
        if (!allowed()) throw fail('control-revoked');
        return value;
      });
      return handoverOperation('takeover-native-confirm', async () => {
        const after = await adapter.read({ signal });
        if (!allowed() || !after.online || after.connectionId !== snapshot.connectionId
          || ['Unavailable', 'Faulted', 'Reserved'].includes(after.connectorStatus)
          || app?.faulted || app?.authorizationBlocked || appStopped(app)
          || app?.schedule && app.schedule.enabled !== 'none'
          || after.appControl && appFingerprint(after.appControl) !== appFingerprint(app)) throw fail('readback-mismatch');
        return after;
      });
    },
    async clear(instruction, snapshot, { signal, guard = () => true, attempt } = {}) {
      if (!id(instruction?.profileId)) throw fail('invalid-plan');
      const allowed = () => canControl() && guard() && isCurrent(snapshot, { requireTransaction: false });
      if (!allowed()) throw fail('control-revoked');
      const reply = await request('ClearChargingProfile', { id: instruction.profileId }, { signal, guard: allowed, attempt });
      if (!['Accepted', 'Unknown'].includes(reply?.status)) throw fail('profile-rejected');
    },
    normalize(snapshot = {}, { now = clock() } = {}) {
      const available = snapshot.online === true && fresh(snapshot.readAt, now) && time(snapshot.statusAt) && snapshot.statusAt <= now;
      const signal = (value, at = snapshot.statusAt, source = 'easee-ocpp', receivedAt = null) => ({
        value: available && value != null ? value : null, available: available && value != null,
        source, measuredAt: at ?? null, receivedAt });
      const limits = snapshot.limits ?? {}, supply = snapshot.supply ?? {};
      const allowanceTelemetry = readAllowanceTelemetry ? readAllowanceTelemetry() : snapshot.allowanceTelemetry;
      const ceilings = [limits.chargerA, limits.cableA, ...(limits.circuitA ?? [])].filter(value => Number.isFinite(value) && value > 0);
      const allowance = limits.equalizerAvailableA;
      const complete = values => Array.isArray(values) && values.length === 3 && values.every(Number.isFinite);
      // The value uses this snapshot's fixed ceilings and Equalizer phases.
      // Neither a newer connector status nor the live allowance callback is a
      // new observation of those inputs. A combined estimate has no one clock.
      const ceilingInputs = [22, 23, 24, 47, 104].map(id => ({ id,
        measuredAt: snapshot.allowanceTelemetry?.maxCurrentA?.inputs?.find(row => row.id === id)?.measuredAt ?? null }));
      const allowanceInputs = [230, 231, 232].map((id, phase) => ({ id,
        measuredAt: limits.equalizerAvailableAt?.[phase] ?? null }));
      const voltageTimes = supply.observationTimes?.voltage;
      const voltageAvailable = complete(supply.voltageV) && complete(voltageTimes)
        && voltageTimes.every(at => time(at) && at <= now && now - at <= 5 * 60_000);
      const currentTimes = supply.observationTimes?.charger;
      const currentAvailable = complete(supply.chargerCurrentA) && complete(currentTimes)
        && currentTimes.every(at => time(at) && at <= now);
      const currentAt = currentAvailable ? Math.min(...currentTimes) : null;
      const currentInputs = [0, 1, 2].map(phase => ({ measuredAt: currentTimes?.[phase] ?? null }));
      return { ...snapshot, provider: 'easee', providerConnected: available, capabilities: adapter.capabilities,
        connected: signal(snapshot.pluggedIn, snapshot.statusAt, 'easee-ocpp', snapshot.statusReceivedAt ?? null),
        charging: signal(STATUSES.includes(snapshot.connectorStatus) ? snapshot.connectorStatus === 'Charging' : null,
          snapshot.statusAt, 'easee-ocpp', snapshot.statusReceivedAt ?? null),
        powerKw: signal(fresh(snapshot.powerAt, now) ? snapshot.powerKw : null, snapshot.powerAt, 'easee-ocpp', snapshot.powerReceivedAt ?? null),
        currentA: { ...signal(complete(allowance) && ceilings.length ? Math.min(...allowance, ...ceilings) : null,
          null, 'easee-equalizer'), timeBasis: 'derived-observations', inputs: [...ceilingInputs, ...allowanceInputs] },
        availableCurrentA: allowanceTelemetry?.availableCurrentA
          ?? { value: null, available: false, source: 'easee-equalizer', measuredAt: null, receivedAt: null, inputs: [] },
        maxCurrentA: allowanceTelemetry?.maxCurrentA ?? signal(ceilings.length ? Math.min(...ceilings) : null),
        actualCurrentA: { ...signal(currentAvailable ? supply.chargerCurrentA.reduce((sum, value) => sum + value, 0) / 3 : null,
          currentAt), timeBasis: 'derived-observations', inputs: currentInputs },
        phaseCurrentA: { ...signal(currentAvailable ? supply.chargerCurrentA : null, currentAt), inputs: currentInputs },
        voltageV: { ...signal(voltageAvailable ? supply.voltageV.reduce((sum, value) => sum + value, 0) / 3 : null,
          voltageAvailable ? Math.min(...voltageTimes) : null), timeBasis: 'derived-observations',
          inputs: [0, 1, 2].map(phase => ({ measuredAt: voltageTimes?.[phase] ?? null })) },
        phases: { value: 3, available: true, source: 'installation-assumption', assumed: true },
        scheduledStartAt: signal(snapshot.nativeInstruction?.startAt ?? null, snapshot.nativeInstruction?.confirmedAt),
        scheduledEndAt: signal(null), scheduledEndKind: null, scheduleKind: 'ocpp-tx-pause' };
    },
    createController: options => createOcppChargingController({ ...options, adapter }),
  };
  for (const name of ['install', 'clear']) {
    const operation = adapter[name];
    adapter[name] = async (instruction, snapshot, options = {}) => {
      const attempt = options.attempt ?? controlAttempt();
      try { return await operation(instruction, snapshot, { ...options, attempt }); }
      catch (cause) { attempt.fail(cause); throw cause; }
      finally { attempt.finish(); }
    };
  }
  return adapter;
}

export function initialOcppControllerState(scope) {
  if (!scopeValid(scope)) throw fail('invalid-ocpp-adapter');
  return { version: 2, kind: KIND, scope, nextProfileId: randomInt(1, 1_000_000_000), owned: null, pending: null,
    manual: null, appControl: null, delayedReleaseAt: null, lastManualResume: null, pauseWitness: null, execution: null, session: null, released: false, provisional: false, vehicleDisconnect: null, takeoverPending: null, automaticTakeover: null, nativeTakeoverAt: null,
    externalResumeAt: null };
}
function validInstruction(value) {
  if (!fields(value, ['profileId', 'transactionId', 'startAt', 'validFrom', 'payload', 'fingerprint', 'confirmedAt', 'requestedAt', 'pauseRequestedAt',
    'purpose', 'connectedAt', 'identificationId', 'identificationConnectedAt', 'mode']) || !validIdentificationOwnership(value)) return false;
  try {
    const expected = (value.purpose === 'session-pause' ? ocppSessionPauseInstruction : ocppPauseInstruction)({ ...value, now: value.validFrom });
    return value.fingerprint === expected.fingerprint && JSON.stringify(value.payload) === JSON.stringify(expected.payload)
      && (value.confirmedAt === undefined || time(value.confirmedAt)) && (value.requestedAt === undefined || time(value.requestedAt))
      && (value.pauseRequestedAt === undefined || time(value.pauseRequestedAt) && time(value.requestedAt)
        && value.pauseRequestedAt >= value.requestedAt
        && (value.confirmedAt === undefined || value.pauseRequestedAt <= value.confirmedAt));
  } catch { return false; }
}
function executionFor(plan) {
  if (!plan || !Array.isArray(plan.periods) || !plan.periods.length || plan.periods.length > 24) return null;
  const periods = plan.periods.map(row => ({ startAt: row.startAt, endAt: row.endAt }));
  if (periods.some((row, index) => !time(row.startAt)
    || row.endAt !== null && (!time(row.endAt) || row.endAt <= row.startAt)
    || index < periods.length - 1 && row.endAt === null || index > 0 && row.startAt < periods[index - 1].endAt)) return null;
  const planId = plan.id ?? plan.planId ?? null, deadlineAt = plan.deadlineAt ?? null;
  if (planId !== null && !text(planId) || deadlineAt !== null && !time(deadlineAt)) return null;
  return { planId, periods, finalStartAt: periods.at(-1).startAt, deadlineAt };
}
function revisedExecution(plan, prior, now, deadlineRequest, connectedAt) {
  const revision = plan?.priceRevision, next = executionFor(plan);
  const serviceRelease = chargingServiceRelease(plan, now);
  if (!prior || !revision || !next || !next.planId || next.planId === prior.planId
    || revision.previousPlanId !== prior.planId || !time(revision.at) || revision.at > now
    || !serviceRelease && (revision.at < prior.periods[0].startAt || plan.feasible !== true || plan.provisional === true)
    || !Number.isFinite(plan.requiredGridKwh) || plan.requiredGridKwh <= 0
    || !time(next.deadlineAt) || next.deadlineAt <= now
    || !admittedChargingDeadlineRevision(plan, prior.deadlineAt, deadlineRequest, connectedAt)
    || next.periods[0].startAt < revision.at) return null;
  const elapsed = prior.periods.filter(row => row.startAt < revision.at).map(row => ({
    startAt: row.startAt, endAt: Math.min(row.endAt ?? revision.at, revision.at),
  }));
  const periods = [];
  for (const row of [...elapsed, ...next.periods]) {
    const previous = periods.at(-1);
    if (previous?.endAt === row.startAt) previous.endAt = row.endAt;
    else periods.push({ ...row });
  }
  return periods.length <= 24 ? { ...next, periods, finalStartAt: periods.at(-1).startAt } : null;
}
const validExecution = value => value === null || fields(value, ['planId', 'periods', 'finalStartAt', 'deadlineAt'])
  && JSON.stringify(executionFor(value)) === JSON.stringify(value);
function selectExecution(plan, previous, now, deadlineRequest, connectedAt) {
  const priceRevision = revisedExecution(plan, previous, now, deadlineRequest, connectedAt);
  if (plan?.priceRevision && !priceRevision) plan = null;
  const candidate = executionFor(plan);
  let execution = priceRevision ?? (previous && now >= previous.periods[0].startAt ? previous : candidate);
  if (!priceRevision && execution && now >= execution.periods[0].startAt && now < execution.finalStartAt
    && !execution.periods.some(row => row.startAt <= now && now < row.endAt)
    && candidate && candidate.planId !== execution.planId) {
    const remaining = candidate.periods.filter(row => row.endAt === null || row.endAt > now);
    if (remaining.length) {
      const elapsed = execution.periods.filter(row => time(row.endAt) && row.endAt <= now);
      remaining[0] = { ...remaining[0], startAt: Math.max(elapsed.at(-1)?.endAt ?? 0, remaining[0].startAt) };
      execution = { ...candidate, periods: [...elapsed, ...remaining] };
      if (execution.periods.length > 24) throw fail('invalid-plan');
    }
  }
  return { plan, execution, priceRevision };
}
// Only instruction inputs can supersede an in-flight native action. Forecast
// costs, source diagnostics and allocation estimates may change while the same
// execution remains selected; those updates still reach the next reconciliation.
function controlIntent(input, independentStart = false) {
  const plan = independentStart ? null : input.plan, revision = plan?.priceRevision;
  return {
    enabled: input.enabled === true, readyBy: input.readyBy, timezone: input.timezone,
    takeover: input.takeover ?? null, takeoverMode: input.takeoverMode ?? null,
    replan: input.replan === true, controlsRevision: input.controlsRevision ?? null,
    deadlineRequest: input.deadlineRequest ?? null, chargeNow: input.chargeNow ?? null, sessionPause: input.sessionPause ?? null,
    vehicleDisconnect: input.vehicleDisconnect ?? null,
    plan: plan ? { execution: executionFor(plan), startAt: plan.startAt,
      feasible: plan.feasible, provisional: plan.provisional === true,
      inputsUnavailable: chargingPlanInputsUnavailable(plan),
      revision: revision ? { previousPlanId: revision.previousPlanId, at: revision.at,
        deadlineRequest: revision.deadlineRequest ?? null,
        hasDemand: Number.isFinite(plan.requiredGridKwh) && plan.requiredGridKwh > 0 } : null } : null,
  };
}
function immediateFallback(plan, now) {
  const execution = executionFor(plan);
  return plan?.provisional === true && plan.feasible === false && !plan.priceRevision
    && time(plan.startAt) && plan.startAt <= now && execution?.periods.length === 1
    && execution.periods[0].startAt <= now && execution.periods[0].endAt === null;
}
function validState(state, scope) {
  const keys = Object.keys(initialOcppControllerState(scope));
  return fields(state, keys) && keys.filter(key => !['takeoverPending', 'automaticTakeover', 'nativeTakeoverAt', 'externalResumeAt'].includes(key)).every(key => Object.hasOwn(state, key)) && state.version === 2 && state.kind === KIND && state.scope === scope
    && id(state.nextProfileId) && typeof state.released === 'boolean' && typeof state.provisional === 'boolean'
    && (state.owned === null || validInstruction(state.owned) && state.owned.profileId < state.nextProfileId)
    && (state.pending === null || fields(state.pending, ['action', 'instruction', 'attempts', 'nextAttemptAt', 'accepted', 'execution'])
      && ['install', 'clear'].includes(state.pending.action) && validInstruction(state.pending.instruction) && state.pending.instruction.profileId < state.nextProfileId
      && Number.isInteger(state.pending.attempts) && state.pending.attempts >= 0 && state.pending.attempts <= MAX_ATTEMPTS
      && time(state.pending.nextAttemptAt) && typeof state.pending.accepted === 'boolean' && validExecution(state.pending.execution))
    && (state.manual === null || fields(state.manual, ['id', 'kind', 'at', 'transactionId', 'resumeAt', 'cycleEndsAt', 'localStop']) && text(state.manual.id)
      && ['stop', 'release', 'window', 'schedule'].includes(state.manual.kind) && time(state.manual.at)
      && (state.manual.localStop === undefined || state.manual.kind === 'stop' && validLocalStop(state.manual.localStop)
        && state.manual.at === state.manual.localStop.at)
      && (state.manual.transactionId === null || id(state.manual.transactionId))
      && (state.manual.resumeAt === null || time(state.manual.resumeAt)) && time(state.manual.cycleEndsAt))
    && (state.appControl === null || validAppControl(state.appControl))
    && (state.nativeTakeoverAt == null || time(state.nativeTakeoverAt))
    && (state.externalResumeAt == null || time(state.externalResumeAt)
      && time(state.session?.connectedAt) && state.externalResumeAt >= state.session.connectedAt)
    && (state.automaticTakeover == null || fields(state.automaticTakeover, ['connectedAt', 'fingerprint'])
      && time(state.automaticTakeover.connectedAt)
      && (state.automaticTakeover.fingerprint === null || scopeValid(state.automaticTakeover.fingerprint)))
    && (state.takeoverPending == null || fields(state.takeoverPending, ['connectedAt', 'requestedAt', 'beforeSchedule', 'afterSchedule', 'enabledAt', 'stopAt', 'local'])
      && (state.takeoverPending.local === undefined || typeof state.takeoverPending.local === 'boolean')
      && (state.takeoverPending.connectedAt === null || time(state.takeoverPending.connectedAt)) && time(state.takeoverPending.requestedAt)
      && scopeValid(state.takeoverPending.beforeSchedule) && scopeValid(state.takeoverPending.afterSchedule)
      && [state.takeoverPending.enabledAt, state.takeoverPending.stopAt].every(at => at === null || time(at)))
    && (state.delayedReleaseAt === null || time(state.delayedReleaseAt))
    && (state.lastManualResume === null || fields(state.lastManualResume, ['at', 'deadlineAt', 'reason'])
      && time(state.lastManualResume.at) && time(state.lastManualResume.deadlineAt) && ['explicit', 'window-end'].includes(state.lastManualResume.reason))
    && (state.pauseWitness === null || fields(state.pauseWitness, ['profileId', 'transactionId', 'connectionId', 'at'])
      && id(state.pauseWitness.profileId) && id(state.pauseWitness.transactionId) && text(state.pauseWitness.connectionId) && time(state.pauseWitness.at)
      && state.pauseWitness.profileId === state.owned?.profileId && state.pauseWitness.transactionId === state.owned.transactionId)
    && (state.session === null || fields(state.session, ['transactionId', 'connected', 'connectedAt', 'lastDisconnectedAt'])
      && (state.session.transactionId === null || id(state.session.transactionId)) && [true, false, null].includes(state.session.connected)
      && (state.session.connectedAt === null || time(state.session.connectedAt)) && (state.session.lastDisconnectedAt === null || time(state.session.lastDisconnectedAt)))
    && validExecution(state.execution)
    && (state.vehicleDisconnect === null || fields(state.vehicleDisconnect, ['source', 'readingId', 'endedConnectedAt', 'measuredAt', 'receivedAt', 'awaitingConnection', 'admittedAt'])
      && ['easee-stream', 'bmw-cardata'].includes(state.vehicleDisconnect.source) && text(state.vehicleDisconnect.readingId)
      && [state.vehicleDisconnect.endedConnectedAt, state.vehicleDisconnect.measuredAt, state.vehicleDisconnect.receivedAt].every(time)
      && validateAdmittedSourceTime({ sourceTime: state.vehicleDisconnect.measuredAt, receivedAt: state.vehicleDisconnect.receivedAt, admittedAt: state.vehicleDisconnect.admittedAt })
      && typeof state.vehicleDisconnect.awaitingConnection === 'boolean');
}

const REASONS = {
  'read-failed': 'The native charger state is unavailable.', 'composite-unavailable': 'The charger did not provide a usable native schedule envelope.',
  'profile-rejected': 'The charger rejected the native profile command.', 'control-revoked': 'Native charging authority or the connection changed.',
  'invalid-plan': 'The proposed native charging pause is not valid.', 'retry-limit': 'The native command remains unconfirmed after three attempts. It is tried again every 10 minutes.',
  'command-failed': 'The native charger command is unconfirmed.', 'storage-failed': 'Charging intent could not be saved.',
  'readback-failed': 'The charger confirmation could not be read.',
  'readback-mismatch': 'The charger readback did not match the requested instruction.',
  'ocpp-request-timeout': 'The local charger did not reply before the command timeout; its outcome is unknown.',
  'ocpp-request-aborted': 'The local charger command was cancelled; an already sent command may still take effect.',
  'ocpp-request-failed': 'The local charger returned a protocol error for the command.',
  'ocpp-request-revoked': 'The local charger command lost its control permission or current connection.',
  'ocpp-disconnected': 'The local charger connection closed before confirmation.',
  'ocpp-reconfigured': 'The local charger connection was reconfigured before confirmation.',
  'ocpp-unavailable': 'The local charger connection is unavailable for commands.',
  'ocpp-queue-full': 'The local charger command queue is full.',
  'takeover-stale': 'The charger instruction changed. Review its current status before using automatic again.',
  'takeover-unavailable': 'The charger connection cannot currently confirm automatic handover.',
  'takeover-unconfirmed': 'Automatic control is unconfirmed. Review the charger status before retrying with the “Use automatic” button in Charging controls.',
  'resume-current-limit': 'The charger has a separate current limit that cannot safely be preserved while clearing its pause.',
  'unsupported-schedule': 'This charger schedule cannot yet be disabled through the supported API.',
  'transaction-unconfirmed': 'Automatic handover is waiting for a confirmed charger transaction so its planned pause can be preserved.',
  'status-stale': 'Waiting for charger connection status newer than the saved session evidence.',
};

export function validateOcppChargingOwnershipState(state, scope = state?.scope) {
  if (state != null && (!scopeValid(scope) || !validState(state, scope)))
    throw Error('Unsupported native charging ownership; start a fresh development database');
}

/** Current transaction only; no cloud schedule is presented as native readback. */
export function createOcppChargingController({ adapter, initialState = null, saveState = () => {}, clock = Date.now,
  canControl = () => false, hasAuthority = canControl, getPlan, getIdentification, getStartRecoveryContext, getDeadlineRequest,
  identificationAdmissionPending = () => false } = {}) {
  if (!adapter || !scopeValid(adapter.scope)) throw fail('invalid-ocpp-adapter');
  validateOcppChargingOwnershipState(initialState, adapter.scope);
  let state = initialState ? clone(initialState) : initialOcppControllerState(adapter.scope);
  let snapshot = null, desired = { enabled: false, plan: null, readyBy: '06:00', timezone: TIME_ZONE }, closed = false, generation = 0, queue = Promise.resolve(), abort = null;
  let phase = 'off', reason = 'Automatic charging is off.', errorCode = null, reasonCode = null, ownsInstruction = false, pauseConfirmed = false, handoverConfirmed = true;
  let planningRevision = null, identification = null;
  let planningWait = null;
  let meterSample = null, nextMeterSampleAt = 0;
  function cancelMeterSample() { meterSample?.abort(); meterSample = null; }
  function sampleIdentification(current, signal) {
    const deadline = identification?.phase === 'pausing' ? identification.pauseUntil
      : identification?.mode === 'probe' ? identification.probeUntil : null;
    const now = clock();
    if (!adapter.requestMeterReadback || !time(deadline) || now >= deadline || now < nextMeterSampleAt
      || meterSample || !canWrite(current)) return;
    const request = new AbortController(), evidence = snapshot;
    meterSample = request; nextMeterSampleAt = now + 2000;
    const timer = setTimeout(() => request.abort(), deadline - now); timer.unref();
    // Use existing identification reconciliations, not another polling loop.
    // The acknowledgement never establishes power or renews a source clock.
    void Promise.resolve().then(() => adapter.requestMeterReadback(evidence, {
      signal: AbortSignal.any([signal, request.signal]),
      guard: () => canWrite(current) && !request.signal.aborted && clock() < deadline,
    })).catch(() => {}).finally(() => {
      clearTimeout(timer);
      if (meterSample === request) meterSample = null;
    });
  }
  let takeoverState = null, takeoverAttempt = null;
  // Losing a supplementary schedule read is not a new instruction. Preserve
  // its observed comparison baseline without marking that schedule fresh.
  const takeoverAppControl = () => snapshot?.appControl && snapshot.appControl.schedule === null && state.appControl?.schedule
    ? { ...snapshot.appControl, schedule: state.appControl.schedule } : snapshot?.appControl;
  const takeoverToken = () => snapshot ? hash([adapter.scope, snapshot.connectionId, snapshot.transactionId,
    snapshot.connectorStatus, snapshot.statusAt, state.session?.connectedAt, appFingerprint(takeoverAppControl())]) : null;
  const takeoverStatus = () => {
    const app = snapshot?.appControl;
    const supported = app?.schedule == null || easeeScheduleTakeoverSupported(app.schedule);
    const available = !closed && adapter.supportsTakeover && snapshot?.online
      && fresh(snapshot.readAt, clock())
      && (typeof snapshot.pluggedIn === 'boolean' || snapshot.connectorStatus === 'Unavailable'
        && time(state.session?.connectedAt) && !state.vehicleDisconnect?.awaitingConnection)
      && !['Faulted', 'Reserved'].includes(snapshot.connectorStatus)
      && !app?.faulted && !app?.authorizationBlocked && supported;
    return { available: Boolean(available), token: available ? takeoverToken() : null,
      reason: takeoverState === 'blocked' ? reason : available ? null : app?.schedule && !supported
        ? REASONS['unsupported-schedule'] : 'Fresh charger state and control access are required to use automatic.',
      ...(takeoverState ? { state: takeoverState, attemptToken: takeoverAttempt } : {}) };
  };
  const chargeNowActive = () => Number.isSafeInteger(desired.chargeNow?.connectedAt)
    && desired.chargeNow.connectedAt === state.session?.connectedAt && snapshot?.pluggedIn === true
    && !state.vehicleDisconnect?.awaitingConnection;
  const scopedSessionPause = () => time(desired.sessionPause?.connectedAt) && time(desired.sessionPause?.requestedAt)
    && desired.sessionPause.connectedAt <= desired.sessionPause.requestedAt && desired.sessionPause.requestedAt <= clock()
    && desired.sessionPause.connectedAt === state.session?.connectedAt && snapshot?.pluggedIn === true
    && !state.vehicleDisconnect?.awaitingConnection;
  const sessionPauseSupersededAt = () => scopedSessionPause() && time(state.externalResumeAt)
    && state.externalResumeAt > desired.sessionPause.requestedAt ? state.externalResumeAt : null;
  const sessionPauseActive = () => scopedSessionPause() && sessionPauseSupersededAt() === null;
  const controlRequested = () => desired.enabled === true || chargeNowActive() || identification !== null || sessionPauseActive();
  const status = () => {
    const now = clock();
    const currentOwnership = Boolean(ownsInstruction && !closed && snapshot?.online && fresh(snapshot.readAt, now)
      && snapshot.transactionConfirmed && snapshot.transactionId === state.owned?.transactionId && instructionActive(state.owned, now));
    const pauseAvailable = !closed && snapshot?.online && fresh(snapshot.readAt, now)
      && snapshot.pluggedIn === true && time(state.session?.connectedAt) && !state.vehicleDisconnect?.awaitingConnection
      && !['Unavailable', 'Faulted', 'Reserved'].includes(snapshot.connectorStatus)
      && !snapshot.appControl?.faulted && !snapshot.appControl?.authorizationBlocked;
    const sessionPaused = sessionPauseActive();
    const sessionPauseConfirmed = sessionPaused && currentOwnership && state.owned?.purpose === 'session-pause'
      && state.owned.connectedAt === desired.sessionPause.connectedAt && state.owned.requestedAt >= desired.sessionPause.requestedAt
      && pauseConfirmed && fresh(snapshot.powerAt, now);
    // Fresh stopping evidence can arrive before its witness save completes.
    // Keep the public phase aligned with that independently confirmed Pause;
    // this projection neither completes the save nor grants a command lease.
    const confirmedPausePhase = phase === 'pause-unconfirmed' && sessionPauseConfirmed
      && !state.pending && !errorCode;
    const nativeSchedule = snapshot && staleAppControl() ? state.appControl?.schedule
      : snapshot?.appControl?.schedule ?? state.appControl?.schedule;
    return { ...clone(state), phase: confirmedPausePhase ? 'paused' : phase,
      reason: confirmedPausePhase ? 'Paused until unplugging. Charge now or Use automatic can resume charging.' : reason,
      errorCode, reasonCode, enabled: desired.enabled === true,
      chargeNowFailure: errorCode === 'charger-start-unconfirmed' && chargeNowActive()
        ? { requestedAt: desired.chargeNow.requestedAt, reason: 'startup-retries-exhausted' } : null,
      ownsInstruction: currentOwnership, pauseConfirmed: currentOwnership && pauseConfirmed && fresh(snapshot.powerAt, now),
      handoverConfirmed, planningRevision, takeover: takeoverStatus(),
      takeoverRequired: Boolean(['stop', 'schedule', 'window'].includes(state.manual?.kind)
        || snapshot && nativeStopped() || nativeSchedule && nativeSchedule.enabled !== 'none'),
      identification: identification ? clone(identification) : null,
      sessionPause: { available: Boolean(pauseAvailable), reason: pauseAvailable ? null : 'Fresh connected charger state and control access are required to pause charging.',
        requestedAt: scopedSessionPause() ? desired.sessionPause.requestedAt : null, active: sessionPaused,
        confirmed: sessionPauseConfirmed, supersededAt: sessionPauseSupersededAt() },
      externalStopAt: state.manual?.kind === 'stop' ? state.manual.at : snapshot && nativeStopped()
        ? Math.max(snapshot?.appControl?.stopAt ?? -1, state.appControl?.stopAt ?? -1) : null,
      externalStop: state.manual?.kind === 'stop' && state.manual.localStop ? clone(state.manual.localStop) : null,
      snapshot: snapshot ? { ...clone(snapshot), nativeInstruction: currentOwnership ? clone(state.owned) : null } : null };
  };
  const display = (next, message, code = null, step = null) => { phase = next; reason = message; errorCode = code; reasonCode = step; return status(); };
  async function commit(changes, attempt) {
    if (closed) throw fail('control-revoked');
    const next = { ...state, ...changes };
    try { await saveState(clone(next)); } catch (cause) { attempt?.fail(cause); throw fail('storage-failed'); }
    state = next;
  }
  async function prepareCommand(changes) {
    const attempt = adapter.controlAttempt?.() ?? createControlAttempt();
    try { await commit(changes, attempt); return attempt; }
    catch (cause) { attempt.finish(); throw cause; }
  }
  const canWrite = current => !closed && current === generation && canControl();
  function retainExecution(plan) {
    const now = clock();
    if (continuingChargingServiceRelease(plan, now, state)) return { ...plan, priceRevision: undefined };
    const unadmittedShortfall = chargingModeledShortfall(plan)
      && !revisedExecution(plan, state.execution, now, desired.deadlineRequest, state.session?.connectedAt);
    if (!unadmittedShortfall && (!chargingPlanInputsUnavailable(plan) || state.provisional)) return plan;
    // Both native Start permission and profile reconciliation use this plan.
    // A risk assessment of the accepted periods cannot authorize a release.
    const pending = state.pending?.action === 'install' ? state.pending : null;
    if (pending && !['identification', 'session-pause'].includes(pending.instruction.purpose)
      && pending.instruction.transactionId === state.session?.transactionId
      && pending.instruction.requestedAt >= state.session.connectedAt)
      return { ...clone(pending.execution), startAt: pending.instruction.startAt };
    if (state.execution && !state.provisional) return { ...clone(state.execution), startAt: state.execution.periods[0].startAt };
    const owned = state.owned;
    if (owned && !['identification', 'session-pause'].includes(owned.purpose) && owned.transactionId === state.session?.transactionId
      && owned.requestedAt >= state.session.connectedAt)
      return { startAt: owned.startAt };
    return plan;
  }
  async function readPlan(signal, options) {
    let onAbort;
    const revoked = new Promise((_resolve, reject) => {
      onAbort = () => reject(fail('control-revoked'));
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    const waiting = { cancel: onAbort };
    planningWait = waiting;
    // The shared economic worker may still serve another charger. Release this
    // obsolete controller wait immediately, without granting its late result
    // authority or holding the next scoped physical duty behind that worker.
    try { return await Promise.race([getPlan(clone(snapshot), options), revoked]); }
    finally {
      signal.removeEventListener('abort', onAbort);
      if (planningWait === waiting) planningWait = null;
    }
  }
  let admittedStartIntent = null;
  let admittedStartContext = null;
  const waitForIdentificationAdmission = () => Boolean(identification && identification.phase !== 'pausing'
    && (identification.mode !== 'probe' || clock() < identification.probeUntil) && identificationAdmissionPending());
  function permitStart(plan, current) {
    // Reconcile the newly observed identification/native state synchronously.
    // A routine read may retain permission while waiting, but a completed
    // decision that calls for a pause must withdraw it before any awaited work.
    const record = (allowed, reason) => adapter.recordStartAdmission?.({ checkedAt: clock(), allowed, reason });
    const revoke = reason => { admittedStartIntent = admittedStartContext = null; record(false, reason); adapter.setStartPermission?.(null, { reason }); return false; };
    const now = clock(), app = snapshot?.appControl;
    if (closed || current !== generation) return revoke('controller-superseded');
    if (!hasAuthority()) return revoke('controller-authority-unavailable');
    if (!snapshot?.online || snapshot.pluggedIn !== true || !fresh(snapshot.readAt, now)
      || ['Unavailable', 'Faulted', 'Reserved'].includes(snapshot.connectorStatus)) return revoke('charger-unavailable');
    if (app?.faulted || app?.authorizationBlocked) return revoke('native-restriction');
    if (sessionPauseActive() || nativeStopped() || state.takeoverPending || state.automaticTakeover
      || state.manual && state.manual.kind !== 'release') return revoke('independent-instruction');
    const selected = selectExecution(plan, state.execution, now, desired.deadlineRequest, state.session?.connectedAt);
    const periods = selected.execution?.periods ?? [];
    const active = periods.find(period => period.startAt <= now && (period.endAt === null || period.endAt > now));
    const identifying = identification && identification.phase !== 'pausing'
      && (identification.mode !== 'probe' || now < identification.probeUntil);
    if (identification && !identifying) return revoke('identification-ended');
    const openRelease = state.released && !state.provisional && !selected.priceRevision
      || selected.plan?.provisional === true || selected.plan?.feasible === false
      || !selected.execution && time(selected.plan?.startAt) && selected.plan.startAt <= now;
    if (desired.enabled && !state.manual && !chargeNowActive() && !identifying && !active && !openRelease) return revoke('waiting-for-economic-period');
    // Keep only the previous lease while unrelated input persistence is pending.
    // Its dynamic guard still denies Start, and this path cannot extend expiry.
    if (!canWrite(current) || waitForIdentificationAdmission()) { record(false, 'input-admission-pending'); return true; }
    const until = Math.min(now + MAX_AGE_MS,
      desired.enabled && !state.manual && !chargeNowActive() && !identifying ? active?.endAt ?? Infinity : Infinity,
      identifying && identification.mode === 'probe' ? identification.probeUntil : Infinity);
    const retry = getStartRecoveryContext?.();
    const retryId = retry?.connectedAt === state.session.connectedAt && text(retry.id) && retry.id.length <= 128
      ? retry.id : null;
    const retryCurrent = () => {
      const next = getStartRecoveryContext?.();
      return next?.id === retryId && next?.connectedAt === state.session.connectedAt;
    };
    record(true, 'controller-admitted');
    admittedStartContext = { connectedAt: state.session.connectedAt,
      key: hash([state.session.connectedAt, state.nativeTakeoverAt, desired.chargeNow?.requestedAt, identification?.id ?? retryId ?? undefined]),
      initializeNativeTag: chargeNowActive() && desired.chargeNow.initializeNativeTag === true };
    adapter.setStartPermission?.(snapshot, { until,
      pending: () => hasAuthority() && (!canControl() || waitForIdentificationAdmission()),
      guard: () => canWrite(current) && !waitForIdentificationAdmission() && (!retryId || retryCurrent()),
      recovery: admittedStartContext });
    // Session admission and getPlan may have published a new request/plan since
    // update began. The runtime owns that request; record its actual admitted
    // value so publication cannot revoke the Start just reviewed here.
    const reviewed = { ...desired, plan,
      deadlineRequest: typeof getDeadlineRequest === 'function' ? getDeadlineRequest() : desired.deadlineRequest };
    admittedStartIntent = !snapshot.transactionConfirmed && !state.owned && !state.pending
      ? clone({ reviewed: controlIntent(reviewed),
        fallback: immediateFallback(plan, now) ? controlIntent(reviewed, true) : null }) : null;
    return true;
  }
  function observePause() {
    ownsInstruction = ownsInstruction && snapshot.online && fresh(snapshot.readAt, clock()) && snapshot.transactionConfirmed
      && snapshot.transactionId === state.owned?.transactionId && instructionActive(state.owned, clock());
    pauseConfirmed = ownsInstruction && snapshot.connectorStatus === 'SuspendedEVSE'
      && pausePowerEvidence() && snapshot.powerKw === 0;
  }
  function pausePowerEvidence() {
    // Replacing an ordinary zero profile while the charger is already stopped
    // does not cause another physical transition. Its accepted composite and
    // fresh zero measured during that suspension confirm the continuing pause.
    // A write made while Charging, and every identity test, still need a power
    // sample after the command; existing zero cannot prove a causal stop.
    return fresh(snapshot.powerAt, clock()) && (snapshot.powerAt >= state.owned?.requestedAt
      || state.owned?.purpose !== 'identification' && state.owned?.pauseRequestedAt === undefined
        && snapshot.powerAt >= snapshot.statusAt);
  }
  function missingPauseEvidence() {
    const missing = [];
    if (snapshot.connectorStatus !== 'SuspendedEVSE') missing.push('charger status confirming that charging is withheld');
    if (!pausePowerEvidence())
      missing.push('a new power reading after the pause');
    else if (snapshot.powerKw !== 0) missing.push('a zero-power reading');
    return `Charging pause scheduled; physical stop not yet confirmed. Waiting for ${missing.join(' and ') || 'charger confirmation'}.`;
  }
  const staleAppControl = () => snapshot.appControl?.controlKnown && state.appControl?.controlKnown
    && ((snapshot.appControl.enabledAt ?? -1) < (state.appControl.enabledAt ?? -1)
      || (snapshot.appControl.stopAt ?? -1) < (state.appControl.stopAt ?? -1));
  const instructionBoundary = () => state.nativeTakeoverAt ?? -1;
  const laterStop = app => appStopped(app) && Math.max(app.enabledAt ?? -1, app.stopAt ?? -1) > instructionBoundary();
  const nativeStopped = () => laterStop(snapshot.appControl)
    || laterStop(state.appControl) && (!snapshot.appControl?.controlKnown || staleAppControl());
  async function observeAppControl(current, signal) {
    const now = clock(), app = snapshot.appControl, prior = state.appControl;
    const changes = {};
    const manual = (kind, evidence, resumeAt = null, at = now) => {
      changes.manual = { id: hash([kind, evidence, at, state.session?.connectedAt]), kind, at,
        transactionId: snapshot.transactionId, resumeAt, cycleEndsAt: resolveChargingDeadline(at, desired.readyBy, desired.timezone) };
      changes.execution = null; changes.released = kind === 'release'; changes.provisional = false;
    };
    const localStop = snapshot.nativeStop;
    if (localStop && ocppLocalStopInSession(localStop, state.session) && ocppLocalStopAfter(localStop, instructionBoundary())
      && !isDeepStrictEqual(localStop, state.manual?.localStop)
      && (!state.manual || ocppLocalStopAfter(localStop, state.manual.at))) {
      manual('stop', ['ocpp', localStop.transactionId, localStop.at, localStop.reason], null, localStop.at);
      changes.manual.localStop = clone(localStop);
    }
    if (app && fresh(app.readAt, now)) {
      const scheduleChanged = app.schedule && (!prior || app.readAt >= prior.readAt) && (!prior?.schedule
        || effectiveScheduleFingerprint(app.schedule) !== effectiveScheduleFingerprint(prior.schedule));
      // The first cloud schedule establishes a baseline. Its receipt time does
      // not establish an external edit after local ownership was acquired.
      if (scheduleChanged && prior?.schedule && app.schedule.enabled !== 'none') {
        const window = manualScheduleWindow(app.schedule, now);
        manual(window ? 'window' : 'schedule', effectiveScheduleFingerprint(app.schedule), window?.resumeAt ?? null);
      } else if (scheduleChanged && prior?.schedule && prior.schedule.enabled !== 'none'
        && !(time(state.delayedReleaseAt) && now >= state.delayedReleaseAt)) {
        manual('release', effectiveScheduleFingerprint(app.schedule));
      }
      if (scheduleChanged) changes.delayedReleaseAt = app.schedule.enabled === 'delayed'
        ? nextLocalOccurrence(app.schedule.delayed.startTime, app.schedule.delayed.timezone, now) : null;
      if (app.controlKnown && !app.faulted && !app.authorizationBlocked && !staleAppControl()) {
        const enabledChanged = prior?.controlKnown && app.enabled !== prior.enabled && app.enabledAt > Math.max(prior.enabledAt ?? -1, instructionBoundary());
        const stopChanged = prior?.controlKnown && app.stopped !== prior.stopped && app.stopAt > Math.max(prior.stopAt ?? -1, instructionBoundary());
        if (app.stopped && (enabledChanged || stopChanged)) manual('stop', [app.enabledAt, app.stopAt], null,
          Math.max(app.enabledAt ?? -1, app.stopAt ?? -1));
        else if (!app.stopped && (enabledChanged && app.enabled === true || stopChanged && prior.stopped)
          && Math.max(app.enabledAt ?? -1, app.stopAt ?? -1) > (localStop?.receivedAt ?? -1)) {
          const resumedAt = Math.max(app.enabledAt ?? -1, app.stopAt ?? -1);
          // An unresolved own handover can produce this same native edge. Its
          // uncertain acknowledgement is not an external Resume instruction.
          if (!state.takeoverPending && time(state.session?.connectedAt) && resumedAt >= state.session.connectedAt)
            changes.externalResumeAt = resumedAt;
          if (!['window', 'schedule'].includes(changes.manual?.kind)) manual('release', [app.enabledAt, app.stopAt], null,
            resumedAt);
        }
      }
      // Schedule reads and source-timed control observations can fail separately.
      // Keep each comparison baseline without turning an older/absent control
      // observation into a fresh live restriction or a repeated schedule change.
      const controlAdvanced = !prior || (app.enabledAt ?? -1) >= (prior.enabledAt ?? -1)
        && (app.stopAt ?? -1) >= (prior.stopAt ?? -1);
      changes.appControl = { ...(controlAdvanced ? app : prior), readAt: app.readAt,
        schedule: app.schedule && (!prior || app.readAt >= prior.readAt) ? app.schedule : prior?.schedule ?? null };
    }
    const witness = state.pauseWitness;
    // Charging can be transient while our zero profile remains effective, or
    // result from an uncertain own command. Neither identifies a newer release.
    // Independent Stop and schedule changes above retain their own authority.
    if (!changes.manual && !state.manual && !state.pending && witness && state.owned?.profileId === witness.profileId
      && snapshot.transactionConfirmed && snapshot.transactionId === witness.transactionId
      && snapshot.connectionId === witness.connectionId && now < state.owned.startAt
      && snapshot.connectorStatus === 'Charging' && snapshot.statusAt > witness.at && fresh(snapshot.statusAt, now)) {
      const owned = state.owned, charging = snapshot;
      const currentRelease = () => canWrite(current) && !state.pending && state.owned === owned
        && state.pauseWitness === witness && clock() < owned.startAt && fresh(charging.statusAt, clock());
      const composite = await adapter.composite(charging, owned.startAt + 60_000, { signal, guard: currentRelease });
      snapshot = await adapter.read({ signal });
      if (!currentRelease() || !snapshot.online || !fresh(snapshot.readAt, clock()) || !snapshot.transactionConfirmed
        || snapshot.connectionId !== charging.connectionId || snapshot.transactionId !== charging.transactionId
        || snapshot.connectorStatus !== charging.connectorStatus || snapshot.statusAt !== charging.statusAt
        || instructionChanged(charging, snapshot) || !isDeepStrictEqual(snapshot.nativeStop, charging.nativeStop))
        throw fail('control-revoked');
      if (!coversZero(composite, Math.max(clock(), composite.startAt), owned.startAt))
        // Qualification receipt must not outrank a later source-timed Stop.
        manual('release', ['native-charging', charging.statusAt, witness.profileId], null, charging.statusAt);
    }
    if (Object.keys(changes).length) await commit(changes);
  }
  async function refreshIdentification() {
    if (sessionPauseActive()) { identification = null; return; }
    const next = typeof getIdentification === 'function' ? await getIdentification(clone(snapshot)) : null, now = clock();
    // Pending evidence can temporarily remove the runtime's next action. Keep
    // only the existing scoped request; it cannot acquire a new probe or budget.
    if (next === null && waitForIdentificationAdmission()) return;
    if (next != null && (!fields(next, ['id', 'connectedAt', 'phase', 'pauseUntil', 'mode', 'probeUntil', 'returnStartAt'])
      || !text(next.id) || next.id.length > 128 || !time(next.connectedAt) || next.connectedAt > now
      || !['waiting', 'charging', 'pausing'].includes(next.phase)
      || next.phase === 'pausing' && (!time(next.pauseUntil) || next.pauseUntil - now > MAX_IDENTIFICATION_PAUSE_MS)
      || next.phase !== 'pausing' && next.pauseUntil !== undefined
      || next.mode !== undefined && !['normal', 'probe'].includes(next.mode)
      || next.mode === 'probe' && (!time(next.probeUntil) || !time(next.returnStartAt) || next.probeUntil >= next.returnStartAt
        || next.probeUntil - now > 5 * 60_000 || next.returnStartAt - now > MAX_PAUSE_MS)
      || next.mode !== 'probe' && ['probeUntil', 'returnStartAt'].some(key => next[key] !== undefined))) throw fail('invalid-plan');
    identification = next && next.connectedAt === state.session?.connectedAt && snapshot.pluggedIn === true
      && !state.vehicleDisconnect?.awaitingConnection && (next.phase !== 'pausing' || next.pauseUntil > now)
      ? clone(next) : null;
  }
  async function clearInstruction(instruction, current, signal) {
    const attempt = adapter.controlAttempt?.() ?? createControlAttempt();
    try {
    if (!state.pending || state.pending.action !== 'clear' || state.pending.instruction.fingerprint !== instruction.fingerprint)
      await commit({ pending: { action: 'clear', instruction, execution: null, attempts: 0, nextAttemptAt: 0, accepted: false } }, attempt);
    return await dispatch(current, signal, attempt);
    } finally { attempt.finish(); }
  }
  async function dispatch(current, signal, attempt = adapter.controlAttempt?.() ?? createControlAttempt()) {
    try {
    let pending = state.pending;
    if (!pending || !canWrite(current) || pending.action === 'clear' && waitForIdentificationAdmission()) throw fail('control-revoked');
    if (pending.nextAttemptAt > clock()) {
      if (!pending.accepted && pending.attempts >= MAX_ATTEMPTS) throw fail('retry-limit');
      return false;
    }
    if (!pending.accepted) {
      const attempts = Math.min(MAX_ATTEMPTS, pending.attempts + 1);
      await commit({ pending: { ...pending, attempts, nextAttemptAt: clock() + RETRY_DELAYS_MS[attempts - 1] } }, attempt);
      if (!canWrite(current)) throw fail('control-revoked');
      const options = { signal, attempt, guard: () => canWrite(current)
        && (pending.action !== 'clear' || !waitForIdentificationAdmission())
        && (pending.action !== 'clear' || identification?.mode !== 'probe' || state.manual || snapshot.pluggedIn !== true
          || identification.phase === 'pausing' || clock() < identification.probeUntil) };
      const install = () => adapter.install(pending.instruction, snapshot, { ...options,
        takeover: takeoverState === 'pending',
        beforeWrite: async before => {
          if (!canWrite(current)) throw fail('control-revoked');
          const { pauseRequestedAt: _priorWitness, ...instruction } = state.pending.instruction;
          // Installation intent exists even when already stopped. Only a fresh
          // guarded Charging observation may witness a causal identity pause.
          // Retry from a stopped state drops the earlier uncertain witness.
          await commit({ pending: { ...state.pending, instruction: { ...instruction,
            ...(before.connectorStatus === 'Charging' ? { pauseRequestedAt: clock() } : {}) } } }, attempt);
        } });
      if (pending.action === 'install') await (takeoverState === 'pending'
        ? handoverOperation('takeover-pause-install', install) : install());
      else await adapter.clear(pending.instruction, snapshot, options);
      if (!canWrite(current)) throw fail('control-revoked');
      await commit({ pending: { ...state.pending, accepted: true, nextAttemptAt: 0 } });
      pending = state.pending;
    }
    if (pending.action === 'clear') {
      // Accepted/Unknown addresses this exact ID. Another zero profile may still
      // restrict charging; clearing ours does not assert an unrestricted car.
      await commit({ owned: null, pending: null, pauseWitness: null }); ownsInstruction = pauseConfirmed = false; return true;
    }
    if (!instructionActive(pending.instruction, clock())) { await commit({ owned: null, pending: null, pauseWitness: null }); return true; }
    try {
      const until = verificationUntil(pending.instruction, clock());
      const composite = await adapter.composite(snapshot, until + 60_000, { signal, guard: () => canWrite(current) });
      if (!coversZero(composite, Math.max(clock(), composite.startAt), until)) throw fail('readback-mismatch');
    } catch (error) {
      throw takeoverState === 'pending' ? handoverFailure('takeover-pause-confirm', error) : error;
    }
    await commit({ owned: { ...pending.instruction, confirmedAt: clock() }, execution: pending.execution, released: false, provisional: false, pending: null, pauseWitness: null }); ownsInstruction = true;
    return true;
    } catch (cause) { attempt.fail(cause); throw cause; }
    finally { attempt.finish(); }
  }
  async function takeOver(current, token, signal) {
    takeoverState = 'blocked'; takeoverAttempt = token;
    if (!token || token !== takeoverToken()) throw fail('takeover-stale');
    if (!canWrite(current) || !takeoverStatus().available || !desired.enabled && !chargeNowActive()) throw fail('takeover-unavailable');
    const plan = snapshot.pluggedIn === true
      ? chargeNowActive() ? { startAt: clock() }
        : typeof getPlan === 'function' ? await readPlan(signal, { takeover: true }) : desired.plan : null;
    if (snapshot.pluggedIn === true && (!plan || !time(plan.startAt))) throw fail('invalid-plan');
    const now = clock(), periods = plan?.periods;
    const active = periods?.some(period => period.startAt <= now && (period.endAt === null || period.endAt > now));
    const startAt = periods && !active ? periods.find(period => period.startAt > now)?.startAt ?? plan.startAt : plan?.startAt;
    takeoverState = 'pending';
    if (startAt > now) {
      if (!snapshot.transactionConfirmed || snapshot.transactionId === null || snapshot.pluggedIn !== true)
        throw fail('transaction-unconfirmed');
      if (startAt - now < MIN_PAUSE_MS) throw fail('invalid-plan');
      const profileId = state.pending?.instruction.profileId ?? state.owned?.profileId ?? state.nextProfileId;
      const instruction = { ...ocppPauseInstruction({ profileId, transactionId: snapshot.transactionId,
        startAt: Math.ceil(startAt / 1000) * 1000, now: Math.floor(now / 1000) * 1000 }), requestedAt: now };
      await handoverOperation('takeover-pause-prepare', () => commit({ nextProfileId: state.owned || state.pending ? state.nextProfileId : profileId + 1,
        pending: { action: 'install', instruction, execution: null, attempts: 0, nextAttemptAt: 0, accepted: false } }));
      if (!await dispatch(current, signal)) throw fail('command-failed');
    }
    const priorManual = state.manual;
    snapshot = await adapter.takeover(snapshot, { signal, guard: () => canWrite(current) && (desired.enabled === true || chargeNowActive()),
      beforeWrite: ({ before, local = false } = {}) => commit({ takeoverPending: { connectedAt: state.session?.connectedAt ?? null,
        requestedAt: clock(), local, beforeSchedule: before?.schedule ? effectiveScheduleFingerprint(before.schedule) : scheduleIdentity(snapshot.appControl),
        afterSchedule: effectiveScheduleFingerprint({ enabled: 'none' }),
        enabledAt: before?.observations?.[31]?.at ?? snapshot.appControl?.enabledAt ?? null,
        stopAt: before ? Math.max(before.observations?.[31]?.at ?? 0, before.observations?.[48]?.at ?? 0, before.reasonAt ?? 0) : snapshot.appControl?.stopAt ?? null } }) });
    await handoverOperation('takeover-state-save', () => commit({ appControl: clone(snapshot.appControl), manual: null, execution: null, released: false, provisional: false,
      ...(state.session && typeof snapshot.pluggedIn === 'boolean' ? { session: { ...state.session, connected: snapshot.pluggedIn } } : {}),
      delayedReleaseAt: null, takeoverPending: null, automaticTakeover: null, nativeTakeoverAt: now,
      ...(priorManual ? { lastManualResume: { at: clock(), deadlineAt: priorManual.cycleEndsAt, reason: 'explicit' } } : {}) }));
    takeoverState = 'confirmed';
  }
  async function reconcileSessionPause(current, signal) {
    adapter.setStartPermission?.(null);
    identification = null;
    if (state.execution || state.released || state.provisional || state.automaticTakeover)
      await commit({ execution: null, released: false, provisional: false, automaticTakeover: null });
    if (!canWrite(current)) throw fail('control-revoked');
    if (snapshot.appControl?.faulted || snapshot.appControl?.authorizationBlocked
      || ['Unavailable', 'Faulted', 'Reserved'].includes(snapshot.connectorStatus))
      return display('pause-unconfirmed', 'Pause requested; the charger cannot currently confirm the stop.');
    if (!snapshot.transactionConfirmed || !id(snapshot.transactionId))
      return display('pause-unconfirmed', 'Pause requested; new charging is withheld while waiting for a confirmed charger transaction.', 'transaction-unconfirmed');
    let instruction = state.pending?.instruction ?? state.owned;
    if (instruction && (instruction.transactionId !== snapshot.transactionId || state.pending?.action === 'clear')) {
      if (!await clearInstruction(instruction, current, signal))
        return display('pause-unconfirmed', 'Pause requested; the previous native profile outcome is still unconfirmed.');
      instruction = null;
    }
    const samePause = instruction?.purpose === 'session-pause' && instruction.connectedAt === desired.sessionPause.connectedAt
      && instruction.requestedAt >= desired.sessionPause.requestedAt;
    let attempt;
    if (!samePause) {
      const profileId = instruction?.profileId ?? state.nextProfileId;
      if (profileId >= 2147483646) throw fail('invalid-plan');
      const next = { ...ocppSessionPauseInstruction({ profileId, transactionId: snapshot.transactionId,
        connectedAt: desired.sessionPause.connectedAt, now: Math.floor(clock() / 1000) * 1000 }), requestedAt: clock() };
      attempt = await prepareCommand({ nextProfileId: instruction ? state.nextProfileId : profileId + 1,
        pending: { action: 'install', instruction: next, execution: null, attempts: 0, nextAttemptAt: 0, accepted: false } });
    }
    if (state.pending) {
      if (!await dispatch(current, signal, attempt)) return display('pause-unconfirmed', 'Pause requested; the native command is waiting for its bounded retry.');
    } else {
      const until = verificationUntil(state.owned, clock());
      const composite = await adapter.composite(snapshot, until + 60_000, { signal, guard: () => canWrite(current) });
      if (!coversZero(composite, Math.max(clock(), composite.startAt), until)) {
        ownsInstruction = pauseConfirmed = false;
        return display('pause-unconfirmed', 'The native pause no longer matches the effective schedule.', 'readback-mismatch');
      }
      ownsInstruction = true;
    }
    const before = snapshot;
    snapshot = await adapter.read({ signal });
    if (!canWrite(current) || !snapshot.online || snapshot.connectionId !== before.connectionId
      || !snapshot.transactionConfirmed || snapshot.transactionId !== before.transactionId || snapshot.pluggedIn !== true) {
      ownsInstruction = pauseConfirmed = false;
      throw fail('control-revoked');
    }
    await observeAppControl(current, signal);
    if (staleAppControl()) throw fail('control-revoked');
    observePause();
    if (sessionPauseSupersededAt() !== null) {
      if (!await clearInstruction(state.owned, current, signal))
        return display('unconfirmed', 'The external Resume is waiting for the native pause release.');
      return display('yielded', 'A later external Resume has priority over the session pause.');
    }
    if (pauseConfirmed) await commit({ pauseWitness: { profileId: state.owned.profileId,
      transactionId: snapshot.transactionId, connectionId: snapshot.connectionId, at: Math.max(snapshot.statusAt, snapshot.powerAt) } });
    return display(pauseConfirmed ? 'paused' : 'pause-unconfirmed', pauseConfirmed
      ? 'Paused until unplugging. Charge now or Use automatic can resume charging.' : missingPauseEvidence());
  }
  async function reconcile(current, retainedPlan = null) {
    const note = reason => adapter.recordStartAdmission?.({ checkedAt: clock(), allowed: null, reason });
    if (closed || current !== generation) { note('superseded-before-read'); return status(); }
    note('reconciliation-started');
    cancelMeterSample();
    const signal = abort.signal;
    const priorConfirmation = ownsInstruction ? { snapshot, fingerprint: state.owned?.fingerprint } : null;
    let retainedStartAdmission = false;
    try {
      if (desired.replan === true) {
        await commit({ released: false, execution: null, provisional: false });
        planningRevision = desired.controlsRevision ?? null; desired.replan = false;
        phase = 'unavailable';
      }
      const boundary = desired.vehicleDisconnect;
      if (boundary && text(boundary.readingId) && ['easee-stream', 'bmw-cardata'].includes(boundary.source)
        && [boundary.endedConnectedAt, boundary.measuredAt, boundary.receivedAt].every(time)
        && validateAdmittedSourceTime({ sourceTime: boundary.measuredAt, receivedAt: boundary.receivedAt, admittedAt: boundary.admittedAt, now: clock() })
        && boundary.readingId !== state.vehicleDisconnect?.readingId
        && (!state.vehicleDisconnect || boundary.measuredAt > state.vehicleDisconnect.measuredAt))
        await commit({ vehicleDisconnect: { source: boundary.source, readingId: boundary.readingId, endedConnectedAt: boundary.endedConnectedAt,
          measuredAt: boundary.measuredAt, receivedAt: boundary.receivedAt, awaitingConnection: true,
          ...(boundary.admittedAt === undefined ? {} : { admittedAt: boundary.admittedAt }) }, execution: null, released: false });
      note('reading-charger');
      snapshot = await adapter.read({ signal });
      if (closed || current !== generation) { note('superseded-after-read'); return status(); }
      // Starting a read is not contrary charger evidence. Retain the previous
      // confirmation while it is in flight, then evaluate the actual reply.
      observePause();
      if (!snapshot.online || !fresh(snapshot.readAt, clock())) {
        note('charger-read-unavailable');
        return display('unavailable', 'The local charger connection is unavailable; existing bounded profiles may still apply.', 'offline');
      }
      const prior = state.session;
      const knownPhysicalAt = Math.max(prior?.connectedAt ?? -1,
        state.pauseWitness?.at ?? -1, snapshot.transactionStartedAt ?? -1, snapshot.transactionConfirmedAt ?? -1);
      const manualAt = state.manual && ['stop', 'release'].includes(state.manual.kind) && state.appControl?.controlKnown
        ? Math.max(state.appControl.enabledAt ?? -1, state.appControl.stopAt ?? -1) : state.manual?.at ?? -1;
      const knownConnectionAt = Math.max(knownPhysicalAt, manualAt);
      const explicitDisconnect = state.vehicleDisconnect?.awaitingConnection
        && state.vehicleDisconnect.measuredAt > knownPhysicalAt;
      // A reconnect may replay an old Available status. Its new receipt time
      // cannot end a newer physical session or erase a later manual instruction.
      // A separately observed, newer physical disconnect retains its authority.
      if (snapshot.pluggedIn === false && snapshot.statusAt <= knownConnectionAt && !explicitDisconnect) {
        note('stale-disconnect-status');
        return display('unavailable', REASONS['status-stale'], 'status-stale');
      }
      const disconnected = snapshot.pluggedIn === false;
      const lastDisconnectedAt = Math.max(prior?.lastDisconnectedAt ?? -1, state.vehicleDisconnect?.measuredAt ?? -1,
        disconnected ? snapshot.statusAt : -1);
      const transactionBoundary = snapshot.transactionProvenance === 'meter-values'
        ? snapshot.transactionConfirmedAt : snapshot.transactionStartedAt;
      const confirmedTransaction = snapshot.transactionConfirmed && transactionBoundary > lastDisconnectedAt;
      const changedTransaction = prior?.transactionId !== null && prior?.transactionId !== undefined
        && confirmedTransaction && snapshot.transactionId !== prior.transactionId;
      // Physical connection evidence does not require transaction authority. A
      // newer source-timed status also releases the old disconnect fence so a
      // bounded identification probe can authorize transaction startup. Profile
      // writes still require a transaction newer than the disconnect below.
      const physicallyConnected = snapshot.pluggedIn === true && snapshot.statusAt > lastDisconnectedAt;
      const awaiting = state.vehicleDisconnect?.awaitingConnection && !physicallyConnected;
      const newConnection = physicallyConnected && (prior?.connectedAt == null || prior.connectedAt <= lastDisconnectedAt);
      const session = { transactionId: confirmedTransaction ? snapshot.transactionId : newConnection ? null : prior?.transactionId ?? null,
        connected: disconnected ? false : awaiting && !physicallyConnected ? null : snapshot.pluggedIn,
        connectedAt: disconnected ? null : newConnection
          ? confirmedTransaction && time(snapshot.transactionStartedAt) ? Math.min(snapshot.transactionStartedAt, snapshot.statusAt) : snapshot.statusAt
          : prior?.connectedAt == null ? physicallyConnected ? snapshot.transactionStartedAt ?? snapshot.statusAt : null : prior.connectedAt,
        lastDisconnectedAt: lastDisconnectedAt >= 0 ? lastDisconnectedAt : null };
      await commit({ session, ...(state.vehicleDisconnect && !awaiting ? { vehicleDisconnect: { ...state.vehicleDisconnect, awaitingConnection: false } } : {}),
        ...(newConnection || changedTransaction || disconnected ? { execution: null, released: false, provisional: false,
          pauseWitness: null, manual: changedTransaction && !newConnection && !disconnected ? state.manual : null } : {}),
        ...(newConnection || disconnected ? { externalResumeAt: null } : {}),
        ...(newConnection ? { nativeTakeoverAt: null, automaticTakeover: desired.enabled && adapter.supportsTakeover ? { connectedAt: session.connectedAt,
          fingerprint: snapshot.appControl?.controlKnown && snapshot.appControl.schedule !== null ? appInstructionFingerprint(snapshot.appControl) : null } : null }
          : disconnected || !desired.enabled ? { automaticTakeover: null } : {}) });
      if (state.takeoverPending && !desired.takeover) {
        const unresolved = state.takeoverPending, app = snapshot.appControl;
        const newerStop = app?.stopped && app.stopAt > Math.max(unresolved.stopAt ?? 0, unresolved.requestedAt);
        const differentSchedule = !unresolved.local && app?.schedule && ![unresolved.beforeSchedule, unresolved.afterSchedule].includes(effectiveScheduleFingerprint(app.schedule));
        if (newerStop || differentSchedule || disconnected || unresolved.connectedAt !== session.connectedAt) await commit({ takeoverPending: null });
        else if (unresolved.local && !['Unavailable', 'Faulted', 'Reserved'].includes(snapshot.connectorStatus)
          && (snapshot.statusReceivedAt ?? snapshot.statusAt) > unresolved.requestedAt)
          await commit({ takeoverPending: null, automaticTakeover: null, manual: null, appControl: snapshot.appControl,
            nativeTakeoverAt: unresolved.requestedAt });
        else if ((desired.enabled === true || chargeNowActive()) && !sessionPauseActive()) return display('unconfirmed', REASONS['takeover-unconfirmed'], 'takeover-unconfirmed');
      }
      note('observing-native-instructions');
      await observeAppControl(current, signal);
      if (sessionPauseActive()) { note('session-pause'); return await reconcileSessionPause(current, signal); }
      if (desired.takeover) {
        const token = desired.takeover; desired.takeover = null;
        await takeOver(current, token, signal);
      } else if (state.automaticTakeover) {
        const claim = state.automaticTakeover, app = snapshot.appControl;
        if (claim.connectedAt !== session.connectedAt) await commit({ automaticTakeover: null });
        else if (appStopped(app) && Math.max(app.enabledAt ?? -1, app.stopAt ?? -1) > claim.connectedAt
          || snapshot.nativeStop && ocppLocalStopInSession(snapshot.nativeStop, state.session) && ocppLocalStopAfter(snapshot.nativeStop, claim.connectedAt))
          await commit({ automaticTakeover: null, nativeTakeoverAt: claim.connectedAt });
        else if (app?.schedule && !easeeScheduleTakeoverSupported(app.schedule))
          return display('unavailable', REASONS['unsupported-schedule'], 'unsupported-schedule');
        else if (!takeoverStatus().available) return display('unavailable',
          'Automatic control is waiting for fresh charger instructions.', 'takeover-unavailable');
        else {
          const fingerprint = appInstructionFingerprint(app);
          if (app && claim.fingerprint !== null && claim.fingerprint !== fingerprint) await commit({ automaticTakeover: null });
          else {
            if (claim.fingerprint === null && fingerprint !== null) await commit({ automaticTakeover: { ...claim, fingerprint } });
            if (appStopped(app) || app?.schedule && app.schedule.enabled !== 'none' || state.manual
              || snapshot.connectorStatus === 'Unavailable') await takeOver(current, takeoverToken(), signal);
            else await commit({ automaticTakeover: null, nativeTakeoverAt: session.connectedAt });
          }
        }
      }
      if (disconnected && state.manual)
        await commit({ manual: null, released: false });
      const handbackKnown = !['window', 'schedule', 'stop'].includes(state.manual?.kind)
        || fresh(snapshot.appControl?.readAt, clock()) && (state.manual.kind === 'stop'
          ? snapshot.appControl.controlKnown : snapshot.appControl.schedule !== null);
      if (handbackKnown && !staleAppControl() && !nativeStopped() && time(state.manual?.resumeAt) && clock() >= state.manual.resumeAt) {
        await commit({ lastManualResume: { at: clock(), deadlineAt: state.manual.cycleEndsAt,
          reason: 'window-end' }, manual: null, released: false, execution: null });
      }
      // Supply fresh physical pause evidence to identification before it chooses
      // whether this temporary instruction is still needed.
      if (typeof getIdentification === 'function' && state.owned?.purpose === 'identification'
        && state.owned.startAt > clock() && !state.manual && canWrite(current)
        && snapshot.transactionConfirmed && snapshot.transactionId === state.owned.transactionId) {
        const composite = await adapter.composite(snapshot, state.owned.startAt + 60_000, { signal, guard: () => canWrite(current) });
        ownsInstruction = coversZero(composite, Math.max(clock(), composite.startAt), state.owned.startAt);
        observePause();
      }
      note('refreshing-identification');
      await refreshIdentification();
      if (closed || current !== generation) { note('superseded-after-identification'); return status(); }
      // A scoped identification request already supplies its start/pause and
      // return deadline. Its physical duty, Charge now and disabled automation
      // cannot wait for an independent economic search to finish.
      const independentPermission = identification !== null || chargeNowActive() || desired.enabled !== true;
      note('reading-plan');
      const startPlan = retainExecution(independentPermission ? desired.plan
        : retainedPlan ?? (typeof getPlan === 'function' ? await readPlan(signal) : desired.plan));
      retainedStartAdmission = permitStart(startPlan, current) === true;
      if (waitForIdentificationAdmission())
        return display('identifying', 'Vehicle identification is waiting for the received vehicle report to be saved.');
      const instruction = state.pending?.instruction ?? state.owned;
      const wrongSession = instruction && snapshot.transactionConfirmed && instruction.transactionId !== snapshot.transactionId;
      const identificationEnded = instruction?.purpose === 'identification'
        && (!identification || identification.id !== instruction.identificationId || clock() >= instruction.startAt);
      if (identificationEnded) await commit({ execution: null, released: false, provisional: false });
      const release = !controlRequested() || state.manual || nativeStopped() || disconnected || awaiting || wrongSession
        || identificationEnded && (!desired.enabled || chargeNowActive() || identification || clock() >= instruction.startAt);
      if (release && instruction) {
        handoverConfirmed = false;
        if (!await clearInstruction(instruction, current, signal)) return display('unconfirmed', 'Native profile release is waiting for its bounded retry.');
        handoverConfirmed = true;
      }
      if (!controlRequested()) { await commit({ execution: null }); handoverConfirmed = !state.pending && !state.owned; return display('off', 'Automatic charging is off; external charger restrictions are preserved.'); }
      if (nativeStopped()) return display(state.manual?.kind === 'stop' ? 'yielded' : 'unavailable',
        'The charger reports paused or disabled. A stop instruction is preventing automatic scheduling.', state.manual ? null : 'charger-stopped');
      if (state.manual) return display('yielded', state.manual.kind === 'stop'
        ? 'The charger reports paused or disabled. A stop instruction is preventing automatic scheduling.'
        : ['window', 'schedule'].includes(state.manual.kind) ? 'The charger schedule has temporary priority.'
          : 'Another charger instruction has priority over automatic scheduling.');
      if (snapshot.appControl?.faulted || snapshot.appControl?.authorizationBlocked)
        return display('unavailable', 'Easee reports a charger fault or charging authorization restriction.');
      if (disconnected) return display('disconnected', 'Waiting for a vehicle connection.');
      if (!canWrite(current)) throw fail('control-revoked');
      if (['Unavailable', 'Faulted', 'Reserved'].includes(snapshot.connectorStatus)) return display('unavailable', 'The charger is unavailable for automatic native scheduling.');
      if (awaiting || !confirmedTransaction || snapshot.transactionId === null || snapshot.pluggedIn !== true) {
        const start = adapter.readStartOutcome?.(admittedStartContext ?? { connectedAt: state.session?.connectedAt });
        if (['rejected', 'unconfirmed'].includes(start?.status)) {
          admittedStartIntent = admittedStartContext = null;
          adapter.setStartPermission?.(null, { reason: `start-${start.status}` });
        }
        if (start?.status === 'rejected')
          return display('unavailable', 'The charger rejected the Start request.', 'charging-authorization');
        if (start?.status === 'unconfirmed')
          return display('unavailable', 'The charger did not confirm a transaction after Start. Charge now can make a new attempt.', 'charger-start-unconfirmed');
        return display('unavailable', 'Waiting for a current transaction confirmed on this connection.', 'transaction-unconfirmed');
      }
      if (identification) {
        await commit({ execution: null, released: false, provisional: false });
        if (identification.phase !== 'pausing' && (identification.mode !== 'probe' || clock() < identification.probeUntil)) {
          const restriction = state.pending?.instruction ?? state.owned;
          if (restriction && !await clearInstruction(restriction, current, signal)) return display('unconfirmed', 'Vehicle identification is waiting for the native profile release.');
          sampleIdentification(current, signal);
          return display('identifying', identification.phase === 'waiting' ? 'Vehicle identification is pending until charging starts.'
            : 'Charging briefly to identify the connected vehicle.');
        }
      }
      if (chargeNowActive() && !identification) {
        const restriction = state.pending?.instruction ?? state.owned;
        if (restriction && !await clearInstruction(restriction, current, signal)) return display('unconfirmed', 'Charge now is waiting for the native profile release.');
        await commit({ execution: null, released: true, provisional: false });
        return display('released', 'Charge now is active for this connection. Charger and vehicle limits still apply.');
      }
      const previousInstruction = state.pending?.instruction ?? state.owned;
      if (previousInstruction && !instructionActive(previousInstruction, clock())) {
        // Explicitly clear our exact ID even after expiry; composite output can
        // remain restricted by somebody else's profile and is not ownership.
        if (!await clearInstruction(previousInstruction, current, signal)) return display('unconfirmed', 'Native expiry cleanup is waiting for its bounded retry.');
      }
      let { plan, execution, priceRevision } = selectExecution(identification
        ? { id: identification.id, startAt: identification.mode === 'probe' ? identification.returnStartAt : identification.pauseUntil }
        : startPlan, state.execution, clock(), desired.deadlineRequest, state.session?.connectedAt);
      if (!canWrite(current)) throw fail('control-revoked');
      if (state.released && !state.provisional && !priceRevision) {
        const restriction = state.pending?.instruction ?? state.owned;
        if (restriction && !await clearInstruction(restriction, current, signal)) return display('unconfirmed', 'Native profile release is pending.');
        return display('released', 'Charging remains released beyond the minimum and deadline.');
      }
      let startAt = plan?.startAt, active = false, final = false;
      if (execution) {
        final = clock() >= execution.finalStartAt;
        active = !final && execution.periods.some(row => row.startAt <= clock() && clock() < row.endAt);
        startAt = execution.periods.find(row => row.startAt > clock())?.startAt ?? execution.finalStartAt;
      }
      if (plan?.provisional === true || plan?.feasible === false) { execution = null; startAt = clock(); active = final = false; }
      if (final || active || time(startAt) && startAt <= clock()) {
        const restriction = state.pending?.instruction ?? state.owned;
        if (restriction && !await clearInstruction(restriction, current, signal)) return display('unconfirmed', 'Native profile release is pending.');
        await commit({ execution, released: !active && plan?.provisional !== true && plan?.feasible !== false,
          provisional: plan?.provisional === true || plan?.feasible === false });
        return display(active ? 'active' : state.provisional ? 'provisional' : 'released', active
          ? 'This charging period is open. Later pauses require the local controller to remain available.'
          : 'Charging is released; existing charger and Equalizer limits still apply.');
      }
      if (!time(startAt)) return display('unavailable', 'Waiting for a charging plan.');
      startAt = Math.ceil(startAt / 1000) * 1000;
      // A replacement that cannot be installed does not supersede the accepted
      // program. Recheck its existing native pause below, with the same expiry
      // and execution; the minimum duration applies only to a new profile.
      const owned = state.owned, accepted = state.execution, now = clock();
      const acceptedStart = accepted?.periods.find(row => row.startAt > now)?.startAt;
      if (!identification && !state.pending && !state.provisional && owned && owned.purpose === undefined
        && owned.transactionId === snapshot.transactionId && time(state.session?.connectedAt)
        && owned.requestedAt >= state.session.connectedAt && owned.confirmedAt >= state.session.connectedAt
        && owned.confirmedAt <= now && owned.startAt > now
        && time(acceptedStart) && Math.ceil(acceptedStart / 1000) * 1000 === owned.startAt
        && !accepted.periods.some(row => row.startAt <= now && (row.endAt === null || row.endAt > now))
        && startAt !== owned.startAt && startAt > now && startAt - now < MIN_PAUSE_MS) {
        startAt = owned.startAt;
        execution = clone(accepted);
      }
      const expiredProbeClear = identification?.mode === 'probe' && clock() >= identification.probeUntil && state.pending?.action === 'clear';
      if (state.pending && !expiredProbeClear && (state.pending.action === 'clear' || state.pending.instruction.startAt === startAt))
        if (!await dispatch(current, signal)) return display('unconfirmed', 'The native command is waiting for its bounded retry.');
      if (state.pending || state.owned?.startAt !== startAt
        || identification && (state.owned?.purpose !== 'identification' || state.owned.identificationId !== identification.id)) {
        const now = Math.floor(clock() / 1000) * 1000;
        if (startAt - clock() < (identification ? 1000 : MIN_PAUSE_MS)
          || startAt - clock() > (identification && identification.mode !== 'probe' ? MAX_IDENTIFICATION_PAUSE_MS : MAX_PAUSE_MS)) throw fail('invalid-plan');
        const profileId = state.pending?.instruction.profileId ?? state.owned?.profileId ?? state.nextProfileId;
        if (profileId >= 2147483646) throw fail('invalid-plan');
        const next = { ...ocppPauseInstruction({ profileId, transactionId: snapshot.transactionId, startAt, now }),
          requestedAt: clock(), ...(identification ? { purpose: 'identification', identificationId: identification.id,
            identificationConnectedAt: identification.connectedAt, ...(identification.mode === 'probe' ? { mode: 'probe' } : {}) } : {}) };
        const hadPending = state.pending !== null;
        const attempt = await prepareCommand({ nextProfileId: state.owned || state.pending ? state.nextProfileId : profileId + 1,
          pending: { action: 'install', instruction: next, execution, attempts: 0, nextAttemptAt: 0, accepted: false } });
        try {
          if (!await dispatch(current, signal, attempt)) return display('unconfirmed', 'Native pause installation is pending.');
        } catch (error) {
          // Only a new preparation proved unsent may be dropped. A prior
          // attempt can still have changed the shared native profile ID.
          if (error?.unsentShortPause !== true || hadPending || !canWrite(current)
            || state.pending?.instruction.fingerprint !== next.fingerprint) throw error;
          await commit({ pending: null });
          if (!retainedPlan && state.owned && state.execution)
            return reconcile(current, { ...clone(state.execution), startAt: state.execution.periods[0].startAt });
          throw error;
        }
      } else {
        const composite = await adapter.composite(snapshot, startAt + 60_000, { signal, guard: () => canWrite(current) });
        if (!coversZero(composite, Math.max(clock(), composite.startAt), startAt)) {
          ownsInstruction = pauseConfirmed = false;
          return display('unconfirmed', 'The native pause no longer matches the effective schedule.', 'readback-mismatch');
        }
        if (JSON.stringify(execution) !== JSON.stringify(state.execution)) await commit({ execution });
        if (!identification && state.owned?.purpose === 'identification') {
          const { purpose: _purpose, identificationId: _id, identificationConnectedAt: _connection, mode: _mode, ...owned } = state.owned;
          await commit({ owned });
        }
        ownsInstruction = true;
      }
      const verifiedConnectionId = snapshot.connectionId, verifiedTransactionId = snapshot.transactionId;
      snapshot = await adapter.read({ signal });
      if (!canWrite(current) || !snapshot.online || snapshot.connectionId !== verifiedConnectionId || !snapshot.transactionConfirmed
        || snapshot.transactionId !== verifiedTransactionId) {
        ownsInstruction = pauseConfirmed = false;
        throw fail('control-revoked');
      }
      await observeAppControl(current, signal);
      if (staleAppControl()) throw fail('control-revoked');
      if (state.manual || nativeStopped()) {
        if (!await clearInstruction(state.owned, current, signal)) return display('unconfirmed', 'Native profile release is waiting for its bounded retry.');
        return display(state.manual ? 'yielded' : 'unavailable', nativeStopped()
          ? 'The charger reports paused or disabled. A stop instruction is preventing automatic scheduling.'
          : 'The newer charger instruction has temporary priority.');
      }
      ownsInstruction = ownsInstruction && snapshot.online && snapshot.connectionId === verifiedConnectionId && snapshot.transactionConfirmed
        && snapshot.transactionId === state.owned?.transactionId && clock() < state.owned.startAt;
      observePause();
      if (pauseConfirmed) await commit({ pauseWitness: { profileId: state.owned.profileId,
        transactionId: snapshot.transactionId, connectionId: snapshot.connectionId,
        at: Math.max(snapshot.statusAt, snapshot.powerAt) } });
      if (identification) {
        sampleIdentification(current, signal);
        return display('identifying', pauseConfirmed
        ? 'Charging is briefly paused while waiting for the vehicle identification response.'
        : 'The identification pause is awaiting fresh confirmation from the charger.');
      }
      return display(pauseConfirmed ? 'paused' : 'pause-unconfirmed', pauseConfirmed
        ? 'The native pause is confirmed and expires at the planned start.'
        : missingPauseEvidence());
    } catch (error) {
      if (!retainedStartAdmission || !hasAuthority()) adapter.setStartPermission?.(null, { reason: 'reconcile-error' });
      if (takeoverState === 'pending') takeoverState = 'blocked';
      if (closed || current !== generation) return status();
      // A blocked observational check does not erase a confirmed native profile.
      // Admission can be pending while equipment authority remains unchanged;
      // this retains evidence only, never permission for a new command/start.
      if (priorConfirmation && !state.pending && !state.takeoverPending && !state.automaticTakeover
        && priorConfirmation.fingerprint === state.owned?.fingerprint && hasAuthority()
        && ['control-revoked', 'ocpp-request-revoked', 'ocpp-request-timeout', 'ocpp-unavailable'].includes(error?.code)) {
        try {
          const before = priorConfirmation.snapshot;
          snapshot = await adapter.read({ signal });
          if (!closed && current === generation && hasAuthority() && snapshot.online && fresh(snapshot.readAt, clock())
            && snapshot.pluggedIn === true && snapshot.connectionId === before.connectionId && snapshot.transactionConfirmed
            && snapshot.transactionId === before.transactionId && !instructionChanged(before, snapshot)
            && isDeepStrictEqual(snapshot.nativeStop, before.nativeStop)
            && !snapshot.appControl?.faulted && !snapshot.appControl?.authorizationBlocked
            && !['Unavailable', 'Faulted', 'Reserved'].includes(snapshot.connectorStatus)) {
            ownsInstruction = true; observePause();
            if (identification) sampleIdentification(current, signal);
            return display(identification ? 'identifying' : pauseConfirmed ? 'paused' : 'pause-unconfirmed', pauseConfirmed
              ? 'The existing native pause remains confirmed; its latest schedule check could not complete.'
              : missingPauseEvidence(), error.code);
          }
        } catch { /* An unavailable scope check cannot retain prior confirmation. */ }
      }
      ownsInstruction = pauseConfirmed = false;
      handoverConfirmed = !controlRequested() ? false : null;
      const code = typeof error?.code === 'string' && Object.hasOwn(REASONS, error.code) ? error.code : 'command-failed';
      const step = typeof error?.handoverStep === 'string' && Object.hasOwn(HANDOVER_STEPS, error.handoverStep) ? error.handoverStep : null;
      return display(state.pending ? 'unconfirmed' : controlRequested() ? 'unavailable' : 'off',
        `${step ? `${HANDOVER_STEPS[step]} ` : ''}${REASONS[code]}`, code, step);
    }
  }
  return { status, supportsIdentification: true, waitForIdentificationAdmission,
    independentOfEconomicPlan({ enabled, chargeNow, connectedAt, identificationId }) {
      if (!time(connectedAt) || enabled !== desired.enabled || chargeNow !== chargeNowActive() || connectedAt !== state.session?.connectedAt)
        return false;
      return chargeNowActive() || desired.enabled !== true || Boolean(identification
        && identification.id === identificationId && (identification.phase === 'pausing'
          ? clock() < identification.pauseUntil : identification.mode !== 'probe' || clock() < identification.probeUntil));
    },
    waitForVehicleAdmission(admission) {
      return admission?.pending === true && admission.failed !== true && (waitForIdentificationAdmission()
        || admittedStartContext !== null && !snapshot?.transactionConfirmed && (!identification || chargeNowActive() || desired.enabled !== true));
    },
    interruptPlanning() {
      if (!planningWait) return false;
      admittedStartIntent = null; adapter.setStartPermission?.(null, { reason: 'planning-cancelled' }); generation++; planningWait.cancel(); return true;
    },
    update(input = {}) {
      if (Object.hasOwn(input, 'resume')) throw new Error('Unsupported charging control field: resume');
      if (typeof input.takeover !== 'string' && takeoverState !== 'pending') { takeoverState = null; takeoverAttempt = null; }
      const next = { ...desired, ...input, takeover: typeof input.takeover === 'string' ? input.takeover : null };
      // Routine reads retain the original bounded Start lease. An admitted
      // probe, Charge now or Automatic off owns permission independently of
      // the economic forecast. Actual instruction changes still revoke here;
      // original expiry, connection and native guards remain authoritative.
      const independentStart = desired.enabled !== true || chargeNowActive()
        || identification?.mode === 'probe' && ['waiting', 'charging'].includes(identification.phase)
          && identification.connectedAt === state.session?.connectedAt && clock() < identification.probeUntil;
      // Publication of the plan already reviewed inside getPlan is not a new
      // instruction. Moving immediate fallback timestamps also keep their
      // existing equivalence. Neither path renews the original bounded lease.
      const sameStart = admittedStartIntent && !snapshot?.transactionConfirmed && !state.owned && !state.pending
        && (isDeepStrictEqual(controlIntent(next), admittedStartIntent.reviewed)
          || admittedStartIntent.fallback && immediateFallback(next.plan, clock())
            && isDeepStrictEqual(controlIntent(next, true), admittedStartIntent.fallback));
      if (!sameStart && !isDeepStrictEqual(controlIntent(next, independentStart), controlIntent(desired, independentStart))) {
        admittedStartIntent = null;
        adapter.setStartPermission?.(null, { reason: 'instruction-changed' });
        generation++; abort?.abort();
      }
      desired = clone(next);
      const current = generation;
      if (!abort || abort.signal.aborted) abort = new AbortController();
      queue = queue.catch(() => {}).then(() => reconcile(current));
      return queue.then(() => status());
    },
    invalidate() { admittedStartIntent = null; adapter.setStartPermission?.(null, { reason: 'controller-invalidated' }); generation++; abort?.abort(); },
    close() { admittedStartIntent = null; adapter.setStartPermission?.(null, { reason: 'controller-closed' }); closed = true; generation++; abort?.abort(); return queue.catch(() => {}); },
  };
}
