import { randomUUID } from 'node:crypto';
import { garageSettings } from './settings.js';
import { decodeGarageEnvelope } from './contract.js';
import { createSourceTimePending } from '../acquisition/source-time-pending.js';
import { classifySourceTime, sourceTimeAdmission, validateAdmittedSourceTime } from '../domain/time-evidence.js';

export const GARAGE_SENDER_CONTRACT = 'stmq-garage-sender/v1';
const CONFIGURATION_TIMEOUT_MS = 30_000;
const CONFIGURATION_ATTEMPTS = 2;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const topic = value => typeof value === 'string' && value.length <= 1024 && !/[+#\u0000]/.test(value);
export function garageSenderSettings(input = {}) {
  if (!object(input) || Object.keys(input).some(key => !['stateTopic', 'commandTopic', 'maxAgeMs'].includes(key)))
    throw new Error('Unsupported Garage sender settings.');
  const value = { stateTopic: '', commandTopic: '', maxAgeMs: 180_000, ...input };
  if (!topic(value.stateTopic) || !topic(value.commandTopic) || value.commandTopic && !value.stateTopic
    || value.stateTopic && value.stateTopic === value.commandTopic
    || !Number.isSafeInteger(value.maxAgeMs) || value.maxAgeMs < 30_000 || value.maxAgeMs > 600_000)
    throw new Error('Garage sender requires distinct exact topics and a 30–600 second maximum age.');
  return value;
}
export function validateSenderProtectionSettings(input) {
  const expected = Object.keys(garageSettings().protection).sort().join(',');
  if (!object(input) || Object.keys(input).sort().join(',') !== expected)
    throw new Error('Send the complete current freeze-protection settings.');
  return garageSettings({ protection: input }).protection;
}
function protectionState(value) {
  if (!object(value) || typeof value.available !== 'boolean' || typeof value.active !== 'boolean'
    || !(value.minTargetC === null || Number.isFinite(value.minTargetC) && value.minTargetC >= 0 && value.minTargetC <= 31)
    || !(value.reason === null || typeof value.reason === 'string' && value.reason.length <= 200)
    || !object(value.locations)) return null;
  const locations = {};
  for (const name of ['rear', 'front']) {
    const row = value.locations[name];
    if (!object(row) || typeof row.uncertain !== 'boolean'
      || !['airC', 'estimatedC'].every(key => row[key] === null || Number.isFinite(row[key]) && row[key] >= -60 && row[key] <= 70)) return null;
    if (row.remainingKjPerM != null && (!Number.isFinite(row.remainingKjPerM) || row.remainingKjPerM < 0)) return null;
    locations[name] = { airC: row.airC, estimatedC: row.estimatedC, uncertain: row.uncertain,
      remainingKjPerM: row.uncertain ? null : row.remainingKjPerM ?? null };
  }
  return { available: value.available, active: value.active, minTargetC: value.minTargetC, reason: value.reason, locations };
}

const identity = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f]/.test(value);
const time = value => Number.isSafeInteger(value) && value >= 0;
export function validateGarageSenderSnapshot(value) {
  if (value == null) return value;
  const invalid = () => { throw new Error('Unsupported saved Garage sender state; start a fresh development database.'); };
  if (!object(value) || Object.keys(value).sort().join(',') !== 'lastCommand,schema,state,version'
    || value.version !== 1 || value.schema !== GARAGE_SENDER_CONTRACT) invalid();
  let state = value.state;
  if (state !== null) {
    if (!object(state) || Object.keys(state).filter(key => key !== 'admittedAt').sort().join(',') !== 'bootId,challenge,config,deviceId,observedAt,protection,receivedAt,retained,sequence'
      || !identity(state.deviceId) || !identity(state.bootId) || !identity(state.challenge)
      || !time(state.sequence) || !time(state.observedAt) || !time(state.receivedAt)
      || !validateAdmittedSourceTime({ sourceTime: state.observedAt, receivedAt: state.receivedAt, admittedAt: state.admittedAt })
      || typeof state.retained !== 'boolean') invalid();
    let config;
    try { config = validateSenderProtectionSettings(state.config); } catch { invalid(); }
    const protection = protectionState(state.protection);
    if (!protection) invalid();
    state = { ...state, config, protection };
  }
  const command = value.lastCommand;
  if (command !== null && (!object(command)
    || Object.keys(command).sort().join(',') !== 'commandId,reason,requestedAt,status'
    || !identity(command.commandId) || !time(command.requestedAt)
    || !['published', 'applied', 'rejected', 'failed', 'uncertain'].includes(command.status)
    || !(command.reason === null || typeof command.reason === 'string' && command.reason.length <= 200))) invalid();
  return { ...value, state };
}

/** Only the loaded installation configuration can request sender settings.
 * BLE protection and the pipe estimate continue independently of ST-MQ. */
export function createGarageSender({ settings: input = {}, protection = garageSettings().protection,
  enabled = false, publish, clock = Date.now, canControl = () => true,
  onState = () => {}, onObservation = () => {}, persisted = null, defer = action => action(),
  monotonicClock = () => performance.now() } = {}) {
  const settings = garageSenderSettings(input);
  const configuredSettings = validateSenderProtectionSettings(protection);
  validateGarageSenderSnapshot(persisted);
  let connected = false, closed = false, state = null, usedChallenge = null, lastCommand = null;
  let pending = null, attempts = 0, stoppedReason = null, matched = false;
  const publications = new Set();
  let stateDeadline = -Infinity;
  let pendingSequence = 0;
  const pendingTime = createSourceTimePending({ clock, monotonicClock, dispatch: defer, ordered: true,
    onReject(_packet, reason) { if (reason !== 'cleared') { stateDeadline = -Infinity; onState(snapshot()); } },
    onReady({ topicName, payload, packet }, receivedAt, admittedAt) { receive(topicName, payload, packet, receivedAt, admittedAt); } });
  const retiredBoots = new Set();
  function snapshot() { return { version: 1, schema: GARAGE_SENDER_CONTRACT, state: state ? structuredClone(state) : null,
    lastCommand: lastCommand ? structuredClone(lastCommand) : null }; }
  const fresh = now => Boolean(connected && state && !state.retained && state.observedAt <= now
    && state.receivedAt <= now && now - Math.min(state.observedAt, state.receivedAt) < settings.maxAgeMs
    && monotonicClock() < stateDeadline);
  const matching = () => Object.keys(configuredSettings).every(key => state?.config[key] === configuredSettings[key]);
  function expire(now) {
    if (!pending || now - pending.requestedAt < CONFIGURATION_TIMEOUT_MS) return;
    pending = null;
    lastCommand = { ...lastCommand, status: 'uncertain', reason: 'The freeze-protection unit did not confirm the settings in time.' };
    onState(snapshot());
  }
  function writeReason() {
    return !enabled ? 'Garage control is disabled in configuration.'
      : !canControl() ? 'This computer is read-only.'
        : !publish || !settings.commandTopic ? 'The freeze-protection settings connection is unavailable.' : null;
  }
  function status(now = clock()) {
    expire(now);
    const available = fresh(now);
    const configuration = !available ? { status: 'unknown', reason: 'Waiting for fresh freeze-protection unit status.' }
      : matching() ? { status: 'confirmed', reason: null }
        : pending ? { status: 'pending', reason: 'Waiting for the freeze-protection unit to report the configured parameters.' }
          : { status: 'mismatch', reason: stoppedReason ?? writeReason()
            ?? (attempts >= CONFIGURATION_ATTEMPTS ? 'The local unit has not confirmed the configured parameters. Apply the reviewed configuration to retry.'
              : 'The local unit reports different parameters. Waiting to apply the loaded configuration.') };
    return { available, configuredSettings: structuredClone(configuredSettings), configuration: { ...configuration, attempts },
      observedAt: state?.observedAt ?? null, receivedAt: state?.receivedAt ?? null,
      settings: available ? structuredClone(state.config) : null,
      protection: available ? structuredClone(state.protection) : null, result: lastCommand ? structuredClone(lastCommand) : null };
  }
  async function reconcile(now = clock()) {
    expire(now);
    if (!fresh(now) || pendingTime.size || matching() || writeReason() || pending || stoppedReason
      || attempts >= CONFIGURATION_ATTEMPTS || usedChallenge === state.challenge) return;
    const command = { schema: GARAGE_SENDER_CONTRACT, bootId: state.bootId, challenge: state.challenge,
      commandId: randomUUID(), action: 'configure', config: structuredClone(configuredSettings) };
    const deviceId = state.deviceId, elapsedEnd = monotonicClock() + CONFIGURATION_TIMEOUT_MS;
    const cancellation = new AbortController();
    usedChallenge = state.challenge; attempts++;
    pending = { commandId: command.commandId, requestedAt: now, deviceId: state.deviceId, bootId: state.bootId };
    lastCommand = { commandId: command.commandId, requestedAt: now, status: 'published', reason: null };
    onState(snapshot());
    publications.add(cancellation);
    let recordingDeadlineExpired = false;
    const timer = setTimeout(() => { recordingDeadlineExpired = true; cancellation.abort(); }, CONFIGURATION_TIMEOUT_MS);
    const beforePublish = () => {
      if (cancellation.signal.aborted || closed || !fresh(clock()) || pendingTime.size || writeReason()
        || clock() - now >= CONFIGURATION_TIMEOUT_MS || monotonicClock() >= elapsedEnd
        || pending?.commandId !== command.commandId || state.deviceId !== deviceId
        || state.bootId !== command.bootId || state.challenge !== command.challenge || matching())
        throw new Error('Control of the freeze-protection settings changed while waiting.');
    };
    try { await publish(settings.commandTopic, JSON.stringify(command),
      { qos: 0, retain: false, noReplay: true, beforePublish, signal: cancellation.signal,
        recordingContext: 'garage-protection', recordingKind: 'mutation', recordingDeadlineExpired: () => recordingDeadlineExpired }); }
    catch {
      // A delayed publish failure cannot overwrite a newer command or readback.
      if (pending?.commandId !== command.commandId) return;
      lastCommand = { ...lastCommand, status: 'uncertain', reason: 'Delivery of the freeze-protection settings is unconfirmed.' };
      onState(snapshot());
    } finally { clearTimeout(timer); publications.delete(cancellation); cancellation.abort(); }
  }
  function receive(topicName, payload, packet = {}, receivedAt = clock(), admittedAt) {
    if (!connected || topicName !== settings.stateTopic) return false;
    const value = decodeGarageEnvelope(payload, { receivedAt, schema: GARAGE_SENDER_CONTRACT });
    if (!value) return false;
    if (!packet.retain && admittedAt === undefined
      && (classifySourceTime({ sourceTime: value.observedAt, receivedAt, now: receivedAt }).status === 'pending' || pendingTime.size)) {
      if (pendingTime.defer(++pendingSequence, { topicName, payload, packet }, { sourceTime: value.observedAt, receivedAt })) return false;
    }
    const evaluatedAt = admittedAt ?? receivedAt;
    if (!validateAdmittedSourceTime({ sourceTime: value.observedAt, receivedAt, admittedAt, now: evaluatedAt })
      || evaluatedAt - Math.min(value.observedAt, receivedAt) >= settings.maxAgeMs
      || typeof value.challenge !== 'string' || !value.challenge || value.challenge.length > 128) return false;
    let config;
    try { config = validateSenderProtectionSettings(value.config); } catch { return false; }
    const protection = protectionState(value.protection);
    if (!protection) return false;
    const identity = `${value.deviceId}:${value.bootId}`;
    if (retiredBoots.has(identity)) return false;
    if (state && value.deviceId === state.deviceId && value.bootId === state.bootId && value.sequence <= state.sequence) return false;
    if (state && `${state.deviceId}:${state.bootId}` !== identity) {
      retiredBoots.add(`${state.deviceId}:${state.bootId}`); usedChallenge = null;
      if (retiredBoots.size > 16) retiredBoots.delete(retiredBoots.values().next().value);
      if (pending) {
        pending = null;
        lastCommand = { ...lastCommand, status: 'uncertain', reason: 'The freeze-protection unit restarted.' };
      }
    }
    state = { deviceId: value.deviceId, bootId: value.bootId, sequence: value.sequence,
      observedAt: value.observedAt, receivedAt, ...(admittedAt !== undefined ? { admittedAt } : {}),
      retained: packet.retain === true, challenge: value.challenge, config, protection };
    stateDeadline = monotonicClock() + settings.maxAgeMs - (evaluatedAt - Math.min(value.observedAt, receivedAt));
    if (!packet.retain && pending && pending.deviceId === state.deviceId && pending.bootId === state.bootId
      && value.result?.commandId === pending.commandId && ['applied', 'rejected', 'failed'].includes(value.result.status)) {
      lastCommand = { ...lastCommand, status: value.result.status, reason: value.result.reason ?? null };
      if (value.result.status !== 'applied') {
        pending = null;
        stoppedReason = 'The local unit could not apply the configured parameters. Check its reported settings and apply the reviewed configuration to retry.';
      }
    }
    if (!packet.retain) {
      if (matching()) { pending = null; stoppedReason = null; matched = true; }
      else if (matched) { attempts = 0; stoppedReason = null; matched = false; }
    }
    onState(snapshot());
    if (!packet.retain) for (const location of ['rear', 'front']) {
      const row = protection.locations[location];
      onObservation({ source: 'garage-sender', device: value.deviceId, signal: `garage_pipe_${location}_temperature`,
        value: row.uncertain ? null : row.estimatedC, unit: 'degC', sourceTime: value.observedAt, receivedAt,
        quality: row.uncertain || row.estimatedC === null ? ['unknown'] : ['estimated'],
        raw: { usableForControl: false, estimated: true, schema: GARAGE_SENDER_CONTRACT,
          ...(sourceTimeAdmission({ sourceTime: value.observedAt, receivedAt, now: evaluatedAt, deferred: admittedAt !== undefined }) ? {
            timeAdmission: sourceTimeAdmission({ sourceTime: value.observedAt, receivedAt, now: evaluatedAt, deferred: admittedAt !== undefined }) } : {}),
          reportIntervalMs: 30_000, reportGraceMs: settings.maxAgeMs - 30_000 } });
    }
    void reconcile(evaluatedAt).catch(() => {});
    return true;
  }
  return { topics: settings.stateTopic ? [settings.stateTopic] : [], receive, snapshot, status, reconcile, tick: now => pendingTime.drain(now),
    setConnected(value) { pendingTime.clear(); for (const publication of publications) publication.abort(); connected = !closed && Boolean(value); state = null; usedChallenge = null; },
    subscriptionFailed() { pendingTime.clear(); connected = false; for (const publication of publications) publication.abort(); },
    async close() { pendingTime.clear(); closed = true; connected = false; for (const publication of publications) publication.abort(); pending = null; },
  };
}
