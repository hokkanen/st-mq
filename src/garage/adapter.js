import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { SHELLY_CN105_CONTRACT, GARAGE_FIELDS, garageAdapterSettings,
  decodeGarageEnvelope, decodeGarageField, finiteTime, freshField, validateGarageAdapterSnapshot,
  decodeGarageControl, decodeGarageChallenge, garageFieldRemainingMs, garageTargetIdentity } from './contract.js';
import { isShellyCn105Transport } from './shelly-cn105.js';
import { GARAGE_NATIVE_SETTINGS, validateGarageNativeSetting, garageNativeOptions } from './native-settings.js';
import { createGarageElectrical } from './electrical.js';
import { createSourceTimePending } from '../acquisition/source-time-pending.js';
import { classifySourceTime, sourceTimeAdmission, validateAdmittedSourceTime } from '../domain/time-evidence.js';

const pending = command => ['published', 'accepted'].includes(command?.status);
const challengeReason = 'Waiting for a fresh command challenge.';
const pendingTimeReason = 'Waiting for the source clock before using newer controller status.';
const waitingForChallenge = reasons => reasons.length === 1 && reasons[0] === challengeReason;
const conflict = reason => Object.assign(new Error(reason), { statusCode: 409 });
const validTarget = value => Number.isFinite(value) && value >= 0 && value <= 31 && Number.isInteger(value * 2);
const recordedTelemetry = new Set(['garage_native_energy', 'garage_native_indoor_temperature',
  'garage_compressor_frequency', 'garage_compressor_active', 'garage_native_defrost']);
const clone = value => value == null ? value : structuredClone(value);
function measured(field, at, admittedAt) {
  if (!field || typeof field !== 'object' || Array.isArray(field)) return null;
  const measuredAt = finiteTime(field.measuredAt) ? field.measuredAt
    : finiteTime(field.ageMs) && field.ageMs <= at ? at - field.ageMs : null;
  return !validateAdmittedSourceTime({ sourceTime: measuredAt, receivedAt: at, admittedAt }) ? null : { value: field.value, measuredAt };
}
/** The heat-pump controller owns continuous regulation and frost rescue.
 * The application sends only explicit, challenge-bound edits; connection and
 * shutdown never actuate. */
export function createGarageAdapter({ settings: input = {}, clock = Date.now, canControl = () => true,
  monotonicClock = () => performance.now(),
  onObservation = () => {}, onEnergy = () => {}, onState = () => {}, onEquipmentDiagnostic = () => {},
  persisted = null, productionTransport = null, defer = action => action() } = {}) {
  const settings = garageAdapterSettings(input);
  validateGarageAdapterSnapshot(persisted);
  const transport = settings.driver === 'shelly-cn105' && isShellyCn105Transport(productionTransport) ? productionTransport : null;
  let connected = false, seenConnection = false, stopped = false, state = null, latest = {}, subscribed = true;
  let connectionRevision = 0;
  let lastObservedState = persisted?.control ? { deviceId: persisted.deviceId, observedAt: persisted.observedAt,
    receivedAt: persisted.receivedAt, ...(persisted.admittedAt !== undefined ? { admittedAt: persisted.admittedAt } : {}),
    control: clone(persisted.control), native: clone(persisted.native), health: clone(persisted.health) } : null;
  let pendingSequence = 0;
  const pendingTime = createSourceTimePending({ clock, monotonicClock, dispatch: defer, ordered: true,
    onReject(_packet, reason) {
      if (reason !== 'cleared' && state) { state.statusDeadline = -Infinity; state.challengeDeadline = -Infinity; changed(); }
    },
    onReady({ topic, payload, packet }, receivedAt, admittedAt) { receive(topic, payload, packet, receivedAt, admittedAt); } });
  let activeSignature = null, minimumTelemetryAt = 0;
  let telemetryDeadlines = {}, recordingAges = {};
  let stream = {}, usedChallenge = null, lastCommand = persisted?.lastCommand ? { ...persisted.lastCommand,
    ...(pending(persisted.lastCommand) ? { status: 'uncertain', reason: 'application-restarted' } : {}) } : null;
  // Keep each receipt's identity while its publication is pending. A later
  // transport callback still belongs to that attempt after another begins.
  const updateCommand = fields => Object.assign(lastCommand, fields);
  const publications = new Set(), dispatched = new WeakMap();
  const awaitingDispatch = receipt => [...publications].some(row => row.receipt === receipt) && !dispatched.has(receipt);
  let faultRaw = persisted?.faultRaw ?? null;
  const retiredBoots = new Set();
  const electrical = createGarageElectrical({ source: settings.electricalSource, onEnergy,
    persisted: persisted?.electrical, contractVersion: SHELLY_CN105_CONTRACT });
  const topics = [settings.stateTopic, settings.telemetryTopic].filter(Boolean);
  function snapshot() {
    const observed = state ?? lastObservedState;
    return { version: 2, contractVersion: SHELLY_CN105_CONTRACT, deviceId: observed?.deviceId ?? null,
      observedAt: observed?.observedAt ?? null, receivedAt: observed?.receivedAt ?? null,
      ...(observed?.admittedAt !== undefined ? { admittedAt: observed.admittedAt } : {}),
      control: clone(observed?.control ?? null), native: clone(observed?.native ?? {}), health: clone(observed?.health ?? {}),
      lastCommand: clone(lastCommand), electrical: electrical.snapshot(), faultRaw };
  }
  const changed = () => onState(snapshot());
  const fresh = now => connected && subscribed && !stopped && state && !state.retained
    && state.observedAt <= now && state.receivedAt <= now
    && now - Math.min(state.observedAt, state.receivedAt) < settings.maxAgeMs && state.statusDeadline > monotonicClock();
  // Status can remain useful for two minutes, but a command token only lasts
  // fifteen seconds. Keep time for delivery and never extend it after a clock
  // adjustment or a repeated publication of the same token.
  const challengeFresh = now => state?.challenge
    && state.challengeExpiresAt - Math.max(now, clock()) > 1000
    && state.challengeDeadline - monotonicClock() > 1000;
  const remainingFreshness = (field, receivedAt, observedAt, admittedAt) => garageFieldRemainingMs(field, receivedAt, settings.maxAgeMs, observedAt, admittedAt);
  // Pill UTC has one-second precision. Reserve that rounding window and bucket
  // stricter lifetimes downwards so clock jitter is not a new recording policy.
  const recordingAgeFor = (sourceTime, remaining, receivedAt) => Math.max(1, Math.min(settings.maxAgeMs - 1000,
    Math.floor((receivedAt - (sourceTime ?? receivedAt) + remaining) / 1000) * 1000));
  function health(now) {
    return Object.fromEntries([['deviceOnline', 'device'], ['driverProgressing', 'driver'], ['pumpCommunicating', 'pump']]
      .map(([name, field]) => [name, Boolean(fresh(now) && freshField(state.health[field], now, settings.maxAgeMs)
        && state.health[field].value === true && (field !== 'pump' || state.pumpDeadline > monotonicClock()))]));
  }
  function blockers(now, ownCommand = null) {
    const reasons = [];
    if (!transport) reasons.push('The heat-pump controller connection is unavailable.');
    if (!canControl()) reasons.push('This instance is read-only.');
    if (!fresh(now)) reasons.push('Waiting for fresh heat-pump controller status.');
    if (pendingTime.size) reasons.push(pendingTimeReason);
    if (!health(now).pumpCommunicating) reasons.push('Waiting for heat-pump communication.');
    if (pending(lastCommand) && now - lastCommand.requestedAt >= 30_000) {
      updateCommand({ status: 'uncertain', reason: 'Heat-pump controller confirmation timed out.' }); changed();
    }
    if (pending(lastCommand) && lastCommand !== ownCommand) reasons.push('Waiting for the previous command confirmation.');
    if (!challengeFresh(now) || !ownCommand && state.challenge === usedChallenge) reasons.push(challengeReason);
    return reasons;
  }
  function status(now = clock()) {
    const blockedReasons = blockers(now), available = Boolean(fresh(now));
    const healthView = health(now), elapsed = monotonicClock();
    const controlExpiresAt = available ? Math.min(state.observedAt + settings.maxAgeMs, state.receivedAt + settings.maxAgeMs,
      now + state.statusDeadline - elapsed) : null;
    const readbacks = Object.fromEntries(Object.entries(state?.native ?? {}).map(([key, row]) => {
      if (!row) return [key, null];
      const expiresAt = healthView.pumpCommunicating ? Math.min(controlExpiresAt, row.measuredAt + settings.maxAgeMs,
        state.health.pump.measuredAt + settings.maxAgeMs, now + Math.min(state.nativeDeadlines[key], state.pumpDeadline) - elapsed) : null;
      return [key, { ...row, expiresAt, usable: expiresAt !== null && expiresAt > now && freshField(row, now, settings.maxAgeMs) }];
    }));
    const telemetry = Object.fromEntries(Object.entries(latest).map(([signal, row]) => {
      const stale = !connected || !finiteTime(row.sourceTime) || row.sourceTime > now || now - row.sourceTime >= settings.maxAgeMs
        || telemetryDeadlines[signal] <= monotonicClock();
      return [signal, { ...row, usable: row.usable && !stale, diagnosticAvailable: row.diagnosticAvailable && !stale,
        quality: [...new Set([...row.quality, ...(stale ? ['stale'] : [])])] }];
    }));
    for (const [name, definition] of Object.entries(GARAGE_FIELDS)) if (telemetry[definition.signal]) telemetry[name] = telemetry[definition.signal];
    return { contractVersion: SHELLY_CN105_CONTRACT, contractStatus: settings.driver === 'shelly-cn105' ? 'supported-driver' : 'unconfigured',
      targetIdentity: available ? garageTargetIdentity(settings, state.deviceId) : null,
      connected, liveControlSupported: Boolean(transport), phase: blockedReasons.length ? 'unavailable' : 'ready',
      controlAvailable: blockedReasons.length === 0, waitingForChallenge: waitingForChallenge(blockedReasons), blockedReasons, health: healthView,
      observedAt: state?.observedAt ?? null, receivedAt: state?.receivedAt ?? null,
      control: available ? clone(state.control) : null, controlExpiresAt,
      native: { ...Object.fromEntries(Object.entries(readbacks).map(([key, row]) => [key, row?.usable ? row.value : null])),
        powerAt: available ? state?.native.power?.measuredAt ?? null : null,
        readbacks,
        ...(telemetry.compressorActive?.usable ? { compressorActive: telemetry.compressorActive.value } : {}),
        ...(telemetry.defrost?.usable ? { defrost: telemetry.defrost.value } : {}) }, telemetry, lastCommand: clone(lastCommand), electrical: electrical.status() };
  }
  function nativeControls(now = clock(), allowChallengeWait = false) {
    const view = status(now), options = garageNativeOptions(state?.nativeOptions);
    const available = view.controlAvailable || allowChallengeWait && view.waitingForChallenge;
    const reason = available ? null : view.blockedReasons[0] ?? null;
    const protectionOwnsTarget = state?.control.frostRescue
      || view.native.mode === 'heat' && state?.control.frostActive;
    const targetOwned = protectionOwnsTarget || view.native.mode === 'heat' && state?.control.externalEnabled;
    const targetReason = protectionOwnsTarget ? 'Local freeze protection is controlling the native thermostat.'
      : targetOwned ? 'Local room regulation is enabled. Use the Normal target.' : null;
    return { available, busy: pending(lastCommand), pending: pending(lastCommand), reason,
      result: lastCommand?.action === 'set' ? { ...clone(lastCommand), setting: lastCommand.field } : null,
      settings: Object.fromEntries(Object.entries(GARAGE_NATIVE_SETTINGS).map(([key, definition]) => [key, {
        value: view.native[key] ?? null, usable: view.health.pumpCommunicating === true && view.native[key] != null, supported: key === 'targetC' || state?.manualControls?.includes(key) === true,
        measuredAt: state?.native[key]?.measuredAt ?? null, available: available && !(key === 'targetC' && targetOwned)
          && (key === 'targetC' || state?.manualControls?.includes(key)) && (definition.values ? options[key] !== null : true),
        expiresAt: view.native.readbacks[key]?.expiresAt ?? null,
        reason: key === 'targetC' && targetOwned ? targetReason : reason,
        ...(definition.values ? { values: options[key] ?? [] } : { min: definition.min, max: definition.max, step: .5 }) }])) };
  }
  async function send(action, fields, now, request) {
    now = Math.max(now, clock());
    let reasons = blockers(now);
    const mayWait = request && waitingForChallenge(reasons);
    if (reasons.length && !mayWait) throw conflict(reasons[0]);
    const { deviceId, bootId } = state, revision = connectionRevision;
    const expectedControl = { targetC: state.control.targetC, externalEnabled: state.control.externalEnabled };
    const expectedNative = action === 'set' ? state.native[fields.field]?.value : null;
    const checkRequest = () => {
      if (request && (request.signal.aborted || !request.isAuthorized())) throw conflict('The heat-pump request is no longer authorized.');
      if (revision !== connectionRevision || state?.deviceId !== deviceId || state.bootId !== bootId)
        throw conflict('The heat-pump controller connection changed. Try again.');
    };
    const checkSettings = () => {
      if (state.control.targetC !== expectedControl.targetC || state.control.externalEnabled !== expectedControl.externalEnabled
        || action === 'set' && (state.native[fields.field]?.value !== expectedNative
          || !freshField(state.native[fields.field], clock(), settings.maxAgeMs)
          || state.nativeDeadlines[fields.field] <= monotonicClock()
          || fields.field !== 'targetC' && (!state.manualControls?.includes(fields.field)
            || !garageNativeOptions(state.nativeOptions)[fields.field]?.includes(fields.value))
          || fields.field === 'targetC' && (state.control.frostRescue
            || state.native.mode?.value === 'heat' && (state.control.frostActive || state.control.externalEnabled))))
        throw conflict('The native setting or control ownership changed while the command was waiting.');
    };
    checkRequest();
    if (mayWait) {
      // A replacement normally follows shortly after expiry. Keep the explicit
      // request in memory until a fresh, admitted status can authorize it.
      const timeout = AbortSignal.timeout(5_000);
      const signal = AbortSignal.any([request.signal, timeout]);
      while (reasons.length) {
        try { await delay(100, undefined, { signal }); }
        catch (error) { if (!signal.aborted) throw error; }
        checkRequest();
        if (timeout.aborted) throw conflict('The heat-pump controller did not become ready. Try again.');
        now = Math.max(now, clock());
        reasons = blockers(now);
        const blocker = reasons.find(reason => reason !== challengeReason && reason !== pendingTimeReason);
        if (blocker) throw conflict(blocker);
        checkSettings();
      }
    }
    const command = { schema: SHELLY_CN105_CONTRACT, bootId, challenge: state.challenge,
      commandId: randomUUID(), action, ...fields };
    const cancellation = new AbortController();
    const expiresAt = Math.min(now + 30_000, state.challengeExpiresAt - 1000);
    const elapsedEnd = Math.min(monotonicClock() + 30_000, state.challengeDeadline - 1000);
    usedChallenge = state.challenge;
    const receipt = { commandId: command.commandId, action, ...fields, requestedAt: now, status: 'published', reason: null };
    lastCommand = receipt;
    changed();
    if (!challengeFresh(clock())) {
      updateCommand({ status: 'rejected', reason: 'The command challenge expired before sending. Wait for fresh controller status.' });
      changed();
      throw Object.assign(new Error(lastCommand.reason), { statusCode: 409 });
    }
    const publication = { cancellation, receipt };
    publications.add(publication);
    let recordingDeadlineExpired = false;
    const timer = setTimeout(() => { recordingDeadlineExpired = true; cancellation.abort(); },
      Math.max(0, Math.min(expiresAt - clock(), elapsedEnd - monotonicClock())));
    const beforePublish = () => {
      checkRequest();
      const blocked = blockers(clock(), receipt);
      if (cancellation.signal.aborted || lastCommand !== receipt || receipt.status !== 'published'
        || clock() >= expiresAt || monotonicClock() >= elapsedEnd || blocked.length
        || state.challenge !== command.challenge)
        throw conflict(blocked[0] ?? 'The command is no longer current.');
      checkSettings();
    };
    const onFirstWrite = () => {
      dispatched.set(receipt, { at: clock(), controlChanged: action === 'control'
        && (fields.targetC !== expectedControl.targetC || fields.externalEnabled !== expectedControl.externalEnabled) });
    };
    const signal = request ? AbortSignal.any([cancellation.signal, request.signal]) : cancellation.signal;
    try { await transport.send(command, { beforePublish, onFirstWrite, signal,
      recordingDeadlineExpired: () => recordingDeadlineExpired }); }
    catch {
      // Device results and matching durable readback outrank a late transport
      // error. Never replace their receipt or mutate a newer explicit request.
      if (pending(receipt)) {
        Object.assign(receipt, { status: 'uncertain', reason: 'Command delivery is unconfirmed.' });
        if (lastCommand === receipt) changed();
      }
      if (!['applied', 'native-confirmed'].includes(receipt.status))
        throw Object.assign(new Error(receipt.reason ?? 'Command delivery is unconfirmed.'), { statusCode: 503 });
    } finally { clearTimeout(timer); publications.delete(publication); cancellation.abort(); }
    return clone(receipt);
  }
  function invalidateTelemetry(reason, at, emit = onObservation) {
    minimumTelemetryAt = Math.max(minimumTelemetryAt, at);
    for (const [signal, row] of Object.entries(latest)) {
      if (recordedTelemetry.has(signal) && row.diagnosticAvailable)
        emit({ source: 'garage-adapter', device: 'garage-heat-pump', signal, value: null,
          unit: typeof row.value === 'boolean' ? 'state' : row.unit, sourceTime: at, receivedAt: at,
          quality: [reason, 'unavailable'], raw: { usableForControl: false } });
      latest[signal] = { ...row, diagnosticAvailable: false, usable: false,
        quality: [...new Set([...row.quality, reason])] };
    }
    if (faultRaw !== null) {
      faultRaw = null; onEquipmentDiagnostic({ value: null, status: 'unavailable', quality: [reason] }, at, snapshot());
    }
  }
  function withdrawState(before, reason, at, emit = onObservation) {
    for (const signal of ['garage_room_target', 'garage_effective_target', 'garage_external_enabled',
      'garage_frost_active', 'garage_frost_available', 'garage_native_power'])
      emit({ source: 'garage-adapter', device: before.deviceId, signal, value: null,
        unit: ['garage_room_target', 'garage_effective_target'].includes(signal) ? 'degC' : 'state',
        sourceTime: at, receivedAt: at, quality: [reason, 'unavailable'],
        recordingPolicy: 'change-only', raw: { usableForControl: false } });
  }
  function receive(topic, payload, packet = {}, receivedAt = clock(), admittedAt) {
    if (!topics.includes(topic) || stopped || !connected || !subscribed) return false;
    const value = decodeGarageEnvelope(payload, { receivedAt, schema: SHELLY_CN105_CONTRACT });
    if (!value || packet.retain || packet.dup) return false;
    const clocks = [value.observedAt, value.readback?.measuredAt,
      ...Object.values(value.native ?? {}).map(field => field?.measuredAt),
      ...Object.values(value.fields ?? {}).map(field => field?.measuredAt)].filter(finiteTime);
    const pendingClock = clocks.filter(at => classifySourceTime({ sourceTime: at, receivedAt, now: receivedAt }).status === 'pending');
    if (admittedAt === undefined && (pendingClock.length || pendingTime.size)) {
      if (pendingTime.defer(++pendingSequence, { topic, payload, packet }, {
        sourceTime: pendingClock.length ? Math.max(...pendingClock) : value.observedAt, receivedAt })) return false;
    }
    const evaluatedAt = admittedAt ?? receivedAt;
    if (!validateAdmittedSourceTime({ sourceTime: value.observedAt, receivedAt, admittedAt, now: evaluatedAt })
      || evaluatedAt - Math.min(value.observedAt, receivedAt) >= settings.maxAgeMs) return false;
    const signature = `${value.deviceId}:${value.bootId}`;
    if (retiredBoots.has(signature)) return false;
    const previous = stream[topic];
    if (previous?.signature === signature && value.sequence <= previous.sequence) return false;
    if (activeSignature && activeSignature !== signature) {
      retiredBoots.add(activeSignature);
      if (retiredBoots.size > 16) retiredBoots.delete(retiredBoots.values().next().value);
      invalidateTelemetry('Heat-pump controller restarted', receivedAt);
      state = null; latest = {}; telemetryDeadlines = {}; recordingAges = {};
      electrical.reset('Heat-pump controller restarted'); usedChallenge = null;
      if (pending(lastCommand)) updateCommand({ status: 'uncertain', reason: 'The heat-pump controller restarted.' });
    }
    if (lastObservedState && lastObservedState.deviceId !== value.deviceId) lastCommand = null;
    if (topic === settings.stateTopic) {
      const control = decodeGarageControl(value.control), challenge = decodeGarageChallenge(value.challenge);
      if (!control || !value.native || typeof value.health?.nativeFresh !== 'boolean' || typeof value.readback?.complete !== 'boolean'
        || !challenge) return false;
      const native = Object.fromEntries(Object.entries(GARAGE_NATIVE_SETTINGS).map(([key, definition]) => {
        const field = measured(value.native[key], receivedAt, admittedAt);
        return [key, field && (definition.values ? definition.values.includes(field.value)
          : Number.isFinite(field.value) && field.value >= 10 && field.value <= 31) ? field : null];
      }));
      const pumpClock = measured({ value: true, measuredAt: value.readback.measuredAt, ageMs: value.readback.ageMs }, receivedAt, admittedAt);
      const receivedMonotonic = monotonicClock();
      const nativeDeadlines = Object.fromEntries(Object.keys(native).map(key => [key,
        Math.min(receivedMonotonic + remainingFreshness(value.native[key], receivedAt, value.observedAt, admittedAt),
          native[key]?.measuredAt === state?.native[key]?.measuredAt && native[key]?.value === state?.native[key]?.value
            ? state?.nativeDeadlines[key] ?? Infinity : Infinity)]));
      const powerRecordingAge = Math.min(recordingAgeFor(native.power?.measuredAt,
        remainingFreshness(value.native.power, receivedAt, value.observedAt, admittedAt), evaluatedAt),
        native.power?.measuredAt === state?.native.power?.measuredAt && native.power?.value === state?.native.power?.value
          ? recordingAges.garage_native_power ?? Infinity : Infinity);
      recordingAges.garage_native_power = powerRecordingAge;
      const pumpDeadline = Math.min(receivedMonotonic + remainingFreshness(value.readback, receivedAt, value.observedAt, admittedAt),
        pumpClock?.measuredAt === state?.health.pump?.measuredAt ? state?.pumpDeadline ?? Infinity : Infinity);
      const remaining = Math.max(0, challenge.expiresInMs - (evaluatedAt - Math.min(receivedAt, value.observedAt)));
      const sameChallenge = state?.challenge === challenge.value;
      const challengeExpiresAt = Math.min(evaluatedAt + remaining, sameChallenge ? state.challengeExpiresAt : Infinity);
      const challengeDeadline = Math.min(monotonicClock() + remaining, sameChallenge ? state.challengeDeadline : Infinity);
      state = { deviceId: value.deviceId, bootId: value.bootId, observedAt: value.observedAt, receivedAt, retained: false,
        ...(admittedAt !== undefined ? { admittedAt } : {}),
        statusDeadline: receivedMonotonic + settings.maxAgeMs - (evaluatedAt - Math.min(value.observedAt, receivedAt)),
        control, native, nativeDeadlines, pumpDeadline,
        nativeOptions: value.capabilities?.manualOptions,
        manualControls: value.capabilities?.manualControls,
        health: { device: { value: true, measuredAt: value.observedAt }, driver: { value: true, measuredAt: value.observedAt },
          pump: { value: value.health.nativeFresh === true && value.readback.complete === true && pumpClock !== null,
            measuredAt: pumpClock?.measuredAt ?? value.observedAt } },
        challenge: challenge.value, challengeExpiresAt, challengeDeadline };
      lastObservedState = state;
      if (value.health.nativeFresh !== true) invalidateTelemetry('pump-not-communicating', receivedAt);
      if (native.power) onObservation({ source: 'garage-adapter', device: value.deviceId, signal: 'garage_native_power',
        value: native.power.value === 'on' ? 1 : 0, unit: 'state', sourceTime: native.power.measuredAt, receivedAt,
        quality: nativeDeadlines.power > receivedMonotonic ? ['good'] : ['stale'],
        raw: { usableForControl: false, contractVersion: SHELLY_CN105_CONTRACT,
          ...(sourceTimeAdmission({ sourceTime: native.power.measuredAt, receivedAt, now: evaluatedAt, deferred: admittedAt !== undefined }) ? {
            timeAdmission: sourceTimeAdmission({ sourceTime: native.power.measuredAt, receivedAt, now: evaluatedAt, deferred: admittedAt !== undefined }) } : {}),
          reportIntervalMs: powerRecordingAge, reportGraceMs: 0 } });
      // The Bluetooth input is live diagnostic readback of the rear feed (or a
      // temporary commissioning sensor), not another temperature history stream.
      for (const [name, signal, unit] of [['targetC', 'garage_room_target', 'degC'],
        ['effectiveTargetC', 'garage_effective_target', 'degC'], ['externalEnabled', 'garage_external_enabled', 'state'],
        ['frostActive', 'garage_frost_active', 'state'], ['frostAvailable', 'garage_frost_available', 'state']]) {
        onObservation({ source: 'garage-adapter', device: value.deviceId, signal,
          value: typeof control[name] === 'boolean' ? Number(control[name]) : control[name], unit,
          sourceTime: value.observedAt, receivedAt,
          quality: control[name] === null ? ['unknown'] : ['good'],
          recordingPolicy: 'change-only',
          raw: { usableForControl: false, contractVersion: SHELLY_CN105_CONTRACT,
            ...(sourceTimeAdmission({ sourceTime: value.observedAt, receivedAt, now: evaluatedAt, deferred: admittedAt !== undefined }) ? {
              timeAdmission: sourceTimeAdmission({ sourceTime: value.observedAt, receivedAt, now: evaluatedAt, deferred: admittedAt !== undefined }) } : {}),
            reportIntervalMs: 10_000, reportGraceMs: Math.max(0, settings.maxAgeMs - 10_000) } });
      }
      const result = value.result;
      const success = lastCommand?.action === 'control' ? 'applied' : 'native-confirmed';
      if (lastCommand && !awaitingDispatch(lastCommand) && result?.commandId === lastCommand.commandId
        && (pending(lastCommand) || lastCommand.status === 'uncertain')
        && ([success, 'rejected', 'failed'].includes(result.status)
          || pending(lastCommand) && ['accepted', 'uncertain'].includes(result.status)))
        updateCommand({ status: result.status, reason: typeof result.reason === 'string' ? result.reason : null,
          ...(result.status === 'native-confirmed' ? { nativeConfirmedAt: value.observedAt } : {}) });
      // A changed durable target can be verified after a lost result packet.
      // A pre-existing matching target needs the controller's command result.
      const dispatch = dispatched.get(lastCommand);
      if (pending(lastCommand) && dispatch?.controlChanged && value.observedAt >= dispatch.at && control.targetC === lastCommand.targetC
        && control.externalEnabled === lastCommand.externalEnabled)
        updateCommand({ status: 'applied', reason: null });
    } else {
      if (!value.fields || typeof value.fields !== 'object') return false;
      for (const [name, definition] of Object.entries(GARAGE_FIELDS)) {
        if (!Object.hasOwn(value.fields, name)) continue;
        const field = decodeGarageField(value.fields[name], definition, { receivedAt, observedAt: value.observedAt, admittedAt, retained: false,
          maxAgeMs: settings.maxAgeMs, bootId: value.bootId, schema: SHELLY_CN105_CONTRACT });
        if (field.sourceTime !== null && field.sourceTime < minimumTelemetryAt) {
          field.diagnosticAvailable = false; field.usable = false; field.quality.push('pre-connection-observation');
        }
        const before = latest[definition.signal];
        const previousRecordingAge = recordingAges[definition.signal];
        const sameMeasurement = before?.sourceTime === field.sourceTime && before?.value === field.value;
        const remaining = remainingFreshness(value.fields[name], receivedAt, value.observedAt, admittedAt);
        const recordingAge = Math.min(recordingAgeFor(field.sourceTime, remaining, evaluatedAt),
          sameMeasurement ? previousRecordingAge ?? Infinity : Infinity);
        const deadline = Math.min(monotonicClock() + remaining,
          sameMeasurement ? telemetryDeadlines[definition.signal] ?? Infinity : Infinity);
        if (deadline <= monotonicClock()) {
          field.diagnosticAvailable = false; field.usable = false;
          if (!field.quality.includes('stale')) field.quality.push('stale');
        }
        latest[definition.signal] = field;
        recordingAges[definition.signal] = recordingAge;
        telemetryDeadlines[definition.signal] = deadline;
        if (definition.signal === 'garage_native_fault_raw' && field.diagnosticAvailable && field.value !== faultRaw) {
          faultRaw = field.value; onEquipmentDiagnostic({ value: faultRaw, status: 'observed', quality: [...field.quality] }, receivedAt, snapshot());
        }
        if (recordedTelemetry.has(definition.signal) && (field.diagnosticAvailable || before?.diagnosticAvailable)
          && (!before || field.sourceTime !== before.sourceTime || field.value !== before.value
            || recordingAge !== previousRecordingAge || JSON.stringify(field.quality) !== JSON.stringify(before.quality)))
          onObservation({ ...field, value: field.diagnosticAvailable ? definition.boolean ? Number(field.value) : field.value : null,
            unit: definition.boolean ? 'state' : field.unit, sourceTime: field.diagnosticAvailable ? field.sourceTime : receivedAt, source: 'garage-adapter', device: 'garage-heat-pump',
            raw: { usableForControl: false, contractVersion: SHELLY_CN105_CONTRACT,
              ...(field.diagnosticAvailable && field.timeAdmission ? { timeAdmission: field.timeAdmission } : {}),
              reportIntervalMs: recordingAge,
              reportGraceMs: 0, diagnosticAvailable: field.diagnosticAvailable,
              supported: field.supported, retained: false, meterScope: field.meterScope, provisional: false,
              accuracyVerified: field.accuracyVerified, timeBasis: field.timeBasis } });
        electrical.receive(field);
      }
    }
    activeSignature = signature; stream[topic] = { signature, sequence: value.sequence }; changed(); return true;
  }
  return { topics, receive, snapshot, status, nativeControls, tick: now => pendingTime.drain(now),
    setControl(input, now = clock(), request) {
      if (!input || Object.keys(input).sort().join(',') !== 'externalEnabled,targetC'
        || !validTarget(input.targetC) || typeof input.externalEnabled !== 'boolean') throw new Error('Choose a valid room temperature target.');
      return send('control', input, now, request);
    },
    setNativeSetting(input, now = clock(), request) {
      const fields = validateGarageNativeSetting(input, .5);
      const setting = nativeControls(now, Boolean(request)).settings[fields.setting];
      if (!setting?.available) throw Object.assign(new Error(setting?.reason ?? 'Native setting is unavailable.'), { statusCode: 409 });
      const choices = setting.values;
      if (choices && !choices.includes(fields.value)) throw new Error('The heat pump does not support this setting.');
      return send('set', { field: fields.setting, value: fields.value }, now, request);
    },
    setConnected(value) {
      if (stopped || connected === Boolean(value)) return;
      connectionRevision++;
      for (const publication of publications) publication.cancellation.abort();
      pendingTime.clear();
      const before = state;
      if (!value) invalidateTelemetry('mqtt-disconnected', clock());
      minimumTelemetryAt = seenConnection ? clock() : 0;
      connected = Boolean(value);
      if (connected) seenConnection = true; state = null; stream = {}; subscribed = true; usedChallenge = null;
      electrical.reset('MQTT connection changed');
      if (!connected && before) withdrawState(before, 'mqtt-disconnected', clock());
      if (!connected && pending(lastCommand)) updateCommand({ status: 'uncertain', reason: 'MQTT disconnected.' });
      changed();
    },
    /** Orderly shutdown ends recorded transport evidence as a disconnect does,
     * through the caller's final writer, and stops reception. Unlike a
     * disconnect it leaves command outcome and restoration state unchanged. */
    withdraw(reason, emit) {
      if (stopped || !connected) return;
      const at = clock();
      connected = false;
      invalidateTelemetry(reason, at, emit);
      if (state) withdrawState(state, reason, at, emit);
    },
    subscriptionFailed() { connectionRevision++; pendingTime.clear(); subscribed = false; for (const publication of publications) publication.cancellation.abort(); changed(); },
    async close() { connectionRevision++; pendingTime.clear(); stopped = true; connected = false; for (const publication of publications) publication.cancellation.abort(); changed(); },
  };
}
