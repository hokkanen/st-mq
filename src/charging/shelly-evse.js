import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { shellyCurrentLimit, vehiclePilotLimit } from './shelly-limit.js';
import { createMqttAdmission } from '../acquisition/mqtt-admission.js';
import { shellyProfile, supportedShellyStates } from './shelly-profile.js';
import { chargingPlanInputsUnavailable } from './plan-inputs.js';
import { validShellyDeviceHold, shellyDevicePermission, validShellyCompatibility, compatibilityScope,
  compatibilityPermission, compatibilityStart, compatibilityRecovery, compatibilityEvent, compatibilityDebit,
  compatibilityAcknowledgedStart, validShellyBootState, validShellyBootSample, validShellyBootEpoch, shellyBootInterval,
  classifyShellyBoot, shellyRebootBaseline, shellyRebootSettings, SHELLY_REBOOT_ROLES,
  SHELLY_REBOOT_OUTCOMES, validShellyRebootIntent, isShellyRebootBaseline,
  isShellyUntimedPermission, validShellyUntimedPermission, isShellyUntimedRebootBaseline } from './shelly-compatibility.js';
import { chargingDeviceInfo } from './device-info.js';
import { classifySourceTime, validateAdmittedSourceTime, sourceTimeAdmission } from '../domain/time-evidence.js';
import { createSourceTimePending } from '../acquisition/source-time-pending.js';
import { createControlAttempt } from '../storage/control-attempt.js';
import { createShellyRpcDiagnostics, shellyRpcReplyOutcome } from './shelly-rpc-diagnostics.js';
import { shellyCommandChecked, shellyCommandCheckDelay, shellySettingSince, shellyUnansweredEcho } from './shelly-command-check.js';
import { validShellyCommandClock, shellyCommandWindow, shellyCommandEventTime,
  shellyCommandSettingTime } from './shelly-command-clock.js';
const finite = Number.isFinite;
const copy = value => structuredClone(value);
const TYPES = { current_limit: 'Number', start_charging: 'Boolean', work_state: 'Enum', phase_info: 'Object' };
const PERMISSION_EVENT_LIMIT = 64;
const RPC_TIMEOUT_MS = 10000;
const PHASE_KEYS = ['phase_a', 'phase_b', 'phase_c'];
const MUTATIONS = new Set(['Number.Set', 'Boolean.Set', 'Schedule.Update']);
const METHODS = new Set(['Sys.GetStatus', 'Shelly.GetDeviceInfo', 'Shelly.GetComponents', 'Service.GetConfig', 'Service.GetStatus', 'Schedule.List', ...Object.values(TYPES).map(type => `${type}.GetConfig`), ...Object.values(TYPES).map(type => `${type}.GetStatus`), ...MUTATIONS]);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = code => Object.assign(new Error(code), { code });
export function shellyAssociation(config, broker) {
  return hash(['shelly-evse-v2', config.deviceId, config.profile, config.topicPrefix, config.serviceId,
    config.associationVersion, config.phaseMap, broker?.address, broker?.user]);
}

const phaseReadingError = value => !value || !PHASE_KEYS.every(key => ['voltage', 'current', 'power'].every(field => finite(value[key]?.[field]) && value[key][field] >= 0))
  || !finite(value.total_power) || value.total_power < 0 || !finite(value.total_act_energy) || value.total_act_energy < 0
  ? 'invalid-evse-electrical-units'
  : value.total_power > 90 || PHASE_KEYS.some(key => value[key].voltage > 300 || value[key].current > 100 || value[key].power > 30)
    ? 'invalid-evse-electrical-range' : null;
function acquisitionMeaning(state) {
  const { boot, ...rest } = state;
  // The uptime anchor is a replaceable restart checkpoint. Its advancement
  // piggybacks on new acquisition evidence rather than creating a heartbeat.
  const { anchor, ...bootMeaning } = boot ?? {};
  return { ...rest, ...(boot ? { boot: bootMeaning } : {}), fields: Object.fromEntries(Object.entries(state.fields).map(([role, field]) => {
    const { receivedAt, readback, ...native } = field;
    if (readback) {
      const { requestedAt, receivedAt, admittedAt, ...source } = readback;
      native.readback = source;
    }
    return [role, native];
  })) };
}
const validPermissionEvent = event => event && typeof event === 'object' && !Array.isArray(event)
  && Object.keys(event).filter(key => key !== 'admittedAt').length === 8
  && Object.keys(event).every(key => ['sequence', 'eventAt', 'receivedAt', 'valueUpdatedAt', 'value', 'commandSource', 'sessionId', 'connectedAt', 'admittedAt'].includes(key))
  && Number.isSafeInteger(event.sequence) && event.sequence > 0
  && event.eventAt > 0 && validateAdmittedSourceTime({ sourceTime: event.eventAt, receivedAt: event.receivedAt, admittedAt: event.admittedAt })
  && (event.valueUpdatedAt === null || validateAdmittedSourceTime({ sourceTime: event.valueUpdatedAt, receivedAt: event.receivedAt, admittedAt: event.admittedAt }))
  && (event.value === null || typeof event.value === 'boolean') && (event.commandSource === null || typeof event.commandSource === 'string')
  && (event.sessionId === null || token(event.sessionId)) && (event.connectedAt === null || time(event.connectedAt));

export function validateShellyAcquisitionState(state, association = state?.association) {
  if (!state || typeof state !== 'object' || Array.isArray(state) || state.version !== 2 || state.association !== association
    || !validShellyBootState(state.boot)
    || Object.values(state.fields ?? {}).some(field => field.bootEpoch !== undefined && (!state.boot || !validShellyBootEpoch(field.bootEpoch))
      || field.rebootBaseline !== undefined && field.rebootBaseline !== field.bootEpoch)
    || Object.entries(state.fields ?? {}).some(([role, field]) => (field.measuredAt === null || field.nativeUpdatedAt !== undefined)
      && (role !== 'start_charging' || !state.boot || !validShellyUntimedPermission(field)
        || field.bootEpoch === state.boot.epoch && !isShellyUntimedRebootBaseline(field, { reboot: state.boot })))
    || state.counter?.bootEpoch !== undefined && (!state.boot || !validShellyBootEpoch(state.counter.bootEpoch))
    || ['checkSession', 'sessionCheck'].some(key => Object.hasOwn(state, key))
    || state.counter && Object.hasOwn(state.counter, 'powerW')
    || Object.keys(state.fields ?? {}).some(role => !Object.hasOwn(TYPES, role))
    || state.fields?.current_limit?.instructionAt !== undefined
      && !validateAdmittedSourceTime({ sourceTime: state.fields.current_limit.instructionAt,
        receivedAt: state.fields.current_limit.receivedAt, admittedAt: state.fields.current_limit.admittedAt })
    || Object.values(state.fields ?? {}).some(field => field?.admittedAt !== undefined
      && !validateAdmittedSourceTime({ sourceTime: field.measuredAt, receivedAt: field.receivedAt, admittedAt: field.admittedAt }))
    || state.notificationRevision !== undefined && (!Number.isSafeInteger(state.notificationRevision) || state.notificationRevision < 0)
    || state.permissionSequence !== undefined && (!Number.isSafeInteger(state.permissionSequence) || state.permissionSequence < 0)
    || state.permissionEvents !== undefined && (!Array.isArray(state.permissionEvents) || state.permissionEvents.length > PERMISSION_EVENT_LIMIT
      || state.permissionEvents.some((event, index) => !validPermissionEvent(event) || event.sequence > (state.permissionSequence ?? 0)
        || index > 0 && event.sequence <= state.permissionEvents[index - 1].sequence))
    || state.permissionOverflow !== undefined && typeof state.permissionOverflow !== 'boolean'
    || state.notificationPending !== undefined && (!state.notificationPending || typeof state.notificationPending !== 'object'
      || Array.isArray(state.notificationPending) || Object.entries(state.notificationPending).some(([role, event]) =>
        !['start_charging', 'current_limit', 'work_state'].includes(role) || !event || typeof event !== 'object'
        || Object.keys(event).filter(key => !['instructionAt', 'admittedAt'].includes(key)).sort().join(',') !== 'commandSource,eventAt,receivedAt,value,valueKnown'
        || event.instructionAt !== undefined && (role !== 'current_limit' || event.instructionAt !== event.eventAt)
        || !validateAdmittedSourceTime({ sourceTime: event.eventAt, receivedAt: event.receivedAt, admittedAt: event.admittedAt }) || typeof event.valueKnown !== 'boolean'
        || event.commandSource !== null && typeof event.commandSource !== 'string'
        || event.value !== null && (role === 'start_charging' ? typeof event.value !== 'boolean'
          : role === 'current_limit' ? !finite(event.value) || event.value < 0 : typeof event.value !== 'string')))
    || state.notificationClocks !== undefined && (!state.notificationClocks || typeof state.notificationClocks !== 'object'
      || Array.isArray(state.notificationClocks) || Object.entries(state.notificationClocks).some(([role, at]) => !TYPES[role] || !time(at)))) throw fail('unsupported-shelly-state');
}

/** EVSE RPC transport, deliberately separate from generic relay equipment. */
export function createShellyEvseAdapter({ config, broker, client, store, engine, clock = Date.now,
  monotonicClock = () => performance.now(), canControl = () => false } = {}) {
  config = shellyProfile(config);
  try { store.writeHealth?.monitorCommands?.('charger2-command'); } catch { /* Passive monitoring. */ }
  const controlAttempt = () => createControlAttempt({ store, context: 'charger2-command' });
  // Reports arrive about every 10.3 seconds with whole-second clocks, so two
  // missed reports span 31 seconds. The cumulative total stays exact across them.
  const meterGapMs = config.maxAgeMs * 2 + 5000;
  const association = shellyAssociation(config, broker), key = `charging:shelly:${association}`;
  const loaded = store.getState(key);
  let state = loaded ?? { version: 2, association, fields: {}, connection: null, counter: null, sessionSequence: 0 };
  validateShellyAcquisitionState(state, association);
  let persistedMeaning = loaded ? acquisitionMeaning(loaded) : null;
  state = copy(state);
  let connected = false, admitted = false, online = false, reportedOffline = false, closed = false, generation = 0, discovered = false, controlReady = false,
    readinessRevision = 0, verifiedReadinessRevision = null;
  let error = null, meterError = null, info = null, service = null, serviceStatus = null, nativeSchedules = null, serviceAt = null, currentConfig = null, polling = null, buffer = [], componentRoles = new Map(), pendingEvents = [];
  let profileSupported = false, currentControlReady = false;
  let device = null, deviceGeneration = null;
  const source = `stmq-evse-${randomUUID()}`, pending = new Map();
  const fieldRevisions = new Map(), fieldGenerations = new Map();
  const notificationBaselines = new Map(), notificationPending = new Map(Object.entries(state.notificationPending ?? {}));
  let notificationRefreshQueued = false;
  let subscriptionStatus = 'disconnected', lastLiveAt = null, readAt = null;
  let lastRpcTimeout = null;
  const rpcRecording = { pending: 0, failed: 0, dropped: 0 };
  const rpcScope = () => ({ generation, bootEpoch: bootCandidate ? null : state.boot?.epoch ?? null,
    reportId: engine.charging?.sessionDiagnostics?.rpcReportId(association, state.connection) ?? null });
  const recordRpc = (code, payload) => {
    if (rpcRecording.pending >= 64) { rpcRecording.dropped++; return; }
    rpcRecording.pending++;
    // Persist transport evidence independently of acquisition admission. A
    // reply from an older connection may be diagnostic evidence but can never
    // resolve a current request. Failed diagnostics do not revoke readiness.
    queueMicrotask(() => {
      const action = () => {
        // The report ID belongs to the request's original physical session,
        // including when that report has closed before the reply arrives.
        if (!engine.charging?.sessionDiagnostics?.recordRpcDiagnostic(code, payload))
          store.event(code, { input: engine.config?.input ?? 'mqtt', chargerId: 'charger2', ...payload }, payload.at);
      };
      const current = () => !closed && canControl();
      try {
        const recording = store.runWrite ? store.runWrite(action, { signal: cancellation.signal, isCurrent: current,
          priority: 'background', bytes: Buffer.byteLength(JSON.stringify(payload)) + Buffer.byteLength(code) })
          : current() ? action() : Promise.reject(fail('evse-offline'));
        Promise.resolve(recording).catch(() => { rpcRecording.failed++; }).finally(() => { rpcRecording.pending--; });
      } catch { rpcRecording.failed++; rpcRecording.pending--; }
    });
  };
  const rpcDiagnostics = createShellyRpcDiagnostics({ clock, monotonicClock, record: recordRpc });
  let systemSample = null, systemMonotonic = null, verifiedSystem = null, bootCandidate = null, rebootRound = null, firstRebootRound = null;
  let rebootIntent = null;
  const rebootPending = () => Boolean(bootCandidate || state.boot?.incident && state.boot.incident.phase !== 'ready');
  let statusObserver = null;
  const cancellation = new AbortController();
  let storagePending = 0;
  const admissionWaiters = new Set();
  let sourcePacketSequence = 0;
  let receivedInputRevision = 0;
  const completedReads = new WeakMap();
  const sourcePending = createSourceTimePending({ clock, ordered: true, limit: 128,
    dispatch(action) {
      const epoch = generation;
      storagePending++;
      return write(() => {
        preserveAdmissionState(true);
        const checkpoint = sourcePending.checkpoint();
        store.afterRollback?.(() => sourcePending.restore(checkpoint));
        action();
      }, { epoch }).catch(cause => {
        if (epoch === generation && !closed) { controlReady = false; readinessRevision++; error = cause.code ?? 'evse-recording-unavailable'; }
        throw cause;
      }).finally(() => { storagePending--; publishStatus(); });
    },
    onReady(packet, receivedAt, evaluatedAt) {
      if (packet.epoch !== generation || closed || !connected) return;
      if (receiveAdmitted(packet.topic, packet.body, packet.metadata, receivedAt, evaluatedAt) === false)
        throw fail('evse-recording-unavailable');
    },
    onReject(packet, reason) {
      if (packet.response && pending.get(packet.responseId) === packet.response) {
        pending.delete(packet.responseId);
        packet.response.reject(fail(reason === 'cleared' ? 'evse-offline' : 'evse-source-clock-unavailable'));
      }
      if (reason !== 'cleared' && packet.response?.method !== 'Sys.GetStatus' && packet.epoch === generation && !closed) {
        controlReady = false; readinessRevision++; error = 'evse-source-clock-unavailable';
        if (reason === 'overflow') eventOverflow = true;
        publishStatus();
      }
    },
  });
  const afterCommit = effect => store.afterCommit ? store.afterCommit(effect) : effect();
  const write = (action, { epoch = generation, bytes = 0 } = {}) => {
    const current = () => !closed && connected && epoch === generation && canControl();
    if (!store.runWrite) {
      if (!current()) return Promise.reject(fail('evse-offline'));
      try { return Promise.resolve(action()); } catch (cause) { return Promise.reject(cause); }
    }
    return store.runWrite(action, { signal: cancellation.signal, isCurrent: current, bytes }).catch(cause => {
      for (const waiter of admissionWaiters) {
        try { waiter.storageFailure?.(cause); } catch { /* Diagnostics cannot change input failure. */ }
      }
      throw cause;
    });
  };
  const publishStatus = () => {
    for (const settled of [...admissionWaiters]) settled();
    if (closed) return;
    // The observer reads an already published snapshot. Its storage failure
    // cannot reject a native reading or interfere with command/readback work.
    afterCommit(() => { try { statusObserver?.()?.catch?.(() => {}); } catch {} });
  };
  const topics = [
    { role: 'RPC responses', topic: `${source}/rpc`, direction: 'subscribe' },
    { role: 'Charger status', topic: `${config.topicPrefix}/events/rpc`, direction: 'subscribe' },
    { role: 'Availability', topic: `${config.topicPrefix}/online`, direction: 'subscribe' },
    { role: 'RPC requests', topic: `${config.topicPrefix}/rpc`, direction: 'publish' },
  ];
  const admission = createMqttAdmission();
  let overflow = false, eventOverflow = false;
  const nativeServiceAvailable = () => serviceStatus?.state === 'running'
    && (serviceStatus.errors === undefined || Array.isArray(serviceStatus.errors) && serviceStatus.errors.length === 0)
    && (serviceStatus.flags === undefined || Array.isArray(serviceStatus.flags) && serviceStatus.flags.length === 0);
  // A failed query closes new command admission. It does not contradict the
  // still-fresh native evidence already committed in this connection. Invalid
  // input/storage failures advance readinessRevision and invalidate that proof.
  const observationServiceReady = () => verifiedReadinessRevision === readinessRevision
    && discovered && profileSupported && service?.id === config.serviceId && nativeServiceAvailable()
    && !eventOverflow && !state.permissionOverflow
    && finite(serviceAt) && clock() >= serviceAt && clock() - serviceAt <= config.maxAgeMs;
  const ready = () => !rebootPending() && controlReady && observationServiceReady() && storagePending === 0 && sourcePending.size === 0
    && (store.canDispatch?.() ?? true);
  const currentReady = () => ready() && currentControlReady;
  function waitForInputAdmission({ deadlineAt = clock() + RPC_TIMEOUT_MS, signal, attempt } = {}) {
    if (!Number.isSafeInteger(deadlineAt)) return Promise.reject(fail('invalid-evse-command'));
    const epoch = generation, remaining = Math.max(0, deadlineAt - clock());
    // This waits only for observations already received by this connection.
    // It sends no query or command, grants no readiness and never renews the
    // caller's action deadline. The caller must revalidate its original scope.
    return new Promise(resolve => {
      let timer, finished = false;
      const finish = value => {
        if (finished) return;
        finished = true; clearTimeout(timer); admissionWaiters.delete(check);
        signal?.removeEventListener('abort', cancelled); attempt?.storageWaiting(false); resolve(value);
      };
      const cancelled = () => finish(false);
      const check = () => {
        if (closed || !connected || epoch !== generation || signal?.aborted
          || !observationServiceReady() || error) { finish(false); return; }
        attempt?.storageWaiting(sourcePending.size === 0 && (storagePending > 0 || store.writePending === true));
        if (clock() >= deadlineAt) { attempt?.expire(); finish(false); return; }
        if (store.writerFailed) { attempt?.notSent('recording-failed'); finish(false); return; }
        if (storagePending === 0 && sourcePending.size === 0 && (store.canDispatch?.() ?? true)) finish(true);
      };
      check.storageFailure = cause => {
        if (!finished && !closed && connected && epoch === generation && !signal?.aborted && canControl()) attempt?.fail(cause);
      };
      admissionWaiters.add(check);
      signal?.addEventListener('abort', cancelled, { once: true });
      timer = setTimeout(() => { attempt?.expire(); finish(false); }, remaining);
      check();
    });
  }
  const identificationCurrentReady = () => observationServiceReady() && currentControlReady
    && Number.isSafeInteger(state.fields.current_limit?.value)
    && state.fields.current_limit.value >= currentConfig.min
    && state.fields.current_limit.value <= Math.min(config.maximumCurrentA, currentConfig.max);
  const persist = () => {
    // Live correlated receipts still pass through normal transaction admission
    // and refresh in-memory readiness. Repeating the exact same source evidence
    // does not need another durable copy of its acquisition checkpoint. Restart
    // always requires fresh discovery/readback in the new transport generation.
    if (isDeepStrictEqual(persistedMeaning, acquisitionMeaning(state))) return;
    const snapshot = copy(state), previous = persistedMeaning, previousAnchor = state.boot?.anchor;
    if (snapshot.boot && !bootCandidate && verifiedSystem?.epoch === snapshot.boot.epoch
      && clock() >= verifiedSystem.sample.receivedAt && clock() - verifiedSystem.sample.receivedAt <= config.maxAgeMs)
      snapshot.boot.anchor = copy(verifiedSystem.sample);
    store.setState(key, snapshot);
    if (state.boot) state.boot.anchor = snapshot.boot.anchor;
    persistedMeaning = acquisitionMeaning(snapshot);
    store.afterRollback?.(() => {
      persistedMeaning = previous;
      if (state.boot && state.boot.epoch === snapshot.boot?.epoch) state.boot.anchor = previousAnchor;
    });
  };
  function scheduleKind(job) {
    const targetsPermission = call => {
      const params = call?.params;
      return ['Boolean.Set', 'Boolean.Toggle'].includes(call?.method)
        && params && typeof params === 'object' && !Array.isArray(params)
        && (params.owner === `service:${config.serviceId}` && params.role === 'start_charging'
          || Number.isSafeInteger(params.id) && componentRoles.get(`boolean:${params.id}`) === 'start_charging');
    };
    // A Schedule.List entry is not evidence of a charging instruction by itself.
    // Maintenance and opaque jobs stay untouched and cannot acquire charging
    // priority. Only a direct reference to this permission establishes scope.
    if (!Array.isArray(job?.calls) || !job.calls.some(targetsPermission)) return 'unrelated';
    if (job.calls.length > 5) return 'unsupported';
    const kinds = job.calls.map(call => {
      const params = call?.params;
      if (!params || typeof params !== 'object' || Array.isArray(params)) return 'unsupported';
      const roleTarget = params.owner === `service:${config.serviceId}` && params.role === 'start_charging';
      const componentTarget = Number.isSafeInteger(params.id) && componentRoles.get(`boolean:${params.id}`) === 'start_charging';
      if (call.method === 'Boolean.Set' && (roleTarget || componentTarget)) {
        const keys = roleTarget ? ['owner', 'role', 'value'] : ['id', 'value'];
        return typeof params.value === 'boolean' && Object.keys(params).every(key => keys.includes(key)) ? 'charging' : 'unsupported';
      }
      // A mixed job demonstrably controls charging, but disabling the complete
      // job would also supersede operations outside the supported takeover.
      return 'unsupported';
    });
    return kinds.every(kind => kind === 'charging') && Number.isSafeInteger(job.id) && job.id >= 0
      && typeof job.timespec === 'string' && job.timespec.length > 0 ? 'charging' : 'unsupported';
  }
  const chargingSchedules = () => Array.isArray(nativeSchedules?.jobs)
    ? nativeSchedules.jobs.filter(job => job.enable && scheduleKind(job) !== 'unrelated') : [];
  // A correlated status reply confirms held state, without changing the
  // device's last-change clock or producing another physical measurement.
  const heldPhaseConfirmed = field => field?.readback?.requestedAt >= field?.invalidatedAt
    && field.readback.measuredAt === field.measuredAt && field.readback.receivedAt === field.receivedAt;
  const live = (role, now = clock()) => {
    const field = state.fields[role];
    return connected && admitted && online && fieldGenerations.get(role) === generation
      && field && !field.retained && (field.invalidatedAt === undefined || role === 'phase_info' && heldPhaseConfirmed(field)) && field.measuredAt > 0
      && validateAdmittedSourceTime({ sourceTime: field.measuredAt, receivedAt: field.receivedAt, admittedAt: field.admittedAt, now })
      && now - field.receivedAt <= config.maxAgeMs;
  };
  function rejectPending(reason) { for (const item of pending.values()) { clearTimeout(item.timer); item.reject(fail(reason)); } pending.clear(); }
  const componentKey = role => [...componentRoles].find(([, candidate]) => candidate === role)?.[0];
  // Keep physical observation independent of control/metadata failures. Each
  // field retains its own native clock and query revision within the batch.
  const componentBatches = () => [[`service:${config.serviceId}`, componentKey('current_limit'), componentKey('start_charging')],
    [componentKey('work_state'), componentKey('phase_info')]];
  function componentRows(result, keys) {
    if (result?.offset !== 0 || result.total !== keys.length || !Array.isArray(result.components)
      || result.components.length !== keys.length || new Set(result.components.map(row => row?.key)).size !== keys.length
      || result.components.some(row => !row || typeof row !== 'object' || !keys.includes(row.key)))
      throw fail('evse-component-mapping-unverified');
    return new Map(result.components.map(row => [row.key, row]));
  }
  function componentConfiguration(row, role) {
    const component = row?.config, attrs = row?.attrs;
    // Shelly's current API puts ownership/access in attrs. Older XT1 builds
    // also expose them in config; contradictory metadata never grants control.
    if (!Number.isSafeInteger(component?.id) || component.id < 0
      || row.key !== `${TYPES[role].toLowerCase()}:${component.id}`
      || attrs?.owner !== `service:${config.serviceId}` || attrs.role !== role
      || Object.hasOwn(component, 'owner') && component.owner !== attrs.owner
      || Object.hasOwn(attrs, 'access') && Object.hasOwn(component, 'access') && attrs.access !== component.access)
      throw fail('evse-component-mapping-unverified');
    const access = Object.hasOwn(attrs, 'access') ? attrs.access : component.access;
    if (typeof access !== 'string' || !/[r*]/.test(access)
      || role === 'start_charging' && !/[w*]/.test(access)) throw fail('evse-component-mapping-unverified');
    return { ...component, owner: attrs.owner, access };
  }
  const replySourceClocks = (result, readback) => {
    const components = Array.isArray(result?.components) ? result.components : [];
    const values = readback?.components ? readback.components.map(scope =>
      components.find(row => row?.key === scope.key)?.status) : readback ? [result] : [];
    return values.filter(value => finite(value?.last_update_ts) && value.last_update_ts > 0)
      .map(value => Math.round(value.last_update_ts * 1000));
  };
  async function rpc(method, params = {}, { mutation = false, guard, beforePublish = () => {}, statusReadback = false, captureReceipt = false, identificationCurrent = null,
    attempt = createControlAttempt({ store, context: 'charger2-command', kind: mutation ? 'mutation' : 'query' }) } = {}) {
    try {
    const epoch = generation, bootEpoch = state.boot?.epoch;
    let remainingAdmissionMs = RPC_TIMEOUT_MS;
    const mayWait = mutation && typeof guard === 'function';
    guard ??= () => true;
    if (MUTATIONS.has(method) && !mutation) throw fail('invalid-evse-command');
    if (!METHODS.has(method) || mutation && !MUTATIONS.has(method)) throw fail('unsupported-evse-method');
    const componentReadback = statusReadback && method === 'Shelly.GetComponents';
    if (componentReadback ? !discovered || !componentBatches().some(keys => JSON.stringify(params.keys) === JSON.stringify(keys))
      || JSON.stringify(params.include) !== JSON.stringify(['config', 'status'])
      : statusReadback && (params.owner !== `service:${config.serviceId}` || !TYPES[params.role]
        || method !== `${TYPES[params.role]}.GetStatus`)) throw fail('unsupported-evse-method');
    const identificationCurrentAllowed = () => method === 'Number.Set' && identificationCurrent != null && validCurrentTest(identificationCurrent)
      && ['applying', 'restoring'].includes(identificationCurrent.phase)
      && params.value === (identificationCurrent.phase === 'restoring' ? identificationCurrent.restoreCurrentA : identificationCurrent.appliedCurrentA)
      && (identificationCurrent.phase === 'restoring' || clock() < identificationCurrent.expiresAt
        && state.connection?.sessionId === identificationCurrent.sessionId
        && state.connection?.connectedAt === identificationCurrent.connectedAt)
      && identificationCurrentReady()
      && identificationCurrent.originalCurrentA <= Math.min(config.maximumCurrentA, currentConfig.max)
      && (identificationCurrent.phase !== 'restoring' || params.value === identificationCurrent.originalCurrentA
        || config.limiterEnabled && currentReady());
    const permitted = () => state.boot?.epoch === bootEpoch && ready() && !notificationPending.size && knownWorkState() && settingFresh('start_charging') && settingFresh('current_limit')
      && (method !== 'Number.Set' || config.limiterEnabled && currentReady() || identificationCurrentAllowed());
    const settleInput = async () => {
      // Received-input waits and the native reply share the command budget.
      // Intent persistence keeps its existing separate lifetime. Every wait
      // still revalidates the original scope before dispatch below.
      const startedAt = clock(), started = performance.now();
      const admitted = await waitForInputAdmission({ deadlineAt: startedAt + Math.max(0, Math.floor(remainingAdmissionMs)),
        signal: cancellation.signal, attempt });
      remainingAdmissionMs -= Math.max(performance.now() - started, clock() - startedAt);
      if (!admitted || remainingAdmissionMs <= 0) throw fail('evse-control-unavailable');
    };
    if (mayWait && (storagePending || sourcePending.size || store.writePending)) await settleInput();
    if (!connected || !admitted || closed || reportedOffline || epoch !== generation
      || mutation && (!online || !permitted() || !canControl() || !guard())) throw fail('evse-control-unavailable');
    if (pending.size >= 16) throw fail('evse-request-limit');
    if (mutation && method === 'Schedule.Update' && (Object.keys(params).length !== 2 || params.enable !== false
      || !nativeSchedules?.jobs.some(job => job.id === params.id && job.enable && scheduleKind(job) === 'charging')))
      throw fail('invalid-evse-command');
    if (mutation && method !== 'Schedule.Update' && (params.owner !== `service:${config.serviceId}` || !['current_limit', 'start_charging'].includes(params.role) || method !== `${TYPES[params.role]}.Set`
      || params.role === 'current_limit' && (!finite(params.value) || params.value < config.minimumCurrentA || params.value > config.maximumCurrentA
        || Math.abs(params.value / config.currentStepA - Math.round(params.value / config.currentStepA)) > 1e-8)
      || params.role === 'start_charging' && typeof params.value !== 'boolean')) throw fail('invalid-evse-command');
    const id = randomUUID();
    await beforePublish();
    if (mayWait && (storagePending || sourcePending.size || store.writePending)) await settleInput();
    if (!connected || !admitted || closed || reportedOffline || epoch !== generation
      || mutation && (!online || !permitted() || !canControl() || !guard())) throw fail('evse-command-revoked');
    if (remainingAdmissionMs <= 0) throw fail('evse-control-unavailable');
    return await new Promise((resolve, reject) => {
      const requestedAt = clock(), started = performance.now();
      const replyTimeoutMs = Math.max(1, Math.floor(remainingAdmissionMs));
      const item = { generation: epoch, retired: false, method, captureReceipt, requestedAt, started: monotonicClock(),
        resolve(value) { item.retired = true; resolve(value); },
        reject(cause) { item.retired = true; reject(cause); },
        readback: statusReadback ? { generation: epoch, bootEpoch, sessionSequence: state.sessionSequence, requestedAt: clock(),
          ...(componentReadback ? { keys: [...params.keys], components: [...componentRoles].filter(([key]) => params.keys.includes(key)).map(([key, role]) =>
            ({ key, role, revision: fieldRevisions.get(role) ?? 0 })) }
            : { role: params.role, revision: fieldRevisions.get(params.role) ?? 0 }) } : null };
      item.trace = rpcDiagnostics.request({ id, method, role: Object.hasOwn(TYPES, params.role) ? params.role : null,
        mutation, requestedAt, started: item.started, replyBudgetMs: replyTimeoutMs,
        context: { ...rpcScope(), ...(device?.model ? { model: device.model } : {}),
          ...(device?.firmware ? { firmware: device.firmware } : {}),
          ...(mutation && (params.role === 'start_charging' && typeof params.value === 'boolean'
            || params.role === 'current_limit' && finite(params.value)) ? { requestedValue: params.value }
            : method === 'Schedule.Update' && params.enable === false ? { requestedValue: false } : {}) } });
      const timer = setTimeout(() => {
        pending.delete(id);
        const timedOutAt = clock(), elapsedMs = performance.now() - started;
        // Bounded transport evidence, without request IDs or private payloads.
        // A missed read is not evidence of an uncertain actuator instruction.
        lastRpcTimeout = { method, role: typeof params.role === 'string' && Object.hasOwn(TYPES, params.role) ? params.role : null,
          requestedAt, timedOutAt, elapsedMs, timerOverrunMs: Math.max(0, elapsedMs - replyTimeoutMs) };
        rpcDiagnostics.timeout(item.trace, timedOutAt, monotonicClock());
        item.reject(fail(mutation ? 'evse-command-unconfirmed' : 'evse-read-timeout'));
      }, replyTimeoutMs);
      if (mutation && params.role) fieldRevisions.set(params.role, (fieldRevisions.get(params.role) ?? 0) + 1);
      item.timer = timer; timer.unref?.(); pending.set(id, item);
      // No offline queue, retention or automatic application-level retry.
      // The shared MQTT gate reports actual stream writes. Simpler transports
      // can only establish that publication was attempted, never known unsent.
      if (typeof client._writePacket !== 'function' || typeof client.stream?.write !== 'function') attempt.dispatched();
      try { client.publish(`${config.topicPrefix}/rpc`, JSON.stringify({ id, src: source, method, params }),
        { qos: 0, retain: false, onFirstWrite: () => attempt.dispatched() }, error => {
        if (error && pending.has(id)) { clearTimeout(timer); pending.delete(id); item.reject(fail(mutation ? 'evse-publish-unconfirmed' : 'evse-read-unavailable')); }
      }); } catch { clearTimeout(timer); pending.delete(id); item.reject(fail(mutation ? 'evse-publish-unconfirmed' : 'evse-read-unavailable')); }
    });
    } catch (cause) { attempt.fail(cause); throw cause; }
    finally { attempt.finish(); }
  }
  function reconcileConnection(value, measuredAt, receivedAt, eventClock = false, valueUpdatedAt = null) {
    if (!discovered || !profileSupported) return;
    const connectedValue = config.disconnectedStates.includes(value) ? false
      : [...config.connectedStates, ...config.chargingStates].includes(value) ? true : null;
    if (connectedValue === null || state.connection?.connected === connectedValue
      || connectedValue && finite(state.connection?.lastDisconnectedAt) && measuredAt <= state.connection.lastDisconnectedAt
      || !connectedValue && finite(state.connection?.connectedAt) && measuredAt < state.connection.connectedAt) return;
    engine.recorder.flush?.(receivedAt, { force: true, source: 'shelly-evse', device: association, prefix: 'ev2' });
    state.sessionSequence++;
    state.connection = { connected: connectedValue, connectedAt: connectedValue ? measuredAt : null,
      lastDisconnectedAt: connectedValue ? state.connection?.lastDisconnectedAt ?? null : measuredAt,
      sessionId: connectedValue ? `${association}:${measuredAt}:${state.sessionSequence}` : null,
      ...(eventClock ? { boundaryClock: 'notification-event', valueUpdatedAt } : {}) };
  }
  function accept(role, result, receivedAt = clock(), retained = false, readback = null, admittedAt) {
    if (!TYPES[role] || !result || !Object.hasOwn(result, 'value')) {
      if (readback) throw fail('evse-read-unavailable');
      return false;
    }
    const measuredAt = finite(result.last_update_ts) && result.last_update_ts > 0 ? Math.round(result.last_update_ts * 1000) : null;
    const untimed = role === 'start_charging' && result.value === false && result.source === '' && result.last_update_ts === 0;
    const previous = state.fields[role], delta = notificationPending.get(role);
    if (readback && readback.bootEpoch !== state.boot?.epoch
      && !(readback.bootEpoch === undefined && state.boot?.incident === null)) return false;
    if (readback && rebootRound && SHELLY_REBOOT_ROLES.includes(role)) {
      if (readback.generation === generation && readback.revision === (fieldRevisions.get(role) ?? 0))
        rebootRound.fields[role] = { value: copy(result.value), measuredAt, receivedAt, retained,
          ...(untimed ? { nativeUpdatedAt: 0 } : {}),
          source: 'shelly-evse', commandSource: typeof result.source === 'string' ? result.source : null,
          ...(admittedAt === undefined || untimed ? {} : { admittedAt }),
          readback: { ...copy(readback), ...(untimed && admittedAt !== undefined ? { admittedAt } : {}) } };
      return false;
    }
    if (readback && delta && readback.requestedAt >= delta.receivedAt
      && !Object.hasOwn(result, 'source') && (!delta.valueKnown || delta.value === null
        || JSON.stringify(result.value) === JSON.stringify(delta.value)))
      result = { ...result, source: delta.commandSource };
    // A physical measurement is not a setting confirmation. A notification
    // after the query may already describe this exact complete measurement,
    // while only the reply supplies its source clock. Admit that advancing
    // sample without weakening instruction revisions or contrary evidence.
    // More than one intervening change still requires a new query, even if
    // the last value returns to the first value.
    const matchingPhysicalReadback = role === 'phase_info' && readback?.sessionSequence === state.sessionSequence
      && readback.revision + 1 === fieldRevisions.get(role)
      && previous?.invalidatedAt === undefined && measuredAt > previous?.measuredAt
      && !phaseReadingError(result.value)
      && isDeepStrictEqual(result.value, notificationBaselines.get(role)?.value);
    if (readback && (readback.generation !== generation
      || readback.revision !== (fieldRevisions.get(role) ?? 0) && !matchingPhysicalReadback)) return false;
    const setting = ['start_charging', 'current_limit', 'work_state'].includes(role);
    if (untimed && readback && !delta && previous?.invalidatedAt === undefined
      && isShellyUntimedRebootBaseline(previous, { reboot: state.boot })) {
      // Refresh only a previously reconciled current-boot off baseline. No
      // source clock or command acknowledgement is created by this receipt.
      const before = copy(state);
      previous.receivedAt = receivedAt; previous.retained = false;
      previous.readback = { requestedAt: readback.requestedAt, measuredAt: null, receivedAt,
        ...(admittedAt === undefined ? {} : { admittedAt }) };
      try { persist(); } catch (cause) { state = before; throw cause; }
      fieldGenerations.set(role, generation); readAt = receivedAt; return false;
    }
    if (measuredAt === null || !validateAdmittedSourceTime({ sourceTime: measuredAt, receivedAt, admittedAt, now: clock() })) {
      if (readback) throw fail('evse-read-unavailable');
      return false;
    }
    const sameValue = previous && JSON.stringify(previous.value) === JSON.stringify(result.value);
    if (previous?.measuredAt >= measuredAt && sameValue && readback
      && (setting || role === 'phase_info' && previous.measuredAt === measuredAt)
      && (!previous.retained || ['current_limit', 'phase_info'].includes(role))) {
      // A correlated query confirms the held state even when its update
      // clock predates the latest matching notification. Preserve both source
      // clocks; this is receipt freshness, never a new instruction or plug edge.
      const before = copy(state);
      previous.receivedAt = receivedAt; previous.retained = false;
      if (state.boot?.incident) previous.bootEpoch = state.boot.epoch;
      if (delta && readback.requestedAt >= delta.receivedAt) delete previous.invalidatedAt;
      if (admittedAt !== undefined) previous.admittedAt = admittedAt;
      else delete previous.admittedAt;
      previous.readback = { requestedAt: readback.requestedAt, measuredAt, receivedAt, ...(admittedAt === undefined ? {} : { admittedAt }) };
      // Missing optional origin in a readback does not erase provenance of
      // this exact source event. A newer source clock still starts with unknown
      // origin when the device omits it.
      if (previous.measuredAt === measuredAt && Object.hasOwn(result, 'source'))
        previous.commandSource = typeof result.source === 'string' ? result.source : null;
      try {
        // Current discovery can qualify a previously unknown native state.
        // An exact, live readback may reconcile its original physical boundary;
        // an older matching reply cannot establish a connection.
        if (role === 'work_state' && !retained && previous.measuredAt === measuredAt)
          reconcileConnection(previous.value, measuredAt, receivedAt);
        persist();
      } catch (cause) { state = before; throw cause; }
      fieldGenerations.set(role, generation);
      readAt = receivedAt;
      return false;
    }
    if (previous?.measuredAt > measuredAt) {
      if (readback && !sameValue) throw fail('conflicting-evse-reading');
      return false;
    }
    if (previous?.measuredAt === measuredAt) {
      if (!sameValue) {
        // Work-state transitions can share the device's whole-second clock.
        // A later direct query establishes the current state without inventing
        // a later source time. Notifications alone cannot order that collision,
        // and must revoke a query already in flight before it was observed.
        const connectedStates = [...config.connectedStates, ...config.chargingStates];
        const delta = notificationPending.get(role);
        const notifiedSetting = setting && readback && !retained && delta
          && JSON.stringify(delta.value) === JSON.stringify(result.value)
          && readback.requestedAt >= delta.receivedAt && measuredAt % 1000 === 0
          && Math.floor(delta.eventAt / 1000) * 1000 === measuredAt;
        const currentWorkState = role === 'work_state' && readback && !retained
          && measuredAt % 1000 === 0 && readback.requestedAt >= previous.receivedAt
          && connectedStates.includes(previous.value) && connectedStates.includes(result.value);
        if (!currentWorkState && !notifiedSetting) {
          if (role === 'work_state' && !readback)
            fieldRevisions.set(role, (fieldRevisions.get(role) ?? 0) + 1);
          throw fail('conflicting-evse-reading');
        }
      }
      // A first live reading can replace retained evidence without inventing
      // a different source timestamp or losing the plug boundary.
      if (sameValue && (!previous.retained || retained)) return false;
    }
    let value = result.value;
    if (role === 'phase_info') {
      const reason = phaseReadingError(value); if (reason) throw fail(reason);
    } else if (role === 'start_charging' && typeof value !== 'boolean'
      || role === 'current_limit' && (!finite(value) || value < 0)
      || role === 'work_state' && typeof value !== 'string') throw fail('invalid-evse-reading');
    const prior = copy(state), priorMeterError = meterError;
    try {
      const record = () => {
        state.fields[role] = { value: copy(value), measuredAt, receivedAt, retained, source: 'shelly-evse', ...(admittedAt === undefined ? {} : { admittedAt }),
          ...(state.boot?.incident ? { bootEpoch: state.boot.epoch } : {}),
          commandSource: typeof result.source === 'string' ? result.source : null };
        if (readback) state.fields[role].readback = { requestedAt: readback.requestedAt, measuredAt, receivedAt, ...(admittedAt === undefined ? {} : { admittedAt }) };
        if (role === 'work_state' && !retained) reconcileConnection(value, measuredAt, receivedAt);
        if (role === 'phase_info' && !retained) {
          let before = state.counter;
          const total = value.total_act_energy;
          // This EVSE role reports kW already; it is not a generic Shelly W meter.
          const phasePowers = config.phaseMap.map(index => value[PHASE_KEYS[index]].power);
          const sameBoot = !bootCandidate && (!state.boot?.incident || before?.bootEpoch === state.boot.epoch);
          const inMeterWindow = before && sameBoot && measuredAt > before.at && measuredAt - before.at <= meterGapMs;
          const heldCounter = inMeterWindow && total === before.value;
          const awaitingIncrement = heldCounter && previous?.measuredAt > before.at;
          // A fresh phase snapshot can repeat the last meter total while power
          // is flowing. Keep the existing counter anchor for the next increment.
          // Also allow the first zero-power sample to carry a pending final increment.
          if (heldCounter && (value.total_power > 0 || awaitingIncrement && previous.value.total_power > 0)) {
            persist();
            return;
          }
          if (awaitingIncrement) {
            // Consecutive idle samples can establish the new idle span. The
            // unsettled interval before the first idle sample stays a gap.
            engine.recorder.energyGap?.({ source: 'shelly-evse', device: association, prefix: 'ev2',
              start: before.at, end: previous.measuredAt, receivedAt, admittedAt, quality: ['meter-report-gap'] });
            before = { ...before, at: previous.measuredAt, phasePowers: [0, 0, 0] };
          }
          let acceptedEnergy = false;
          if (inMeterWindow && total >= before.value) {
            const energy = total - before.value;
            const plausible = config.maximumCurrentA * 3 * 300 / 1000 * (measuredAt - before.at) / 3600000 * 1.2;
            if (energy <= plausible + .001) {
              acceptedEnergy = true;
              meterError = null;
              // The three phase allocations preserve the native meter delta.
              // The measured total is their sum, not another history series.
              const weights = before.phasePowers?.map((power, index) => (power + phasePowers[index]) / 2);
              const sum = weights?.reduce((total, power) => total + power, 0);
              if (energy === 0 || weights?.length === 3 && weights.every(power => finite(power) && power >= 0) && sum > 0) {
                // Bound fractions before multiplication so rounding cannot
                // make a single-phase share exceed the whole meter increment.
                const energies = energy === 0 ? [0, 0, 0] : weights.map(power => energy * (power / sum));
                energies[1] = Math.min(energies[1], energy - energies[0]);
                energies[2] = Math.max(0, energy - (energies[0] + energies[1]));
                engine.recorder.recordEnergy({ source: 'shelly-evse', device: association, prefix: 'ev2',
                  start: before.at, end: measuredAt, energies, powers: phasePowers,
                  quality: ['native_counter', 'estimated', 'phase_allocation_estimated', 'reported_phase_power'], receivedAt, admittedAt });
              } else {
                engine.recorder.energyGap?.({ source: 'shelly-evse', device: association, prefix: 'ev2',
                  start: before.at, end: measuredAt, receivedAt, admittedAt, quality: ['unknown-phase-share'] });
                store.event('charging-energy-unallocated', { source: 'shelly-evse', device: association,
                  start: before.at, end: measuredAt, referenceKwh: energy, reason: 'unknown-phase-share' }, receivedAt);
              }
            } else { meterError = 'evse-counter-jump'; }
          } else if (state.boot?.incident && before?.bootEpoch !== state.boot.epoch) { meterError = null; }
          else if (before && total < before.value) { meterError = 'evse-counter-reset'; }
          if (before && !acceptedEnergy) engine.recorder.energyGap?.({
            source: 'shelly-evse', device: association, prefix: 'ev2', start: before.at, end: measuredAt, receivedAt, admittedAt,
            quality: [bootCandidate || state.boot?.incident && before.bootEpoch !== state.boot.epoch ? 'meter-report-gap'
              : total < before.value ? 'meter-counter-reset' : measuredAt - before.at > meterGapMs ? 'meter-report-gap' : 'invalid-meter-delta'] });
          state.counter = { at: measuredAt, value: total, phasePowers, ...(state.boot?.incident ? { bootEpoch: state.boot.epoch } : {}) };
        }
        persist();
      };
      if (store.transaction) store.transaction(record); else record();
    } catch (cause) { state = prior; meterError = priorMeterError; throw cause; }
    fieldRevisions.set(role, (fieldRevisions.get(role) ?? 0) + 1);
    if (!retained) { fieldGenerations.set(role, generation); readAt = receivedAt; }
    return true;
  }
  function admitReadback(readback, result, receivedAt, admittedAt) {
    if (readback.bootEpoch !== state.boot?.epoch
      && !(readback.bootEpoch === undefined && state.boot?.incident === null)) return;
    if (rebootRound && SHELLY_REBOOT_ROLES.includes(readback.role)) {
      accept(readback.role, result, receivedAt, false, readback, admittedAt);
      return;
    }
    const role = readback.role;
    const eligible = readback.generation === generation && readback.revision === (fieldRevisions.get(role) ?? 0);
    accept(role, result, receivedAt, false, readback, admittedAt);
    if (eligible && state.fields[role] && result && Object.hasOwn(result, 'value')) {
      const previous = notificationBaselines.get(role), awaiting = notificationPending.get(role);
      notificationBaselines.set(role, { value: copy(result.value), measuredAt: state.fields[role].measuredAt,
        commandSource: Object.hasOwn(result, 'source') ? typeof result.source === 'string' ? result.source : null
          : previous && JSON.stringify(previous.value) === JSON.stringify(result.value) ? previous.commandSource : state.fields[role].commandSource });
      if (awaiting && readback.requestedAt >= awaiting.receivedAt
        && (!awaiting.valueKnown || awaiting.value === null || JSON.stringify(result.value) === JSON.stringify(awaiting.value)
          || state.fields[role].measuredAt > awaiting.eventAt)) {
        const before = copy(state);
        // A source-only selection can leave last_update_ts unchanged.
        // Retain its separate event clock only after matching readback;
        // polling itself never creates a new instruction.
        if (role === 'current_limit' && awaiting.instructionAt !== undefined && state.fields[role].measuredAt <= awaiting.eventAt
          && (!awaiting.valueKnown || result.value === awaiting.value)
          && (!Object.hasOwn(result, 'source') || result.source === awaiting.commandSource))
          state.fields[role].instructionAt = awaiting.instructionAt;
        delete state.notificationPending?.[role];
        try { persist(); } catch (cause) { state = before; throw cause; }
        notificationPending.delete(role);
      }
    }
  }
  function receiveAdmitted(topic, payload, packet = {}, receivedAt = clock(), admittedAt) {
    if (closed || !connected || Buffer.byteLength(payload) > 65536) return;
    if (!topic.startsWith(`${config.topicPrefix}/`) && topic !== `${source}/rpc`) return;
    if (!admitted) { if (buffer.length < 128 && !overflow) buffer.push({ topic, payload: Buffer.from(payload), packet, at: receivedAt, admittedAt }); else { overflow = true; buffer = []; error = 'evse-subscription-overflow'; } return; }
    if (topic === `${config.topicPrefix}/online`) {
      if (!admission.admit(topic, payload, packet, receivedAt)) return;
      if (!packet.retain && ['true', 'false'].includes(payload.toString())) lastLiveAt = receivedAt;
      online = payload.toString() === 'true'; reportedOffline = !online; if (!online) {
        sourcePending.clear();
        discovered = controlReady = false; readinessRevision++; rejectPending('evse-offline');
      } publishStatus(); return;
    }
    let frame; try { frame = JSON.parse(payload); } catch { return; }
    if (frame?.src !== config.deviceId) return;
    if (topic === `${source}/rpc`) {
      if (packet.retain) return;
      const item = pending.get(frame.id);
      if (!item || item.generation !== generation || frame.dst !== undefined && frame.dst !== source) return;
      const outcome = shellyRpcReplyOutcome(frame);
      if (outcome === null) return;
      if (!admission.admit(topic, payload, packet, receivedAt, { correlated: true })) return;
      lastLiveAt = receivedAt;
      pending.delete(frame.id); clearTimeout(item.timer);
      if (outcome === 'error') item.reject(fail('evse-rpc-rejected'));
      else {
        try {
          if (item.readback?.components) {
            const rows = componentRows(frame.result, item.readback.keys);
            let readError;
            for (const scope of item.readback.components) {
              try {
                const row = rows.get(scope.key);
                if (row.attrs?.owner !== `service:${config.serviceId}` || row.attrs?.role !== scope.role)
                  throw fail('evse-component-mapping-unverified');
                admitReadback({ ...item.readback, ...scope }, row.status, receivedAt, admittedAt);
              } catch (cause) { readError ??= cause; }
            }
            if (readError) throw readError;
          } else if (item.readback) admitReadback(item.readback, frame.result, receivedAt, admittedAt);
          afterCommit(() => item.resolve(item.captureReceipt ? { value: frame.result, requestedAt: item.requestedAt,
            receivedAt, ...(admittedAt === undefined ? {} : { admittedAt }),
            monotonicRequestedAt: item.started } : frame.result));
        } catch (cause) {
          controlReady = false; readinessRevision++; error = cause.code ?? 'evse-read-unavailable';
          item.reject(cause);
        }
      }
      // Role replies become public independently of the other parallel reads.
      // Publish after accepting the field and clearing its notification fence,
      // before yielding to the still-pending full refresh or controller command.
      if (item.readback) publishStatus();
      return;
    }
    if (topic === `${config.topicPrefix}/events/rpc` && ['NotifyStatus', 'NotifyFullStatus'].includes(frame.method)) {
      const admissionCheckpoint = admission.checkpoint();
      const timestamped = finite(frame.params?.ts) && frame.params.ts > 0 || Object.values(frame.params ?? {}).some(value => finite(value?.last_update_ts) && value.last_update_ts > 0);
      if (!admission.admit(topic, payload, packet, receivedAt, { timestamped })) return;
      if (!packet.retain) lastLiveAt = receivedAt;
      if (!discovered) {
        if (pendingEvents.length < 128) pendingEvents.push({ admissionCheckpoint, params: frame.params, method: frame.method, at: receivedAt, retained: packet.retain === true, admittedAt });
        else { eventOverflow = true; controlReady = false; readinessRevision++; error = 'evse-event-overflow'; }
      } else if (!admitNotification(frame.params, receivedAt, packet.retain === true, frame.method, admittedAt)) {
        admission.restore(admissionCheckpoint); publishStatus(); return false;
      }
      publishStatus();
    }
  }
  function preserveAdmissionState(requests = false) {
    const before = copy(state), savedAdmission = admission.checkpoint(), savedReadAt = readAt, savedLiveAt = lastLiveAt;
    const epoch = generation;
    const maps = [fieldRevisions, fieldGenerations, notificationBaselines, notificationPending]
      .map(map => [map, new Map(map)]);
    const savedRequests = requests ? new Map(pending) : null;
    const restore = () => {
      state = before;
      // Disconnect/reset is immediate transport evidence. A failed older save
      // restores durable fields without reviving that connection's admission.
      if (epoch === generation) {
        readAt = savedReadAt; lastLiveAt = savedLiveAt; admission.restore(savedAdmission);
        for (const [map, saved] of maps) { map.clear(); for (const [key, value] of saved) map.set(key, value); }
        // Native reads may start or expire while worker durability is pending.
        // Restore only receipt-owned removals whose original request is still
        // live; never replace newer owners or resurrect a settled request.
        for (const [id, item] of savedRequests ?? [])
          if (!item.retired && !pending.has(id)) pending.set(id, item);
      }
      engine.recorder?.reload?.();
    };
    store.afterRollback?.(restore);
    return restore;
  }
  const writeReboot = action => write(() => {
    const restore = preserveAdmissionState(), previousRound = firstRebootRound, epoch = generation;
    try { return action(); }
    catch (cause) {
      restore();
      if (epoch === generation) firstRebootRound = previousRound;
      throw cause;
    }
  });
  function receive(topic, payload, packet = {}, receivedAt = clock(), timeAdmission = null) {
    if (closed || !connected || Buffer.byteLength(payload) > 65536
      || !topic.startsWith(`${config.topicPrefix}/`) && topic !== `${source}/rpc`) return;
    receivedInputRevision++;
    const epoch = generation, body = Buffer.from(payload);
    const metadata = { retain: packet.retain, dup: packet.dup, qos: packet.qos, messageId: packet.messageId };
    // Receipt stops a correlated reply's network timeout. Persistence still
    // precedes its promise resolution, and command freshness is checked again.
    let response, responseId;
    if (topic === `${source}/rpc` && !packet.retain) {
      try {
        const frame = JSON.parse(body);
        const item = pending.get(frame.id);
        const outcome = shellyRpcReplyOutcome(frame);
        if (frame?.src === config.deviceId && (frame.dst === undefined || frame.dst === source) && outcome !== null) {
          if (item?.generation === epoch) {
            response = item; responseId = frame.id; clearTimeout(item.timer);
            rpcDiagnostics.reply(item.trace, outcome === 'error', monotonicClock());
          } else if (rpcDiagnostics.late(frame.id, frame, receivedAt, monotonicClock(), rpcScope())) return;
        }
      } catch {}
    }
    if (!timeAdmission && !packet.retain && topic !== `${config.topicPrefix}/online`) {
      let frame;
      try { frame = JSON.parse(body); } catch {}
      if (frame?.src === config.deviceId) {
        const sourceClocks = topic === `${source}/rpc`
          ? response?.method === 'Sys.GetStatus' && finite(frame.result?.unixtime) && frame.result.unixtime > 0
            ? [Math.round(frame.result.unixtime * 1000)] : replySourceClocks(frame.result, response?.readback)
          : ['NotifyStatus', 'NotifyFullStatus'].includes(frame.method)
            ? [frame.params?.ts, ...Object.values(frame.params ?? {}).map(value => value?.last_update_ts)]
              .filter(value => finite(value) && value > 0).map(value => Math.round(value * 1000)) : [];
        const sourceTime = sourceClocks.length ? Math.max(...sourceClocks) : receivedAt;
        const temporal = classifySourceTime({ sourceTime, receivedAt, now: clock() });
        if (sourceTime > receivedAt && temporal.status === 'invalid') {
          if (response && pending.get(responseId) === response) pending.delete(responseId);
          response?.reject(fail('evse-source-clock-unavailable'));
          if (response?.method !== 'Sys.GetStatus') {
            controlReady = false; readinessRevision++; error = 'evse-source-clock-unavailable'; publishStatus();
          }
          return;
        }
        if (sourcePending.defer(++sourcePacketSequence, { topic, body, metadata, epoch, sourceTime, response, responseId }, { sourceTime, receivedAt })) {
          publishStatus();
          return;
        }
        timeAdmission = { admittedAt: sourceTimeAdmission({ sourceTime, receivedAt, now: clock() })?.admittedAt };
      }
    }
    const admittedAt = timeAdmission?.admittedAt;
    storagePending++;
    let released = false;
    const release = () => { if (!released) { released = true; storagePending--; } };
    void write(() => {
      preserveAdmissionState();
      afterCommit(release);
      receiveAdmitted(topic, body, metadata, receivedAt, admittedAt);
    }, { epoch, bytes: body.length + Buffer.byteLength(topic) }).catch(cause => {
      if (response && pending.get(responseId) === response) pending.delete(responseId);
      response?.reject(cause);
      if (epoch === generation && !closed) { controlReady = false; readinessRevision++; error = cause.code ?? 'evse-read-unavailable'; }
    }).finally(() => { release(); publishStatus(); });
  }
  function requestNotificationReadback() {
    if (notificationRefreshQueued) return;
    notificationRefreshQueued = true;
    queueMicrotask(() => {
      const completed = completedRead => {
        notificationRefreshQueued = false;
        void engine.charging?.reconcileShellyObservation?.(completedRead).catch(() => {});
      };
      void refresh({ force: true }).then(completed, () => completed());
    });
  }
  function admitNotification(params, at, retained, method = 'NotifyStatus', admittedAt) {
    let accepted = true;
    const eventAt = finite(params?.ts) && params.ts > 0 ? Math.round(params.ts * 1000) : null;
    const bootAt = state.boot?.incident ? shellyBootInterval(state.boot.incident.samples[1]).lower : null;
    // A queued preboot notification cannot revive that boot's control scope.
    if (bootAt !== null && eventAt !== null && eventAt < bootAt) return true;
    for (const [key, delta] of Object.entries(params ?? {})) {
      const role = componentRoles.get(key);
      if (!role) continue;
      if (rebootPending() && SHELLY_REBOOT_ROLES.includes(role)) {
        firstRebootRound = null;
        if (rebootRound) rebootRound.changed = true;
        // Startup initialization is sampled by correlated reads, never turned
        // into another SYS incident or a new connection edge.
        if (delta.source === 'sys' && finite(delta.last_update_ts) && bootAt !== null
          && delta.last_update_ts * 1000 <= bootAt) continue;
      }
      try {
        // Full component readings retain their native value clock. A partial
        // notification is a separate event, never a fabricated last_update_ts.
        if (eventAt === null) { accept(role, delta, at, retained, null, admittedAt); continue; }
        if (retained || !validateAdmittedSourceTime({ sourceTime: eventAt, receivedAt: at, admittedAt, now: clock() })
          || clock() - Math.min(at, eventAt) > config.maxAgeMs || !delta || typeof delta !== 'object' || Array.isArray(delta)) continue;
        const field = state.fields[role];
        // Several distinct deltas can share one device event timestamp. Their
        // arrival order still revokes earlier queries; only matching readback
        // may confirm the final state. Unchanged duplicates stay non-events.
        if (eventAt < (state.notificationClocks?.[role] ?? 0) || eventAt < (field?.measuredAt ?? 0)) continue;
        const baseline = notificationBaselines.get(role)
          ?? (fieldGenerations.get(role) === generation && field && !field.retained ? field : null);
        const value = Object.hasOwn(delta, 'value') ? delta.value : baseline?.value;
        const commandSource = Object.hasOwn(delta, 'source') ? typeof delta.source === 'string' ? delta.source : null : baseline?.commandSource ?? null;
        if (role === 'start_charging' && value != null && typeof value !== 'boolean'
          || role === 'current_limit' && value != null && (!finite(value) || value < 0)
          || role === 'work_state' && value != null && typeof value !== 'string') throw fail('invalid-evse-reading');
        const valueChanged = Object.hasOwn(delta, 'value') && (!baseline || JSON.stringify(value) !== JSON.stringify(baseline.value));
        const sourceChanged = Object.hasOwn(delta, 'source') && (!baseline || commandSource !== baseline.commandSource);
        const nativeClock = finite(delta.last_update_ts) && delta.last_update_ts > 0 ? Math.round(delta.last_update_ts * 1000) : null;
        if (nativeClock !== null && !validateAdmittedSourceTime({ sourceTime: nativeClock, receivedAt: at, admittedAt, now: clock() })) continue;
        const nativeChanged = nativeClock !== null && nativeClock > (field?.measuredAt ?? 0);
        const changed = valueChanged || sourceChanged || nativeChanged;
        const before = copy(state);
        try {
          state.notificationClocks ??= {}; state.notificationClocks[role] = eventAt;
          if (role === 'start_charging' && (typeof value === 'boolean' || value === undefined && sourceChanged) && changed
            && (method !== 'NotifyFullStatus' || baseline)) {
            state.permissionEvents ??= [];
            if (state.permissionEvents.length >= PERMISSION_EVENT_LIMIT) state.permissionOverflow = true;
            else {
              state.permissionSequence = (state.permissionSequence ?? 0) + 1;
              state.permissionEvents.push({ sequence: state.permissionSequence, eventAt, receivedAt: at, ...(admittedAt === undefined ? {} : { admittedAt }),
                valueUpdatedAt: nativeClock, value: value === undefined ? null : value, commandSource,
                sessionId: state.connection?.sessionId ?? null, connectedAt: state.connection?.connectedAt ?? null });
            }
          }
          if (changed && role !== 'phase_info') {
            state.notificationPending ??= {};
            state.notificationPending[role] = { value: value === undefined ? null : copy(value), valueKnown: value !== undefined, eventAt, receivedAt: at, commandSource,
              ...(admittedAt === undefined ? {} : { admittedAt }) };
            if (role === 'current_limit' && (method !== 'NotifyFullStatus' || baseline))
              state.notificationPending[role].instructionAt = eventAt;
          }
          if (field && Object.hasOwn(delta, 'value') && (role === 'phase_info' && valueChanged && phaseReadingError(value) || value === null))
            state.fields[role] = { ...field, invalidatedAt: eventAt };
          if (changed && (method !== 'NotifyFullStatus' || baseline) && ['start_charging', 'current_limit'].includes(role)) state.notificationRevision = (state.notificationRevision ?? 0) + 1;
          if (role === 'work_state' && valueChanged && (method !== 'NotifyFullStatus' || baseline))
            reconcileConnection(value, eventAt, at, true, nativeClock);
          persist();
        } catch (cause) { state = before; throw cause; }
        if (Object.hasOwn(delta, 'value') || Object.hasOwn(delta, 'source')) notificationBaselines.set(role, { value: copy(value), commandSource, measuredAt: field?.measuredAt ?? null });
        if (!changed) continue;
        // Every setting delta revokes pre-event queries and command guards,
        // including a return to the previous scalar value before reconciliation.
        fieldRevisions.set(role, (fieldRevisions.get(role) ?? 0) + 1);
        if (role !== 'phase_info') {
          notificationPending.set(role, copy(state.notificationPending[role]));
        }
        if (nativeClock !== null && Object.hasOwn(delta, 'value')) accept(role, { ...delta, source: commandSource }, at, false, null, admittedAt);
        // A partial phase object is not merged into fresh three-phase evidence.
        afterCommit(requestNotificationReadback);
      } catch (cause) { accepted = false; controlReady = false; readinessRevision++;
        error = cause.code ?? 'evse-recording-unavailable'; }
    }
    return accepted;
  }

  // Ordinary reconciliation may consume its own completed poll or notification
  // readback once. Received input fences this before admission; source
  // clocks and command/readback freshness are never renewed by reuse.
  // The controller owns the single status observer, including during a poll.
  const readBoundary = () => [generation, state.boot?.epoch, receivedInputRevision, sourcePacketSequence, statusObserver, readinessRevision, verifiedReadinessRevision,
    state.sessionSequence, state.connection?.connected, state.connection?.sessionId, state.connection?.connectedAt,
    state.notificationRevision, readAt, serviceAt, ...Object.keys(TYPES).map(role => fieldRevisions.get(role))];
  const reusableRead = () => Number.isSafeInteger(receivedInputRevision) && !closed && connected && admitted && online && !error && !meterError
    && !pending.size && !storagePending && !sourcePending.size && !notificationPending.size
    && basicReady() && Boolean(live('phase_info'));
  const consumeRead = proof => {
    const boundary = completedReads.get(proof);
    completedReads.delete(proof);
    try {
      // A notification round may create proof before its queue flag clears;
      // consuming it still waits for that round's completion callback.
      return Boolean(boundary && !polling && !notificationRefreshQueued && canControl() && reusableRead()
        && readBoundary().every((value, index) => Object.is(value, boundary[index])));
    } catch { return false; }
  };
  function rebootEvent(code, detail = {}) {
    const boot = state.boot, incident = boot.incident;
    if (incident.connectedAt === null) return;
    const metadata = {};
    for (const [key, value] of Object.entries({ model: info?.model, firmware: info?.ver ?? info?.fw_id }))
      if (typeof value === 'string' && /^[\w .:+/-]{1,128}$/.test(value)) metadata[key] = value;
    boot.events.push({ sequence: ++boot.sequence, at: clock(), code, incidentId: incident.id,
      connectedAt: incident.connectedAt, policy: 'reboot-state', ...metadata, reboot: detail });
    // Do not silently discard unreported incidents when storage is unavailable.
    if (boot.events.length > 128) throw fail('evse-reboot-report-overflow');
  }
  async function readSystem() {
    let response;
    const epoch = generation;
    const lastReadAt = state.fields.work_state?.readback?.receivedAt;
    try { response = await rpc('Sys.GetStatus', {}, { captureReceipt: true }); }
    catch { return null; } // Optional evidence does not revoke ordinary control.
    if (closed || epoch !== generation || !connected || !admitted || !online) return null;
    const sample = { uptime: response.value?.uptime, unixtime: response.value?.unixtime,
      requestedAt: response.requestedAt, receivedAt: response.receivedAt,
      ...(response.admittedAt === undefined ? {} : { admittedAt: response.admittedAt }) };
    if (!validShellyBootSample(sample) || sample.receivedAt > clock() || clock() - sample.receivedAt > config.maxAgeMs
      || !validateAdmittedSourceTime({ sourceTime: sample.unixtime * 1000, receivedAt: sample.receivedAt,
        admittedAt: sample.admittedAt, now: clock() })) return null;
    const elapsedMs = systemSample ? response.monotonicRequestedAt - systemMonotonic : undefined;
    const prior = systemSample ?? state.boot?.anchor;
    const classification = classifyShellyBoot({ previous: prior, sample, elapsedMs, lastReadAt });
    if (classification === 'unknown') {
      // Keep a live monotonic reference even when a process restart left no
      // provable relationship to the durable boot. This grants no epoch or
      // baseline, but lets a subsequent positively observed reboot recover.
      systemSample = sample; systemMonotonic = response.monotonicRequestedAt;
      verifiedSystem = null; firstRebootRound = null; return null;
    }
    if (bootCandidate) {
      const continuation = classifyShellyBoot({ previous: bootCandidate.sample, sample,
        elapsedMs: response.monotonicRequestedAt - bootCandidate.monotonic });
      if (continuation === 'same' && sample.requestedAt - bootCandidate.sample.requestedAt >= 5000) {
        const candidate = bootCandidate;
        // Discovery from the earlier boot must not label the new incident with
        // stale firmware metadata or authorize its identity.
        const identity = await rpc('Shelly.GetDeviceInfo');
        if (closed || epoch !== generation || !connected || !admitted || !online) return null;
        if (identity?.id !== config.deviceId) throw fail('evse-component-mapping-unverified');
        info = identity;
        await writeReboot(() => {
          if (state.boot?.incident && state.boot.incident.phase !== 'ready')
            rebootEvent('shelly-reboot-superseded', { reason: 'reboot-unconfirmed' });
          const epoch = randomUUID(), previous = state.boot;
          state.boot = { epoch, anchor: candidate.sample, sequence: previous?.sequence ?? 0,
            events: copy(previous?.events ?? []), incident: { id: epoch, detectedAt: clock(), phase: 'checking',
              reason: 'checking', samples: [candidate.sample, sample],
              connectedAt: state.connection?.connected === true ? state.connection.connectedAt : null,
              reconciledAt: null, issueObserved: false, controlRestoredAt: null } };
          rebootEvent('shelly-reboot-observed', { samples: [candidate.sample, sample],
            bootInterval: shellyBootInterval(sample), before: shellyRebootSettings(state.fields), intent: copy(rebootIntent) });
          persist();
        });
        bootCandidate = null; firstRebootRound = null;
        discovered = controlReady = false; readinessRevision++;
        // A query from the earlier boot can no longer admit native fields.
        fieldGenerations.clear();
      } else if (continuation !== 'same') bootCandidate = { sample, monotonic: response.monotonicRequestedAt };
    } else if (classification === 'reboot') {
      bootCandidate = { sample, monotonic: response.monotonicRequestedAt };
      controlReady = false;
    } else if (!state.boot) {
      await writeReboot(() => {
        state.boot = { epoch: randomUUID(), anchor: sample, incident: null, sequence: 0, events: [] };
        persist();
      });
    }
    systemSample = sample; systemMonotonic = response.monotonicRequestedAt;
    verifiedSystem = !bootCandidate && state.boot
      && (isDeepStrictEqual(state.boot.anchor, sample)
        || classifyShellyBoot({ previous: state.boot.anchor, sample }) === 'same')
      ? { epoch: state.boot.epoch, sample } : null;
    return { sample, classification, monotonic: response.monotonicRequestedAt };
  }
  async function finishRebootRound(round, systemBefore) {
    if (!state.boot?.incident || state.boot.incident.phase === 'ready') return;
    const epoch = state.boot.epoch, systemAfter = await readSystem();
    if (state.boot?.epoch !== epoch || generation !== round.generation) return;
    const stableBoot = systemBefore && systemAfter && state.boot.epoch === epoch && !bootCandidate
      && classifyShellyBoot({ previous: systemBefore.sample, sample: systemAfter.sample,
        elapsedMs: systemAfter.monotonic - systemBefore.monotonic }) === 'same';
    let decision = stableBoot && !round.changed ? shellyRebootBaseline({ boot: state.boot,
      before: state.fields, after: round.fields, session: state.connection, connectedStates: [...config.connectedStates, ...config.chargingStates],
      disconnectedStates: config.disconnectedStates, now: clock() }) : { allowed: false, reason: 'readback-required' };
    if (!nativeServiceAvailable()) decision = { ...decision, allowed: false, reason: 'native-restriction' };
    const physicalReady = () => live('phase_info') && state.fields.phase_info?.bootEpoch === epoch
      && clock() - state.fields.phase_info.measuredAt <= config.maxAgeMs
      && state.fields.phase_info.measuredAt >= shellyBootInterval(state.boot.incident.samples[1]).lower;
    if (!physicalReady()) decision = { ...decision, allowed: false, reason: 'readback-required' };
    if (Object.values(round.fields).some(field => field.receivedAt > clock() || clock() - field.receivedAt > config.maxAgeMs))
      decision = { allowed: false, reason: 'readback-required' };
    // Receipt times differ on every read; only native values, origins and source
    // clocks establish stability. The intervals themselves remain in the proof.
    const identity = JSON.stringify(SHELLY_REBOOT_ROLES.map(role => {
      const field = round.fields[role]; return [field?.value, field?.measuredAt, field?.commandSource];
    }));
    await writeReboot(() => {
      if (state.boot?.epoch !== epoch || generation !== round.generation) return;
      const incident = state.boot.incident;
      if (round.changed || SHELLY_REBOOT_ROLES.some(role => round.fields[role]?.readback.revision !== (fieldRevisions.get(role) ?? 0))) {
        firstRebootRound = null; incident.phase = 'checking'; incident.reason = 'control-changed'; persist(); return;
      }
      if (!physicalReady()) decision = { ...decision, allowed: false, reason: 'readback-required' };
      if (Object.values(round.fields).some(field => field.receivedAt > clock()
        || clock() - field.receivedAt > config.maxAgeMs
        || (isShellyUntimedPermission(field)
          ? field.readback.admittedAt !== undefined && field.readback.admittedAt > clock()
          : !validateAdmittedSourceTime({ sourceTime: field.measuredAt, receivedAt: field.receivedAt,
            admittedAt: field.admittedAt, now: clock() })))) decision = { allowed: false, reason: 'readback-required' };
      const confirmed = decision.allowed && firstRebootRound?.identity === identity
        && round.requestedAt - firstRebootRound.requestedAt >= 5000;
      if (decision.workaround && !incident.issueObserved) {
        incident.issueObserved = true;
        rebootEvent('shelly-reboot-reconciliation', { before: shellyRebootSettings(state.fields),
          after: shellyRebootSettings(round.fields), intent: copy(rebootIntent),
          continuityRetained: decision.connected && incident.connectedAt !== null
            && state.connection?.connectedAt === incident.connectedAt });
      }
      if (!decision.allowed) {
        firstRebootRound = null;
        if (incident.reason !== decision.reason) {
          incident.phase = 'blocked'; incident.reason = decision.reason;
          rebootEvent('shelly-reboot-blocked', { reason: decision.reason });
        }
        persist();
        return;
      }
      if (!confirmed) {
        firstRebootRound ??= { identity, requestedAt: round.requestedAt };
        if (firstRebootRound.identity !== identity) firstRebootRound = { identity, requestedAt: round.requestedAt };
        incident.phase = 'reconciling'; incident.reason = 'readback-required'; persist(); return;
      }
      const bootAt = shellyBootInterval(incident.samples[1]).lower;
      for (const role of SHELLY_REBOOT_ROLES) {
        const field = round.fields[role];
        state.fields[role] = { ...field, bootEpoch: epoch,
          ...(isShellyUntimedPermission(field) || field.commandSource === 'sys' && field.measuredAt <= bootAt ? { rebootBaseline: epoch } : {}),
          readback: { requestedAt: field.readback.requestedAt, measuredAt: field.measuredAt,
            receivedAt: field.receivedAt, ...((field.admittedAt ?? field.readback.admittedAt) === undefined ? {}
              : { admittedAt: field.admittedAt ?? field.readback.admittedAt }) } };
        fieldGenerations.set(role, generation);
        notificationBaselines.set(role, { value: copy(field.value), commandSource: field.commandSource, measuredAt: field.measuredAt });
      }
      // Reboot alone never creates a plug edge. A current disconnected state
      // may retire a session only through its ordinary, ordered source clock.
      if (!decision.connected) reconcileConnection(round.fields.work_state.value,
        round.fields.work_state.measuredAt, round.fields.work_state.receivedAt);
      incident.phase = 'ready'; incident.reason = 'reconciled'; incident.reconciledAt = clock();
      rebootEvent('shelly-reboot-baseline', { reason: 'reconciled',
        continuityRetained: decision.connected && incident.connectedAt !== null
          && state.connection?.connectedAt === incident.connectedAt });
      persist();
    });
  }
  async function refresh({ force = false, completedRead } = {}) {
    if (!force && consumeRead(completedRead)) return;
    // A poll already in flight may have requested a setting before a write was
    // acknowledged. Settle it, then begin a new correlated read for post-write
    // confirmation; receipt after the reply cannot change that request's order.
    if (force && polling) await polling;
    // A charger its broker reports offline cannot answer, and nothing becomes
    // ready until it reports online again. Reads resume at the next poll then.
    if (polling || !connected || !admitted || closed || reportedOffline) return polling;
    const epoch = generation, observerAtStart = statusObserver;
    polling = (async () => {
      // Ordinary optional system reads must not serialize the electrical poll
      // behind writer admission. Recovery already fences commands and needs its
      // confirmed epoch before it can discover/stage a replacement baseline.
      const systemFlight = readSystem().then(value => ({ value }), cause => ({ cause }));
      let systemBefore;
      if (!discovered || rebootPending()) {
        const result = await systemFlight;
        if (result.cause) throw result.cause;
        systemBefore = result.value;
      }
      // The retained offline report can arrive after the first read was sent.
      if (epoch !== generation || closed || reportedOffline) return;
      if (!discovered) {
        let deviceRead;
        [deviceRead, service, currentConfig] = await Promise.all([
          rpc('Shelly.GetDeviceInfo').then(value => ({ value, receivedAt: clock() })), rpc('Service.GetConfig', { id: config.serviceId }),
          rpc('Number.GetConfig', { owner: `service:${config.serviceId}`, role: 'current_limit' })]);
        if (epoch !== generation) return;
        info = deviceRead.value;
        device = info?.id === config.deviceId ? chargingDeviceInfo({ model: info.model,
          firmware: info.ver ?? info.fw_id, source: 'shelly-device-info', receivedAt: deviceRead.receivedAt }) : null;
        deviceGeneration = epoch;
        componentRoles = new Map();
        for (const [role, type] of Object.entries(TYPES)) {
          let component = role === 'current_limit' ? currentConfig : await rpc(`${type}.GetConfig`, { owner: `service:${config.serviceId}`, role });
          if (Number.isSafeInteger(component?.id) && component.id >= 0
            && !Object.hasOwn(component, 'owner') && !Object.hasOwn(component, 'access')) {
            const key = `${type.toLowerCase()}:${component.id}`;
            const rows = componentRows(await rpc('Shelly.GetComponents', { keys: [key], include: ['config'] }), [key]);
            component = componentConfiguration(rows.get(key), role);
          }
          if (!Number.isSafeInteger(component?.id) || component.id < 0 || component.owner !== `service:${config.serviceId}`
            || typeof component.access !== 'string' || !/[r*]/.test(component.access)
            || role === 'start_charging' && !/[w*]/.test(component.access)) throw fail('evse-component-mapping-unverified');
          if (role === 'current_limit') currentConfig = component;
          if (role === 'work_state') profileSupported = supportedShellyStates(component);
          componentRoles.set(`${type.toLowerCase()}:${component.id}`, role);
        }
        discovered = info?.id === config.deviceId && componentRoles.size === Object.keys(TYPES).length;
        await write(() => {
          const events = pendingEvents; pendingEvents = [];
          for (const event of events) if (!admitNotification(event.params, event.at, event.retained, event.method, event.admittedAt)) admission.restore(event.admissionCheckpoint);
        }, { epoch });
      }
      if (discovered && eventOverflow) {
        // Lost notifications cannot be ordered any more. Begin again as after a
        // broker reconnect, which may be weeks away on a stable connection.
        disconnect(); connect(); return;
      }
      const readinessAtStart = readinessRevision;
      let eligible = false;
      const round = state.boot?.incident && state.boot.incident.phase !== 'ready'
        ? { fields: {}, requestedAt: clock(), generation, changed: false } : null;
      rebootRound = round;
      const checked = promise => promise.catch(cause => {
        if (epoch === generation) { controlReady = false; error = cause.code ?? 'evse-read-unavailable'; }
        throw cause;
      });
      const metadata = async () => {
        // Native limits and flags remain authoritative and may change in the app.
        const reads = await Promise.allSettled([controlComponents.then(rows => rows.get(`service:${config.serviceId}`).config),
          controlComponents.then(rows => rows.get(`service:${config.serviceId}`).status), rpc('Schedule.List'),
          controlComponents.then(rows => componentConfiguration(rows.get(componentKey('current_limit')), 'current_limit')),
          controlComponents.then(rows => componentConfiguration(rows.get(componentKey('start_charging')), 'start_charging'))].map(checked));
        if (epoch !== generation) return;
        const failed = reads.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
        [service, serviceStatus, nativeSchedules, currentConfig] = reads.map(result => result.value);
        serviceAt = clock();
        if (!Array.isArray(nativeSchedules?.jobs) || nativeSchedules.jobs.length > 20
          || nativeSchedules.jobs.some(job => typeof job?.enable !== 'boolean')) {
          readinessRevision++; throw fail('evse-native-schedule-unavailable');
        }
        const nativeAvailable = nativeServiceAvailable();
        eligible = !eventOverflow && discovered && profileSupported && service?.id === config.serviceId && nativeAvailable;
        // Healthy polling keeps existing readiness. Recovery cannot reopen the
        // command gate using cached settings before all native reads complete.
        controlReady = controlReady && eligible;
        const writableRange = /[w*]/.test(currentConfig?.access ?? '')
          && componentRoles.get(`number:${currentConfig?.id}`) === 'current_limit' && currentConfig.owner === `service:${config.serviceId}`
          && currentConfig?.min === config.minimumCurrentA
          && finite(currentConfig?.max) && currentConfig.max >= config.maximumCurrentA
          && service?.auto_balance?.enable === false;
        const reportedStep = currentConfig?.meta?.ui?.step;
        // Top AC supports numeric current writes within the native range.
        // Number's optional UI metadata is not RPC write authority; its absence
        // does not withdraw the supported profile's whole-ampere setpoints.
        // An explicitly contradictory step still blocks numeric control.
        currentControlReady = config.profile === 'top-ac-portable' && writableRange
          && (reportedStep === undefined || reportedStep === config.currentStepA);
        if (!eligible) error = eventOverflow ? 'evse-event-overflow' : !nativeAvailable ? 'evse-native-restriction' : 'evse-profile-unsupported';
      };
      // Physical state and metering remain observable when a control-only read
      // fails. Close command admission on the first error, but settle every
      // independent read before a new refresh can begin.
      const [controlComponents, physicalComponents] = componentBatches().map(keys =>
        rpc('Shelly.GetComponents', { keys, include: ['config', 'status'] }, { statusReadback: true })
          .then(result => componentRows(result, keys)));
      const reads = await Promise.allSettled([checked(metadata()), checked(controlComponents), checked(physicalComponents), systemFlight]);
      if (epoch !== generation) return;
      const failed = reads.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
      if (reads[3].value.cause) throw reads[3].value.cause;
      systemBefore ??= reads[3].value.value;
      if (round) await finishRebootRound(round, systemBefore);
      // A notification error during any await invalidates this refresh too.
      // Its later successful replies must not erase the newer failure.
      if (eligible && readinessAtStart === readinessRevision && !rebootPending()) {
        verifiedReadinessRevision = readinessRevision; controlReady = true; error = null;
      }
      readAt = clock();
      try {
        if (eligible && readinessAtStart === readinessRevision && typeof observerAtStart === 'function'
          && observerAtStart === statusObserver && reusableRead()) {
          const proof = Object.freeze({});
          completedReads.set(proof, readBoundary());
          return proof;
        }
      } catch { /* Unknown reuse proof keeps the ordinary fresh-read path. */ }
    })().catch(cause => {
      if (epoch === generation) { controlReady = false; error = cause.code ?? 'evse-read-unavailable'; }
    }).finally(() => { rebootRound = null; polling = null; if (epoch === generation) publishStatus(); });
    return polling;
  }
  function connect() {
    lastRpcTimeout = null;
    firstRebootRound = rebootRound = null;
    sourcePending.clear();
    notificationBaselines.clear();
    connected = true; admitted = reportedOffline = false; generation++; buffer = []; pendingEvents = []; overflow = eventOverflow = false; admission.reset(); discovered = controlReady = false; verifiedReadinessRevision = null;
    subscriptionStatus = 'pending';
    const epoch = generation, subscriptions = topics.filter(row => row.direction === 'subscribe').map(row => row.topic);
    client.subscribe(subscriptions, { qos: 0 }, (error, grants) => {
      if (epoch !== generation || closed) return;
      admitted = !overflow && !error && Array.isArray(grants) && subscriptions.every(topic => grants.some(g => g.topic === topic && [0, 1, 2].includes(g.qos)));
      subscriptionStatus = admitted ? 'subscribed' : 'failed';
      if (!admitted) { buffer = []; return; }
      const messages = buffer; buffer = []; for (const item of messages) receive(item.topic, item.payload, item.packet, item.at, { admittedAt: item.admittedAt });
      void refresh();
    });
  }
  function disconnect() {
    sourcePending.clear();
    firstRebootRound = rebootRound = null;
    connected = admitted = online = discovered = controlReady = false; subscriptionStatus = 'disconnected'; generation++; buffer = []; rejectPending('evse-offline');
    publishStatus();
  }
  client.on('connect', connect); client.on('message', receive); client.on('offline', disconnect); client.on('close', disconnect);
  const unsubscribeStorage = store.onWriteSettled?.(() => { for (const settled of [...admissionWaiters]) settled(); });
  const timer = setInterval(() => {
    void refresh().then(completedRead => engine.charging?.reconcileShellyObservation?.(completedRead)).catch(() => {});
  }, 5000); timer.unref?.();
  const settingFresh = (role, now = clock()) => {
    const field = state.fields[role];
    return field && fieldGenerations.get(role) === generation && !field.retained && field.invalidatedAt === undefined
      && (isShellyUntimedRebootBaseline(field, { reboot: state.boot }) && field.receivedAt <= now
          && (field.readback.admittedAt === undefined || field.readback.admittedAt <= now)
        || field.measuredAt > 0 && validateAdmittedSourceTime({ sourceTime: field.measuredAt, receivedAt: field.receivedAt, admittedAt: field.admittedAt, now }))
      && now - field.receivedAt <= config.maxAgeMs;
  };
  const knownWorkState = (now = clock()) => discovered && profileSupported && settingFresh('work_state', now)
    && [...config.connectedStates, ...config.chargingStates, ...config.disconnectedStates].includes(state.fields.work_state.value);
  // Queued persistence and an in-flight delta withhold mutation readiness.
  // Existing observation and minimum-current capability remain available so
  // preparation cannot become an unrestricted probe while readback is pending.
  const observationReady = () => Boolean(connected && admitted && online && observationServiceReady() && knownWorkState()
    && settingFresh('start_charging') && settingFresh('current_limit'));
  const basicReady = () => !rebootPending() && controlReady && observationReady() && storagePending === 0 && sourcePending.size === 0 && !notificationPending.size;
  const commandBlockReason = () => !connected || !admitted || !online ? 'provider-offline'
    : error === 'evse-reboot-report-overflow' ? error
      : rebootPending() ? state.boot?.incident?.phase === 'blocked' ? 'evse-reboot-blocked' : 'evse-reboot-checking'
      : error ?? (state.permissionOverflow ? 'evse-permission-event-overflow'
      : notificationPending.size ? 'evse-notification-readback-required'
        : !knownWorkState() ? 'evse-work-state-unavailable'
          : !observationReady() ? 'evse-read-unavailable'
            : sourcePending.size ? 'evse-source-time-pending'
              : storagePending ? 'evse-input-persistence-pending' : null);
  // Snapshot readiness describes admitted native evidence and capability, like
  // controlReady. Each mutation separately rechecks ready()/Store.canDispatch;
  // an intent's own persistence turn must not revoke its input eligibility.
  const snapshot = () => ({ association, transport: 'shelly-evse', online: connected && admitted && online, controlReady: basicReady(), currentControlReady: basicReady() && currentControlReady,
    observationReady: observationReady(), currentObservationReady: observationReady() && currentControlReady,
    commandBlockReason: commandBlockReason(),
    identificationCurrentReady: observationReady() && identificationCurrentReady(),
    identificationReady: observationReady(),
    pluggedIn: knownWorkState() ? state.connection?.connected ?? null : null,
    charging: knownWorkState()
      ? config.chargingStates.includes(state.fields.work_state.value) : null,
    statusAt: state.fields.work_state?.measuredAt ?? null,
    powerKw: finite(state.fields.phase_info?.value?.total_power) ? state.fields.phase_info.value.total_power : null,
    powerAt: state.fields.phase_info?.measuredAt ?? null,
    mqtt: { brokerConnected: connected, subscribed: admitted, subscriptionStatus, lastLiveAt }, topics: copy(topics),
    readAt, lastRpcTimeout: copy(lastRpcTimeout), rpcDiagnostics: { ...rpcDiagnostics.snapshot(), recording: { ...rpcRecording } },
    nativeScheduleActive: chargingSchedules().length > 0,
    nativeScheduleFingerprint: chargingSchedules().length
      ? hash(chargingSchedules().map(job => JSON.stringify(job)).sort()) : null,
    nativeScheduleRevision: nativeSchedules?.rev ?? null,
    nativeScheduleTakeoverSupported: Boolean(Array.isArray(nativeSchedules?.jobs)
      && (!chargingSchedules().length || Number.isSafeInteger(nativeSchedules.rev) && nativeSchedules.rev >= 0
        && chargingSchedules().every(job => scheduleKind(job) === 'charging'))),
    fields: copy(state.fields), session: copy(state.connection), meterError,
    notificationRevision: state.notificationRevision ?? 0, notificationPending: [...notificationPending.keys()],
    permissionEvents: copy(state.permissionEvents ?? []), permissionSequence: state.permissionSequence ?? 0,
    permissionOverflow: state.permissionOverflow === true,
    reboot: state.boot ? copy(state.boot) : null,
    error: error ?? (state.permissionOverflow ? 'evse-permission-event-overflow' : notificationPending.size ? 'evse-notification-readback-required' : ready() && !knownWorkState() ? 'evse-work-state-unavailable'
      : ready() && (!settingFresh('start_charging') || !settingFresh('current_limit')) ? 'evse-read-unavailable' : null), generation,
    commissioning: { profileSupported, identityMatched: discovered, controlReady: basicReady(), currentControlReady: basicReady() && currentControlReady,
      controllerLossFallback: 'unverified',
      nativeCaps: service ? { energyKwh: service.global_charge_limit, durationMinutes: service.global_time_limit, autoCharge: service.auto_charge, state: serviceStatus?.state, restricted: Boolean(serviceStatus?.errors?.length || serviceStatus?.flags?.length) } : null } });
  // Public electrical readings retain the native source clock and installation
  // phase order. These are current observations, not additional history channels.
  const readings = (now = clock()) => {
    const reading = (value, unit) => {
      const field = state.fields.phase_info, quality = [];
      if (!field || !finite(value)) quality.push('missing');
      if (field?.retained) quality.push('retained');
      if (field?.invalidatedAt !== undefined && !heldPhaseConfirmed(field)) quality.push('invalidated');
      if (field && (!finite(field.measuredAt) || field.measuredAt <= 0)) quality.push('source_time_unknown');
      else if (field?.measuredAt > now) quality.push('future_source_time');
      else if (field && (field.receivedAt > now || field.admittedAt > now || now - field.receivedAt > config.maxAgeMs)) quality.push('stale');
      if (connected && admitted && field && fieldGenerations.get('phase_info') !== generation) quality.push('unconfirmed-connection');
      if (!connected || !admitted) quality.push('mqtt-disconnected');
      else if (!online) quality.push('device-offline');
      return { value: finite(value) ? value : null, unit, source: 'shelly-evse',
        sourceTime: field?.measuredAt ?? null, receivedAt: field?.receivedAt ?? null,
        ...(field?.admittedAt === undefined ? {} : { raw: { timeAdmission: {
          sourceTime: field.measuredAt, receivedAt: field.receivedAt, admittedAt: field.admittedAt } } }),
        available: quality.length === 0, quality, acquisitionOnly: true };
    };
    const physical = state.fields.phase_info?.value;
    return Object.fromEntries([
      ...config.phaseMap.flatMap((nativePhase, index) => {
        const phase = physical?.[PHASE_KEYS[nativePhase]], suffix = `l${index + 1}`;
        return [[`ev2_current_${suffix}`, reading(phase?.current, 'A')],
          [`ev2_voltage_${suffix}`, reading(phase?.voltage, 'V')],
          [`ev2_active_power_${suffix}`, reading(phase?.power, 'kW')]];
      }),
      ['ev2_active_power', reading(physical?.total_power, 'kW')],
      ['ev2_import_energy_counter', reading(physical?.total_act_energy, 'kWh')],
    ]);
  };
  const adapter = { association, config, snapshot, readings, refresh, rpc, waitForInputAdmission, controlAttempt,
    commandClock() {
      if (!connected || !admitted || !online || bootCandidate || verifiedSystem?.epoch !== state.boot?.epoch
        || !verifiedSystem || clock() < verifiedSystem.sample.receivedAt
        || clock() - verifiedSystem.sample.receivedAt > config.maxAgeMs) return null;
      return copy(verifiedSystem);
    },
    recordCommandCheck({ role, value, requestedAt, outcome, attempt, nextCheckMs }) {
      const at = clock();
      recordRpc('shelly-command-checked', { at, ...rpcScope(), method: `${TYPES[role]}.Set`, role, requestedValue: value, requestedAt,
        checkOutcome: outcome, attempt, ...(nextCheckMs === undefined ? {} : { nextCheckMs }),
        ...(device?.model ? { model: device.model } : {}), ...(device?.firmware ? { firmware: device.firmware } : {}) });
    },
    observeRebootIntent(value) {
      if (!validShellyRebootIntent(value)) throw fail('invalid-evse-command');
      rebootIntent = copy(value);
    },
    async recordRebootControl(outcome, { guard } = {}) {
      if (!SHELLY_REBOOT_OUTCOMES.includes(outcome) || typeof guard !== 'function') throw fail('invalid-evse-command');
      const incident = state.boot?.incident;
      if (!incident || incident.phase !== 'ready' || incident.controlRestoredAt !== null) return;
      const intent = copy(rebootIntent);
      await writeReboot(() => {
        if (state.boot?.incident !== incident || incident.controlRestoredAt !== null || !guard()) return;
        incident.controlRestoredAt = clock();
        rebootEvent('shelly-reboot-restored', { outcome, intent }); persist();
      });
    },
    async acknowledgeRebootEvents(sequence) {
      if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > (state.boot?.sequence ?? 0)) throw fail('invalid-evse-cursor');
      if (!state.boot || !state.boot.events.some(event => event.sequence <= sequence)) return;
      await writeReboot(() => {
        state.boot.events = state.boot.events.filter(event => event.sequence > sequence); persist();
      });
    },
    deviceInfo() {
      return device ? { ...device, available: !closed && connected && admitted && online && discovered
        && deviceGeneration === generation && time(readAt) && clock() >= readAt && clock() - readAt <= config.maxAgeMs } : null;
    },
    accept(...args) { const accepted = accept(...args); publishStatus(); return accepted; },
    observeStatus(observer) {
      if (typeof observer !== 'function') throw new TypeError('A status observer is required');
      statusObserver = observer;
      return () => { if (statusObserver === observer) statusObserver = null; };
    },
    async disableNativeSchedules({ guard = () => false, beforePublish = () => {} } = {}) {
      if (!snapshot().nativeScheduleTakeoverSupported) throw fail('evse-native-schedule-unsupported');
      let expected = copy(nativeSchedules);
      const jobs = chargingSchedules().map(copy);
      for (const job of jobs) {
        if (!guard() || JSON.stringify(nativeSchedules) !== JSON.stringify(expected)) throw fail('evse-takeover-changed');
        // The native API has no compare-and-swap. Re-read immediately before
        // each scoped write, then fence the revision and full list on readback.
        const freshSchedules = await rpc('Schedule.List');
        if (!guard() || JSON.stringify(freshSchedules) !== JSON.stringify(expected)) {
          nativeSchedules = freshSchedules;
          throw fail('evse-takeover-changed');
        }
        const reply = await rpc('Schedule.Update', { id: job.id, enable: false }, { mutation: true,
          guard: () => guard() && JSON.stringify(nativeSchedules) === JSON.stringify(expected), beforePublish });
        if (!guard()) throw fail('evse-takeover-changed');
        if (!Number.isSafeInteger(reply?.rev) || reply.rev !== expected.rev + 1) throw fail('evse-native-schedule-unconfirmed');
        expected = { ...expected, rev: reply.rev, jobs: expected.jobs.map(row => row.id === job.id ? { ...row, enable: false } : row) };
        const readback = await rpc('Schedule.List');
        nativeSchedules = readback;
        if (!guard() || JSON.stringify(readback) !== JSON.stringify(expected)) throw fail('evse-native-schedule-unconfirmed');
      }
      return snapshot();
    }, capabilities: { scheduling: true, currentControl: config.limiterEnabled, externalLoadBalancing: false },
    normalize(_snapshot, { now = clock() } = {}) {
      const physical = state.fields.phase_info, phases = physical?.value;
      const knownState = knownWorkState(now);
      const usable = role => ['work_state', 'current_limit'].includes(role) ? settingFresh(role, now) : live(role, now);
      const signal = (value, role) => ({ ...(state.fields[role] ?? {}), value: online && usable(role) ? value : null,
        available: online && Boolean(usable(role)) && value != null, source: 'shelly-evse' });
      return { source: 'shelly-evse', providerConnected: online && admitted, association,
        identificationCurrentReady: basicReady() && identificationCurrentReady(),
        connected: signal(knownState ? state.connection?.connected : null, 'work_state'), charging: signal(knownState ? config.chargingStates.includes(state.fields.work_state?.value) : null, 'work_state'),
        currentA: signal(state.fields.current_limit?.value, 'current_limit'), maximumCurrentA: {
          value: currentConfig?.max ?? null, available: Boolean(connected && admitted && online && discovered
            && observationServiceReady() && finite(currentConfig?.max)),
          measuredAt: serviceAt, receivedAt: serviceAt, source: 'shelly-evse' },
        phaseCurrentA: signal(phases ? config.phaseMap.map(index => phases[PHASE_KEYS[index]].current) : null, 'phase_info'),
        actualCurrentA: signal(phases ? Math.max(...['phase_a', 'phase_b', 'phase_c'].map(key => phases[key].current)) : null, 'phase_info'),
        voltageV: signal(phases ? Math.min(...['phase_a', 'phase_b', 'phase_c'].map(key => phases[key].voltage)) : null, 'phase_info'),
        phaseVoltageV: signal(phases ? config.phaseMap.map(index => phases[PHASE_KEYS[index]].voltage) : null, 'phase_info'),
        powerKw: signal(phases?.total_power, 'phase_info'),
        phaseMeasurements: phases ?? null, commissioning: snapshot().commissioning };
    },
    async acknowledgePermissionEvents(sequence) {
      if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > (state.permissionSequence ?? 0)) throw fail('invalid-evse-event-cursor');
      await write(() => {
        const before = copy(state);
        store.afterRollback?.(() => { state = before; });
        state.permissionEvents = (state.permissionEvents ?? []).filter(event => event.sequence > sequence);
        // A lost edge matters only to the connection it belonged to. Once the
        // charger is unplugged, an overflow must not block every later one.
        if (state.connection?.connected === false && !state.permissionEvents.length) delete state.permissionOverflow;
        try { persist(); } catch (cause) { state = before; throw cause; }
      });
    },
    liveCurrents() { const field = state.fields.phase_info;
      return { healthy: online && Boolean(live('phase_info')), currents: field ? config.phaseMap.map(i => field.value[['phase_a', 'phase_b', 'phase_c'][i]].current) : null,
        times: [field?.measuredAt, field?.measuredAt, field?.measuredAt], confirmedAt: field?.receivedAt ?? null }; },
    createController: options => createShellyController({ ...options, adapter }),
    close() { closed = true; rpcDiagnostics.close(); cancellation.abort(); unsubscribeStorage?.(); clearInterval(timer); disconnect(); client.removeListener('connect', connect); client.removeListener('message', receive); client.removeListener('offline', disconnect); client.removeListener('close', disconnect); },
  };
  return adapter;
}

const CURRENT_TEST_MS = 90_000;
const currentTestKeys = ['id', 'connectedAt', 'sessionId', 'phase', 'startedAt', 'expiresAt', 'confirmedAt',
  'originalCurrentA', 'appliedCurrentA', 'permissionAt', 'restoreCurrentA', 'pending'];
function validCurrentTest(value) {
  if (value == null) return true;
  const keys = value.probeDeadlineAt === undefined ? currentTestKeys : [...currentTestKeys, 'probeDeadlineAt'];
  return typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && Object.keys(value).every(key => keys.includes(key))
    && token(value.id) && value.id.length <= 128 && token(value.sessionId)
    && time(value.connectedAt) && time(value.startedAt) && value.startedAt >= value.connectedAt
    && value.expiresAt === value.startedAt + CURRENT_TEST_MS
    && (value.probeDeadlineAt === undefined || time(value.probeDeadlineAt)
      && value.probeDeadlineAt > value.startedAt && value.probeDeadlineAt <= value.expiresAt - 10_000)
    && ['proposed', 'applying', 'active', 'restoring', 'restored', 'superseded', 'uncertain'].includes(value.phase)
    && (value.confirmedAt === null || time(value.confirmedAt) && value.confirmedAt >= value.startedAt)
    && (value.permissionAt === null || time(value.permissionAt))
    && Number.isSafeInteger(value.originalCurrentA) && value.originalCurrentA >= 6
    && value.appliedCurrentA === 6
    && (value.restoreCurrentA === null || Number.isSafeInteger(value.restoreCurrentA)
      && value.restoreCurrentA >= value.appliedCurrentA && value.restoreCurrentA <= value.originalCurrentA)
    && (value.pending === null || typeof value.pending === 'object' && !Array.isArray(value.pending)
      && Object.keys(value.pending).filter(key => !['bootEpoch', 'nativeClock'].includes(key)).length === 3
      && Object.keys(value.pending).every(key => ['value', 'dispatchedAt', 'acceptedAt', 'bootEpoch', 'nativeClock'].includes(key))
      && (value.pending.bootEpoch === undefined || validShellyBootEpoch(value.pending.bootEpoch))
      && (value.pending.nativeClock === undefined || validShellyCommandClock(value.pending.nativeClock,
        value.pending.dispatchedAt, value.pending.bootEpoch))
      && Number.isSafeInteger(value.pending.value) && value.pending.value >= 6 && value.pending.value <= value.originalCurrentA
      && time(value.pending.dispatchedAt) && (value.pending.acceptedAt === null
        || time(value.pending.acceptedAt) && value.pending.acceptedAt >= value.pending.dispatchedAt));
}
const identificationKeys = ['purpose', 'identificationId', 'identificationConnectedAt', 'sessionId',
  'requestedAt', 'confirmedAt', 'permissionAt', 'startAt', 'witnessedCharging'];
const time = value => Number.isSafeInteger(value) && value >= 0;
const token = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const currentInstructionAt = field => Math.max(field.measuredAt, field.instructionAt ?? 0);
const acceptedReadback = (field, pending) => field.bootEpoch === pending.bootEpoch && pending.stage === 'accepted' && time(pending.acceptedAt)
  && field.readback?.measuredAt === field.measuredAt
  && field.readback.requestedAt >= pending.acceptedAt
  && field.readback.receivedAt >= field.readback.requestedAt;
const commandReadback = (field, pending, nativeEpoch) => field.bootEpoch === pending.bootEpoch && (pending.nativeClock
  ? nativeEpoch === pending.nativeClock.epoch && acceptedReadback(field, pending)
    && (shellyCommandSettingTime(field.measuredAt, pending)
      || field.commandSource === 'sys' && field.value === pending.value
        && shellyCommandWindow(pending) !== null && field.measuredAt > shellyCommandWindow(pending).lower)
  : (field.measuredAt >= pending.dispatchedAt
  // Integer native timestamps locate an update within a whole second. A
  // correlated read after acknowledgement can confirm that setting without
  // rounding the source clock forward or accepting an older second/cache.
  || field.measuredAt === Math.floor(pending.dispatchedAt / 1000) * 1000 && acceptedReadback(field, pending)));

const laterCurrentInstruction = (field, pending) => !(field.commandSource === 'sys' && field.value === pending.value)
  && (pending.nativeClock
    ? shellyCommandWindow(pending) === null || currentInstructionAt(field) >= shellyCommandWindow(pending).upper
    : currentInstructionAt(field) > pending.acceptedAt
  // The device can publish the changed value's partial notification after its
  // ACK. Its event clock is not a second current selection. A matching query
  // made after both the ACK and notification confirms the write in that native
  // whole second; preserve the original value and event clocks independently.
  && !(field.commandSource === 'rpc' && field.value === pending.value
    && field.measuredAt === Math.floor(pending.dispatchedAt / 1000) * 1000
    && Math.floor(currentInstructionAt(field) / 1000) * 1000 === field.measuredAt
    && acceptedReadback(field, { ...pending, stage: 'accepted' })));

// Attribution is shared with the runtime because individual adapter fields can
// update before the controller finishes and persists its refresh result.
export function shellyCurrentCommandReadback(field, pending, nativeEpoch) {
  return Boolean(field && field.invalidatedAt === undefined && pending && time(pending.acceptedAt) && field.value === pending.value
    && commandReadback(field, { ...pending, stage: 'accepted' }, nativeEpoch)
    && !laterCurrentInstruction(field, pending));
}

function validIdentificationPause(value, command = null) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === identificationKeys.length && Object.keys(value).every(key => identificationKeys.includes(key))
    && value.purpose === 'identification' && token(value.identificationId) && value.identificationId.length <= 128
    && token(value.sessionId) && time(value.identificationConnectedAt) && time(value.requestedAt)
    && value.requestedAt >= value.identificationConnectedAt && time(value.startAt)
    && value.startAt > value.requestedAt && value.startAt - value.requestedAt <= 5 * 60_000
    && (value.confirmedAt === null || time(value.confirmedAt) && value.confirmedAt >= value.requestedAt)
    && (value.permissionAt === null ? value.confirmedAt === null
      : time(value.permissionAt) && (value.permissionAt >= value.requestedAt
          || value.permissionAt === Math.floor(value.requestedAt / 1000) * 1000
          || command?.value === false && command.sessionId === value.sessionId
            && command.dispatchedAt >= value.requestedAt && command.acceptedAt <= value.confirmedAt
            && shellyCommandSettingTime(value.permissionAt, command))
        && time(value.confirmedAt) && value.permissionAt <= value.confirmedAt)
    && typeof value.witnessedCharging === 'boolean';
}

function shellyExecution(plan) {
  const planId = plan?.id ?? plan?.planId, periods = plan?.periods;
  if (!token(planId) || !time(plan?.deadlineAt) || !Array.isArray(periods) || !periods.length || periods.length > 24
    || periods.some((period, index) => !period || Object.keys(period).some(key => !['startAt', 'endAt'].includes(key))
      || !time(period.startAt) || period.endAt !== null && (!time(period.endAt) || period.endAt <= period.startAt)
      || index > 0 && (periods[index - 1].endAt === null || periods[index - 1].endAt > period.startAt))
    || periods.at(-1).endAt !== null) return null;
  return { planId, periods: copy(periods), finalStartAt: periods.at(-1).startAt, deadlineAt: plan.deadlineAt };
}
function validShellyExecution(value) {
  if (value === undefined || value === null) return true;
  const keys = ['planId', 'periods', 'finalStartAt', 'deadlineAt'];
  if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length
    || Object.keys(value).some(key => !keys.includes(key))) return false;
  const execution = shellyExecution(value);
  return execution !== null && value.finalStartAt === execution.finalStartAt;
}

export function validateShellyOwnershipState(initialState, association = initialState?.association) {
  if (initialState != null && (typeof initialState !== 'object' || Array.isArray(initialState) || initialState.version !== 1 || initialState.association !== association
    || Object.hasOwn(initialState, 'startup')
    || initialState.bootEpoch !== undefined && !validShellyBootEpoch(initialState.bootEpoch)
    || initialState.pending?.bootEpoch !== undefined && !validShellyBootEpoch(initialState.pending.bootEpoch)
    || initialState.pending?.nativeClock !== undefined && (!validShellyCommandClock(initialState.pending.nativeClock,
      initialState.pending.dispatchedAt, initialState.pending.bootEpoch)
      || !['start_charging', 'current_limit'].includes(initialState.pending.role) || !time(initialState.pending.dispatchedAt))
    || !validShellyCompatibility(initialState.compatibility)
    || !validShellyExecution(initialState.execution) || !validCurrentTest(initialState.currentTest) || !validShellyDeviceHold(initialState.deviceHold)
    || initialState.automaticPermission != null && (typeof initialState.automaticPermission !== 'object'
      || Array.isArray(initialState.automaticPermission) || Object.keys(initialState.automaticPermission).length !== 2
      || Object.keys(initialState.automaticPermission).some(key => !['value', 'measuredAt'].includes(key))
      || typeof initialState.automaticPermission.value !== 'boolean' || !time(initialState.automaticPermission.measuredAt)
        && !(initialState.automaticPermission.value === false && initialState.automaticPermission.measuredAt === null
          && validShellyBootEpoch(initialState.bootEpoch)))
    || initialState.chargeNowFailure != null && (typeof initialState.chargeNowFailure !== 'object'
      || Object.keys(initialState.chargeNowFailure).sort().join(',') !== 'reason,requestedAt'
      || initialState.chargeNowFailure.requestedAt !== null && !time(initialState.chargeNowFailure.requestedAt)
      || initialState.chargeNowFailure.reason !== 'startup-retries-exhausted')
    || initialState.scheduleTakeoverPending !== undefined && typeof initialState.scheduleTakeoverPending !== 'boolean'
    || initialState.automaticTakeover != null && (typeof initialState.automaticTakeover !== 'object'
      || Object.keys(initialState.automaticTakeover).some(key => !['sessionId', 'fingerprint'].includes(key))
      || !token(initialState.automaticTakeover.sessionId)
      || initialState.automaticTakeover.fingerprint !== null && !/^[a-f0-9]{64}$/.test(initialState.automaticTakeover.fingerprint))
    || initialState.permissionEventCursor !== undefined && (!Number.isSafeInteger(initialState.permissionEventCursor) || initialState.permissionEventCursor < 0)
    || initialState.lastCurrentInstructionAt !== undefined && !time(initialState.lastCurrentInstructionAt)
    || initialState.permissionCommand != null && (!token(initialState.permissionCommand.sessionId)
      || Object.keys(initialState.permissionCommand).filter(key => !['bootEpoch', 'nativeClock'].includes(key)).sort().join(',') !== 'acceptedAt,dispatchedAt,sessionId,value'
      || initialState.permissionCommand.bootEpoch !== undefined && !validShellyBootEpoch(initialState.permissionCommand.bootEpoch)
      || initialState.permissionCommand.nativeClock !== undefined && !validShellyCommandClock(initialState.permissionCommand.nativeClock,
        initialState.permissionCommand.dispatchedAt, initialState.permissionCommand.bootEpoch)
      || typeof initialState.permissionCommand.value !== 'boolean' || !time(initialState.permissionCommand.dispatchedAt)
      || !time(initialState.permissionCommand.acceptedAt) || initialState.permissionCommand.acceptedAt < initialState.permissionCommand.dispatchedAt)
    || initialState.provisional !== undefined && typeof initialState.provisional !== 'boolean'
    || initialState.owned != null && !validIdentificationPause(initialState.owned, initialState.permissionCommand)
    || initialState.pending?.owned != null && (!validIdentificationPause(initialState.pending.owned, initialState.permissionCommand)
      || initialState.pending.role !== 'start_charging' || initialState.pending.value !== false))) throw fail('unsupported-shelly-ownership');
}

/** The single serialized writer owns current limits and scoped internal pauses.
 * Identification restoration is an application obligation, never a native timer. */
export function createShellyController({ adapter, initialState, saveState = () => {}, clock = Date.now,
  canControl = () => false, hasAuthority = canControl, getIdentification, getPlan, getAllocation, onStatusChange = () => {} } = {}) {
  validateShellyOwnershipState(initialState, adapter.association);
  let state = initialState ? copy(initialState) : { version: 1, association: adapter.association, phase: 'off', manual: null, ownedPause: false, pending: null };
  // A saved diagnostic is not a decision made by this controller instance.
  // Native generation counters can repeat after a process restart.
  state.limiter = null;
  let closed = false, revision = 0, planningRevision = null, identification = null, enabled = false, queue = Promise.resolve(),
    takeoverResult = null, takeoverAttemptToken = null, takeoverAttemptRevision = null;
  let planningWait = null, requestedSessionPause = null, dueStopPass = null;
  // Commands in a row that were not carried out. The unresolved command itself
  // is saved; after a restart only the interval starts again from its minimum.
  let failedCommands = 0, refusedCommandAt = null, firstEcho = null;
  const sessionPauseScope = snapshot => requestedSessionPause
    && snapshot.session?.connected === true && requestedSessionPause.connectedAt === snapshot.session.connectedAt;
  const pauseSupersededAt = snapshot => sessionPauseScope(snapshot) && state.manual?.kind === 'enable'
    && state.manual.origin === 'external-command' && state.manual.detectedAt > requestedSessionPause.requestedAt
    ? state.manual.detectedAt : null;
  const sessionPaused = snapshot => Boolean(sessionPauseScope(snapshot) && pauseSupersededAt(snapshot) === null);
  const cancelPlanning = () => planningWait?.cancel();
  async function readPlan(snapshot, options, intentRevision, input) {
    if (closed || intentRevision !== revision) throw fail('evse-planning-revoked');
    const cancellation = new AbortController(), execution = state.execution;
    let cancel;
    const revoked = new Promise((_resolve, reject) => { cancel = () => {
      const cause = fail('evse-planning-revoked');
      cancellation.abort(cause); reject(cause);
    }; });
    const waiting = { cancel, ownedStopDue: () => {
      const current = adapter.snapshot(), permission = current.fields.start_charging;
      // An incomplete current return never enters this plan wait. Once the
      // Stop/return finishes, its false permission cannot cancel new planning.
      return !options.takeover && !state.pending && execution && permission?.value === true
        && state.execution === execution && acceptedGap(current, input, intentRevision) === execution;
    } };
    planningWait = waiting;
    try {
      const plan = await Promise.race([getPlan(copy(snapshot), { ...options, signal: cancellation.signal }), revoked]);
      if (closed || intentRevision !== revision) throw fail('evse-planning-revoked');
      return plan;
    } finally { if (planningWait === waiting) planningWait = null; }
  }
  const notifyStatus = () => {
    // Recording is an observer, never part of device command authority.
    try { onStatusChange()?.catch?.(() => {}); } catch {}
  };
  const persist = async () => { await saveState(copy(state)); notifyStatus(); };
  const limitCurrent = context => shellyCurrentLimit({ config: adapter.config, ...context,
    nativeCurrentA: state.manualCurrentA, shelly: adapter.liveCurrents(), now: clock() });
  const rememberLimiter = (limitation, context, snapshot) => {
    state.limiter = { ...limitation,
      sourceEpochs: [context.property?.evidence?.epoch ?? null, context.easee?.evidence?.epoch ?? null],
      scope: { generation: snapshot.generation,
        sessionId: snapshot.session?.sessionId, connectedAt: snapshot.session?.connectedAt } };
  };
  const scopedCommandReadback = (field, pending) => commandReadback(field, pending, adapter.commandClock?.()?.epoch);
  const settingReadback = (field, pending) => scopedCommandReadback(field, pending)
    // Numeric current recovery can compare two observations on the device's
    // own clock. A fresh post-ACK read of a changed setting verifies the result
    // even when that clock trails ours. Do not apply this to Start/Stop ownership,
    // unchanged cached settings, missing ACKs or identification restoration.
    || pending.role === 'current_limit' && pending.association === state.association && pending.sessionId === state.sessionId
      && Number.isSafeInteger(state.lastCurrent) && state.lastCurrent !== pending.value
      && time(state.lastCurrentAtSource) && field.measuredAt > state.lastCurrentAtSource
      && currentInstructionAt(field) > (state.lastCurrentInstructionAt ?? state.lastCurrentAtSource)
      && acceptedReadback(field, pending);
  // An explicit refusal is an answer and keeps its own rules.
  const commandChecked = (field, pending) => refusedCommandAt !== pending.dispatchedAt && fresh(field)
    && shellyCommandChecked(field, pending, failedCommands);
  // A clock that cannot be checked just now delays the decision. It must not
  // turn our own command into someone else's instruction.
  // The same value set again two seconds or more later is a second instruction.
  const unansweredEcho = (field, pending, role) => {
    if (!shellyUnansweredEcho(field, pending, pending.nativeClock?.epoch, role)) return false;
    // A status reading can date the same change to its whole second.
    if (firstEcho?.dispatchedAt !== pending.dispatchedAt || field.measuredAt < firstEcho.at)
      firstEcho = { dispatchedAt: pending.dispatchedAt, at: field.measuredAt };
    return field.measuredAt - firstEcho.at < 2000;
  };
  const commandClockVerified = pending => !pending.nativeClock || adapter.commandClock?.()?.epoch === pending.nativeClock.epoch;
  const commandCheckResult = (pending, outcome, role = pending.role) => {
    const attempt = failedCommands + 1;
    if (outcome === 'applied') failedCommands = 0;
    else if (outcome !== 'superseded') failedCommands++;
    adapter.recordCommandCheck?.({ role, value: pending.value, requestedAt: pending.dispatchedAt, outcome, attempt,
      ...(outcome === 'applied' || outcome === 'superseded' ? {} : { nextCheckMs: shellyCommandCheckDelay(failedCommands) }) });
  };
  const scheduleToken = snapshot => snapshot.nativeScheduleFingerprint ?? (snapshot.nativeScheduleActive ? 'active' : null);
  const systemEcho = (field, value) => field?.commandSource === 'sys' && field.value === value;
  const rememberCurrent = field => {
    state.lastCurrent = field.value; state.lastCurrentAtSource = field.measuredAt;
    state.lastCurrentInstructionAt = currentInstructionAt(field);
  };
  const observeCurrentChoice = (field, session) => {
    if (isShellyRebootBaseline(field, adapter.snapshot())) return;
    const instructionAt = currentInstructionAt(field);
    // With current control enabled, the carried setting is only readback.
    // Only a later instruction belongs to this physical connection. Basic
    // scheduling still leaves the entire current setting to the charger.
    const boundary = adapter.config.limiterEnabled ? session.connectedAt : 0;
    if (instructionAt > Math.max(boundary, state.lastCurrentInstructionAt ?? state.lastCurrentAtSource ?? 0)
      && !systemEcho(field, state.lastCurrent))
      state.manualCurrentA = field.value < adapter.config.maximumCurrentA ? field.value : null;
  };
  const manualEvent = (field, pending = null) => {
    // RPC names a command channel, not its sender. A same-second matching
    // instruction may be our unresolved write; retain the restriction without
    // claiming an external actor or treating it as confirmed application control.
    const unresolvedEcho = pending?.role === 'start_charging' && pending.sessionId === state.sessionId
      && pending.value === field.value && time(pending.dispatchedAt) && field.commandSource === 'rpc'
      && field.receivedAt >= pending.dispatchedAt
      && Math.floor(field.measuredAt / 1000) === Math.floor(pending.dispatchedAt / 1000)
      && (pending.stage !== 'accepted' || !time(pending.acceptedAt) || field.measuredAt < pending.dispatchedAt);
    const unresolvedClockEcho = pending?.nativeClock && pending.role === 'start_charging'
      && pending.sessionId === state.sessionId && pending.value === field.value && field.commandSource === 'rpc'
      && pending.stage !== 'accepted' && field.receivedAt >= pending.dispatchedAt
      && (field.readback ? shellyCommandSettingTime : shellyCommandEventTime)(field.measuredAt,
        { ...pending, acceptedAt: field.receivedAt });
    return { kind: field.value ? 'enable' : 'stop', detectedAt: field.measuredAt,
      origin: unresolvedEcho || unresolvedClockEcho ? 'unknown' : field.commandSource === 'sys' ? 'device' : field.commandSource ? 'external-command' : 'unknown',
      commandSource: field.commandSource ?? null };
  };
  const rememberPermissionCommand = pending => {
    if (pending?.role === 'start_charging' && pending.stage === 'accepted' && time(pending.acceptedAt))
      state.permissionCommand = { value: pending.value, dispatchedAt: pending.dispatchedAt,
        acceptedAt: pending.acceptedAt, sessionId: pending.sessionId,
        ...(pending.nativeClock ? { nativeClock: copy(pending.nativeClock) } : {}),
        ...(pending.bootEpoch === undefined ? {} : { bootEpoch: pending.bootEpoch }) };
  };
  const captureCommandClock = pending => {
    const nativeClock = adapter.commandClock?.();
    if (nativeClock) pending.nativeClock = nativeClock;
    else delete pending.nativeClock;
  };
  const commandReceiptTimes = (pending, receipt) => {
    if (!receipt || !time(receipt.requestedAt) || !time(receipt.receivedAt)
      || receipt.requestedAt < pending.dispatchedAt || receipt.receivedAt < receipt.requestedAt
      || receipt.receivedAt > clock()) throw fail('evse-command-unconfirmed');
    return { dispatchedAt: receipt.requestedAt, acceptedAt: receipt.receivedAt };
  };
  const afterPermissionDispatch = (field, pending) => {
    const window = shellyCommandWindow(pending);
    return window ? adapter.commandClock?.()?.epoch === pending.nativeClock.epoch && field.measuredAt > window.lower
      : field.measuredAt > pending.dispatchedAt;
  };
  const laterPermissionInstruction = (field, pending) => {
    const window = shellyCommandWindow(pending);
    return window ? field.measuredAt >= window.upper : field.measuredAt > pending.acceptedAt;
  };
  const permissionClockEcho = (event, command, field) => time(event.valueUpdatedAt)
    ? shellyCommandSettingTime(event.valueUpdatedAt, command)
    : shellyCommandEventTime(event.eventAt, command)
      || field?.commandSource === 'rpc' && field.value === command.value
        && event.eventAt >= field.measuredAt && shellyCommandSettingTime(field.measuredAt, command);
  const permissionEventReadback = (event, command, field) => fresh(field)
    && field.readback?.measuredAt === field.measuredAt
    && field.readback.requestedAt >= Math.max(command.acceptedAt, event.receivedAt)
    && field.readback.receivedAt >= field.readback.requestedAt;
  // Runtime authority itself reads status. This pure preview cannot call it.
  const devicePermission = snapshot => shellyDevicePermission({ hold: state.deviceHold,
    sessionId: state.sessionId, ownedPause: state.ownedPause, lastStart: state.lastStart,
    pending: state.pending, cursor: state.permissionEventCursor, snapshot, now: clock(), maxAgeMs: adapter.config.maxAgeMs });
  async function reconcilePermissionEvents(snapshot, pending = state.pending) {
    const events = (snapshot.permissionEvents ?? []).filter(event => event.sequence > (state.permissionEventCursor ?? 0));
    const command = pending?.role === 'start_charging' && pending.stage === 'accepted' && time(pending.acceptedAt)
      ? pending : state.permissionCommand;
    const currentPermission = snapshot.fields.start_charging;
    const possibleClockEcho = event => command?.nativeClock && event.sessionId === command.sessionId
      && event.value === command.value && event.commandSource === 'rpc'
      && event.receivedAt >= command.dispatchedAt && permissionClockEcho(event, command, currentPermission);
    // Losing the current clock check cannot turn a queued own echo into a
    // permanent manual instruction. Retain it for rechecking, while an opposite
    // or independently dated instruction still proceeds through normal priority.
    if (command?.nativeClock && snapshot.reboot?.epoch === command.nativeClock.epoch && events.some(possibleClockEcho)
      && (adapter.commandClock?.()?.epoch !== command.nativeClock.epoch
        || events.some(event => possibleClockEcho(event) && !permissionEventReadback(event, command, currentPermission)))
      && events.every(event => event.commandSource === 'sys' || possibleClockEcho(event))) return false;
    const projected = devicePermission(snapshot);
    const before = copy(state);
    state.deviceHold = projected.hold;
    const permissionRestored = !projected.held && !projected.hold && (before.deviceHold
      || events.some(event => event.commandSource === 'sys' && event.value === false
        && snapshot.fields.start_charging?.value === true && fresh(snapshot.fields.start_charging)
        && snapshot.fields.start_charging.readback?.requestedAt >= event.receivedAt));
    if (projected.pauseBroken) {
      compatibilityEvent(state.compatibility, 'shelly-pause-interrupted', clock(), { policy: 'permission-transition' });
      state.owned = null; state.ownedPause = false; state.automaticPermission = null;
      if (state.pending?.owned) delete state.pending.owned;
    }
    if (!events.length) {
      if (permissionRestored) compatibilityEvent(state.compatibility, 'shelly-permission-restored', clock(), { policy: 'permission-transition' });
      try { await persist(); } catch (cause) { state = before; throw cause; }
      if (snapshot.permissionEvents?.length && adapter.acknowledgePermissionEvents)
        await adapter.acknowledgePermissionEvents(state.permissionEventCursor);
      return false;
    }
    let external = false, previousPermission = before.lastStart;
    for (const event of events) {
      state.permissionEventCursor = event.sequence;
      if (event.sessionId !== snapshot.session?.sessionId || event.connectedAt !== snapshot.session?.connectedAt
        || !time(event.connectedAt) || event.eventAt < event.connectedAt) continue;
      // Initial false with Auto charge disabled is ordinary readback, not an
      // interruption. Batch transitions still compare each edge in order.
      if (projected.held || projected.pauseBroken || previousPermission !== event.value && typeof previousPermission === 'boolean')
        compatibilityPermission(state.compatibility, event, clock(), adapter.deviceInfo?.());
      previousPermission = event.value;
      const field = snapshot.fields.start_charging;
      // A notification clock dates publication, not necessarily a new setting.
      // Its own update timestamp, or a fresh query of the matching setting,
      // retains that distinction even after the pending command completed.
      const confirmedCommandEcho = typeof command?.value === 'boolean' && event.value === command.value
        && event.commandSource === 'rpc' && field?.commandSource === 'rpc'
        && event.receivedAt >= command.dispatchedAt
        && (time(event.valueUpdatedAt) ? event.valueUpdatedAt === field.measuredAt : event.eventAt >= field.measuredAt)
        && fresh(field) && field.value === command.value && field.measuredAt === Math.floor(command.dispatchedAt / 1000) * 1000
        && permissionEventReadback(event, command, field)
        && scopedCommandReadback(field, { ...command, stage: 'accepted' });
      const own = !external && command?.sessionId === event.sessionId && command.value === event.value
        && event.commandSource === 'rpc'
        && (command.nativeClock ?
          adapter.commandClock?.()?.epoch === command.nativeClock.epoch
          && event.receivedAt >= command.dispatchedAt && permissionClockEcho(event, command, field)
          && permissionEventReadback(event, command, field)
          : (event.valueUpdatedAt ?? event.eventAt) >= command.dispatchedAt
            && (event.valueUpdatedAt ?? event.eventAt) <= command.acceptedAt || confirmedCommandEcho);
      const systemPermission = event.value !== null && event.commandSource === 'sys';
      // Without a reply this may be our own command. The check after the wait
      // decides; until then it is neither ours nor someone else's instruction.
      const unanswered = !external && pending?.role === 'start_charging' && pending.stage === 'dispatched'
        && pending.sessionId === event.sessionId && unansweredEcho({ ...event, measuredAt: event.valueUpdatedAt ?? event.eventAt,
          bootEpoch: pending.bootEpoch }, pending);
      if (own || unanswered || systemPermission) continue;
      external = true;
      state.deviceHold = null;
      state.manual = event.value === null
        ? { ...manualEvent({ ...event, measuredAt: event.eventAt }), kind: 'instruction-unconfirmed' }
        : manualEvent({ ...event, measuredAt: event.eventAt }, pending);
      state.owned = null; state.ownedPause = false; state.automaticPermission = null;
      state.execution = null; state.provisional = false;
    }
    if (permissionRestored) compatibilityEvent(state.compatibility, 'shelly-permission-restored', clock(), { policy: 'permission-transition' });
    try { await persist(); } catch (cause) { state = before; throw cause; }
    // A restart between these writes reprocesses only the saved cursor; an
    // uncommitted controller decision never removes a native permission edge.
    await adapter.acknowledgePermissionEvents?.(state.permissionEventCursor);
    return external;
  }
  const sameSetting = (left, right) => left?.value === right?.value && left?.measuredAt === right?.measuredAt;
  const fresh = field => field?.invalidatedAt === undefined
    && (field?.measuredAt > 0 && field.measuredAt <= clock() || isShellyUntimedRebootBaseline(field, adapter.snapshot())
      && (field.readback.admittedAt === undefined || field.readback.admittedAt <= clock())) && field.receivedAt <= clock()
    && clock() - field.receivedAt <= adapter.config.maxAgeMs && !field.retained;
  const physicalFresh = field => fresh(field) && clock() - field.measuredAt <= adapter.config.maxAgeMs;
  const physicalZero = snapshot => physicalFresh(snapshot.fields.phase_info) && snapshot.powerKw === 0
    && adapter.liveCurrents().healthy && adapter.liveCurrents().currents.every(value => value < .5);
  // The accepted owner may finish a finite period while a replacement proposal
  // is unavailable. This grants only its due Stop, never a future Start.
  const acceptedGap = (snapshot, input, intentRevision) => {
    const execution = state.execution, now = clock(), test = state.currentTest;
    if (closed || intentRevision !== revision || input?.enabled !== true || input.takeover || input.chargeNow || input.sessionPause
      || !execution || state.provisional || state.manual || state.owned || identification || state.automaticTakeover
      || state.scheduleTakeoverPending || takeoverResult?.state === 'pending' || snapshot.nativeScheduleActive
      || test && !['restored', 'superseded'].includes(test.phase)
      || snapshot.association !== state.association || snapshot.session?.connected !== true
      || snapshot.session.sessionId !== state.sessionId || !time(snapshot.session.connectedAt)
      || !execution.periods.some(period => period.endAt !== null && period.endAt <= now)
      || execution.periods.some(period => period.startAt <= now && (period.endAt === null || period.endAt > now))) return null;
    return execution;
  };
  const confirmedOwnedStop = snapshot => {
    const permission = snapshot.fields.start_charging, command = state.permissionCommand;
    return state.ownedPause && !devicePermission(snapshot).held && state.lastStart === false && fresh(permission) && permission.value === false
      && permission.measuredAt === state.lastStartAt && command?.value === false
      && command.sessionId === state.sessionId && time(command.acceptedAt)
      && scopedCommandReadback(permission, { ...command, stage: 'accepted' });
  };
  const ownsDueStop = () => dueStopPass && canControl()
    && acceptedGap(adapter.snapshot(), dueStopPass.input, dueStopPass.revision) === dueStopPass.execution
    && (!dueStopPass.stopped || confirmedOwnedStop(adapter.snapshot()))
    && (!state.pending || state.pending === dueStopPass.pending);
  const instructionObservationReady = snapshot => snapshot.observationReady === true
    && (snapshot.notificationPending ?? []).every(role => role === 'current_limit');
  const idleCurrentSetting = (snapshot, context) => {
    const physical = adapter.liveCurrents();
    if (!fresh(snapshot.fields.start_charging) || snapshot.fields.start_charging.value !== false
      || !fresh(snapshot.fields.work_state) || !adapter.config.connectedStates.includes(snapshot.fields.work_state.value)
      || adapter.config.chargingStates.includes(snapshot.fields.work_state.value)
      || !physical.healthy || !physical.currents.every(value => value < .5)
      || snapshot.fields.phase_info?.value.total_power !== 0) return null;
    // Idle is a confirmed permission-off stop, never a momentary zero draw.
    // Its stable standby pilot still respects native and vehicle ceilings.
    const cap = Math.floor(Math.min(adapter.config.fallbackCurrentA, adapter.config.maximumCurrentA,
      ...adapter.config.mainFuseA.map((value, phase) => value - adapter.config.marginA[phase]),
      ...[state.manualCurrentA, vehiclePilotLimit(context.vehicleCurrentA, adapter.config.minimumCurrentA)]
        .filter(value => finite(value) && value >= 0)) / adapter.config.currentStepA) * adapter.config.currentStepA;
    return cap < adapter.config.minimumCurrentA ? 0 : cap;
  };
  async function refreshCommandReadback(role, scope) {
    await adapter.refresh({ force: true });
    // A delayed notification may arrive after the confirmation query started.
    // Its revision correctly fences that reply. Join the queued read, with at
    // most one further forced refresh; an unresolved result never retries Set.
    if (adapter.snapshot().notificationPending?.includes(role)) await adapter.refresh({ force: true });
    const actual = adapter.snapshot();
    // Confirm only this setting. Other pending fields still close mutation
    // readiness, while an actual disconnect/replug always breaks the scope.
    if (actual.notificationPending?.includes(role) || !actual.online
      || actual.association !== scope.association || actual.generation !== scope.generation
      || actual.session?.connected !== scope.session?.connected || actual.session?.sessionId !== scope.session?.sessionId
      || actual.session?.connectedAt !== scope.session?.connectedAt) throw fail('evse-command-unconfirmed');
  }
  const takeoverToken = snapshot => hash([snapshot.association, snapshot.generation, snapshot.session?.sessionId,
    snapshot.session?.connectedAt, snapshot.fields.start_charging?.value, snapshot.fields.start_charging?.measuredAt,
    snapshot.fields.current_limit?.value, snapshot.fields.current_limit?.measuredAt, snapshot.notificationRevision,
    scheduleToken(snapshot), snapshot.nativeScheduleRevision ?? null, snapshot.reboot?.epoch ?? null]);
  const automaticFingerprint = snapshot => hash([snapshot.association, snapshot.session?.sessionId,
    snapshot.fields.start_charging?.value, snapshot.fields.start_charging?.measuredAt,
    snapshot.fields.current_limit?.value, snapshot.fields.current_limit?.measuredAt, snapshot.notificationRevision,
    scheduleToken(snapshot), snapshot.nativeScheduleRevision ?? null, snapshot.reboot?.epoch ?? null]);
  const takeoverStatus = snapshot => {
    // Runtime authority consults controller status, so this read-only view must
    // not call canControl recursively. Every actual takeover rechecks it below.
    const reason = closed ? 'evse-control-unavailable'
      : !snapshot.online || !snapshot.controlReady || !snapshot.session?.connected
        || !fresh(snapshot.fields.start_charging) || !fresh(snapshot.fields.current_limit)
        || !fresh(snapshot.fields.work_state) ? snapshot.error ?? 'evse-control-unavailable'
        // An accepted current write may still leave the previous native value
        // in this snapshot. Its token must not invite a takeover until the
        // command's own fresh readback has settled that instruction boundary.
        // An expired uncertain command remains historical evidence. A new
        // explicit takeover may supersede it after the fresh native checks
        // above, without inventing the missing acknowledgement or replaying it.
        : state.pending && clock() < state.pending.expiresAt ? 'evse-command-unconfirmed'
          : adapter.config.limiterEnabled && snapshot.currentControlReady === false ? 'evse-current-control-unavailable'
            : snapshot.nativeScheduleActive && snapshot.nativeScheduleTakeoverSupported !== true ? 'evse-native-schedule-unsupported' : null;
    return { available: reason === null, token: reason === null ? takeoverToken(snapshot) : null,
      reason: takeoverResult?.reason ?? reason, ...(takeoverResult ? { state: takeoverResult.state, attemptToken: takeoverAttemptToken } : {}) };
  };
  const ownSetting = snapshot => state.owned && state.owned.sessionId === snapshot.session?.sessionId
    && state.owned.identificationConnectedAt === snapshot.session?.connectedAt
    && state.owned.confirmedAt !== null && fresh(snapshot.fields.start_charging)
    && snapshot.fields.start_charging.value === false
    && snapshot.fields.start_charging.measuredAt === state.owned.permissionAt && state.lastStart === false && state.ownedPause;
  const status = () => {
    const snapshot = adapter.snapshot(), projected = devicePermission(snapshot);
    // Command admission and committed observation evidence have separate lives.
    // A failed query or unrelated pending current update cannot erase fresh
    // matching permission; changes, invalid input and expiry still withdraw it.
    const instructionEvidenceReady = (!snapshot.reboot?.incident || state.bootEpoch === snapshot.reboot.epoch)
      && (snapshot.controlReady || instructionObservationReady(snapshot));
    const owned = projected.pauseBroken ? null : state.owned ?? null;
    const permission = snapshot.fields.start_charging;
    const userPause = sessionPaused(snapshot);
    const economicPause = (state.execution || userPause)
      && snapshot.session?.connected === true && state.sessionId === snapshot.session.sessionId
      && !projected.pauseBroken && !projected.held && state.ownedPause && state.lastStart === false && fresh(permission)
      && sameSetting(permission, { value: false, measuredAt: state.lastStartAt });
    const identificationPause = !projected.pauseBroken && !projected.held && ownSetting(snapshot);
    const ownsInstruction = Boolean(snapshot.online && instructionEvidenceReady && !state.manual && state.pending?.role !== 'start_charging'
      && !snapshot.nativeScheduleActive && (identificationPause || economicPause));
    const physical = snapshot.fields.phase_info, work = snapshot.fields.work_state;
    // Economic pauses can start while the vehicle is already idle. Current
    // physical no-draw evidence confirms that permission; identification still
    // requires the separately witnessed charging-to-stopped transition.
    const pauseEvidence = identificationPause ? owned.witnessedCharging && physicalFresh(work)
      && physical?.measuredAt >= owned.requestedAt && work?.measuredAt >= owned.requestedAt
      : economicPause && fresh(work) && physical?.measuredAt >= permission.measuredAt;
    const pauseConfirmed = Boolean(ownsInstruction && pauseEvidence && physicalFresh(physical)
      && adapter.config.connectedStates.includes(work.value) && !adapter.config.chargingStates.includes(work.value)
      && physical.value.total_power === 0 && PHASE_KEYS.every(key => physical.value[key]?.current < .5));
    const manual = state.manual ?? (snapshot.nativeScheduleActive ? { kind: 'native-schedule' } : null);
    const stopped = manual?.kind === 'stop' || snapshot.fields.start_charging?.value === false
      && (projected.held || projected.pauseBroken || !state.ownedPause && !state.pending?.owned);
    // An accepted permission and schedule keep their own readback. Changing the
    // pilot does not erase them while fresh matching native permission remains.
    // Physical charging/pausing still has the separate measured-evidence gate.
    const permissionConfirmed = Boolean(snapshot.online && instructionEvidenceReady
      && snapshot.session?.connected === true && state.sessionId === snapshot.session.sessionId
      && fresh(permission) && sameSetting(permission, { value: state.lastStart, measuredAt: state.lastStartAt })
      && state.pending?.role !== 'start_charging' && !projected.pauseBroken && !projected.held
      && !manual && !snapshot.nativeScheduleActive && !state.scheduleTakeoverPending
      && !['unavailable', 'ownership-uncertain'].includes(state.phase));
    const currentAdjustment = { pending: state.pending?.role === 'current_limit',
      reason: state.pending?.role === 'current_limit' ? state.reason ?? state.pending.reason : null,
      stage: state.pending?.role === 'current_limit' ? state.pending.stage : state.currentExecutionStage ?? null };
    const scheduleConfirmed = permissionConfirmed && Boolean(state.execution);
    const sessionPauseConfirmed = Boolean(userPause && snapshot.online && fresh(permission) && permission.value === false
      && state.pending?.role !== 'start_charging' && fresh(work) && physicalFresh(physical)
      && physical.measuredAt >= requestedSessionPause.requestedAt
      && adapter.config.connectedStates.includes(work.value) && !adapter.config.chargingStates.includes(work.value)
      && physical.value.total_power === 0 && PHASE_KEYS.every(key => physical.value[key]?.current < .5));
    // Saving session intent does not publish a native command. A reply waiting
    // for admission does not itself revoke the fresh committed connection used
    // by Pause; execution still joins admission and revalidates below.
    const pauseInputReady = snapshot.controlReady || snapshot.observationReady
      && ['evse-input-persistence-pending', 'evse-source-time-pending'].includes(snapshot.commandBlockReason);
    return { ...copy(state), devicePermissionHeld: projected.held, owned: owned ? copy(owned) : null, planningRevision, enabled, manual,
      scheduleConfirmed, currentAdjustment,
      takeover: takeoverStatus(snapshot),
      takeoverRequired: Boolean(projected.held || snapshot.nativeScheduleActive || ['stop', 'schedule', 'window'].includes(manual?.kind)
        || permission?.value === false && !projected.held && !(state.ownedPause && !projected.pauseBroken
          && fresh(permission) && sameSetting(permission, { value: false, measuredAt: state.lastStartAt }))),
      externalStopAt: state.manual?.kind === 'stop' && state.manual.origin === 'external-command' ? state.manual.detectedAt : null,
      sessionPause: { available: !closed && snapshot.online && pauseInputReady && snapshot.session?.connected === true
          && fresh(permission) && fresh(work), active: userPause,
        ...(sessionPauseScope(snapshot) ? { requestedAt: requestedSessionPause.requestedAt } : {}),
        ...(pauseSupersededAt(snapshot) !== null ? { supersededAt: pauseSupersededAt(snapshot) } : {}),
        confirmed: sessionPauseConfirmed,
        reason: userPause && !sessionPauseConfirmed ? 'session-pause-unconfirmed' : null },
      identification: identification ? copy(identification) : null, ownsInstruction, pauseConfirmed, nativeExpiry: false,
      snapshot: { ...snapshot, stopped, manualStop: stopped }, session: snapshot.session,
      handoverConfirmed: !state.pending && !owned
        && (!state.currentTest || ['restored', 'superseded'].includes(state.currentTest.phase)), confirmed: permissionConfirmed };
  };
  async function refreshIdentification(snapshot) {
    const request = typeof getIdentification === 'function' ? await getIdentification(copy(snapshot)) : null, now = clock();
    if (request != null && (!request || typeof request !== 'object' || Array.isArray(request)
      || Object.keys(request).some(key => !['id', 'connectedAt', 'phase', 'pauseUntil', 'mode', 'probeUntil', 'returnStartAt', 'minimumCurrent', 'prepareOnly'].includes(key))
      || request.minimumCurrent !== undefined && typeof request.minimumCurrent !== 'boolean'
      || request.prepareOnly !== undefined && (request.prepareOnly !== true || request.minimumCurrent !== true
        || request.mode !== undefined || request.phase === 'pausing')
      || !token(request.id) || request.id.length > 128 || !time(request.connectedAt) || request.connectedAt > now
      || !['waiting', 'charging', 'pausing'].includes(request.phase)
      || request.phase === 'pausing' && (!time(request.pauseUntil) || request.pauseUntil - now > 5 * 60_000)
      || request.phase !== 'pausing' && request.pauseUntil !== undefined
      || request.mode !== undefined && !['normal', 'probe'].includes(request.mode)
      || request.mode === 'probe' && (!time(request.probeUntil) || !time(request.returnStartAt) || request.probeUntil >= request.returnStartAt
        || request.probeUntil - now > 5 * 60_000 || request.returnStartAt - now > 48 * 3600_000)
      || request.mode !== 'probe' && ['probeUntil', 'returnStartAt'].some(key => request[key] !== undefined))) throw fail('invalid-identification-request');
    identification = request && request.connectedAt === snapshot.session?.connectedAt && snapshot.session?.connected === true
      && (request.phase !== 'pausing' || request.pauseUntil > now) ? copy(request) : null;
  }
  async function manageCurrentTest({ snapshot, intentRevision, request = null, context = null, early = false,
    releaseProbe = false, economicWait = false }) {
    let test = state.currentTest;
    const current = snapshot.fields.current_limit;
    const terminal = () => !test || ['restored', 'superseded'].includes(test.phase);
    const sameSession = () => snapshot.session?.connected === true && snapshot.session.sessionId === test.sessionId
      && snapshot.session.connectedAt === test.connectedAt;
    const usable = () => !closed && intentRevision === revision && canControl()
      && snapshot.association === state.association && snapshot.online && snapshot.controlReady
      && snapshot.identificationCurrentReady === true && fresh(current)
      && (!state.pending || state.pending.stage === 'proposed');
    const desired = request?.minimumCurrent === true && request.phase !== 'pausing' && !state.manual
      && !snapshot.nativeScheduleActive && request.connectedAt === snapshot.session?.connectedAt;
    if (terminal()) {
      if (early || devicePermission(snapshot).held || !desired || test?.id === request.id || !usable()
        || !snapshot.session?.connected || !Number.isSafeInteger(current?.value)
        || current.value < adapter.config.minimumCurrentA || current.value > adapter.config.maximumCurrentA) return;
      // Saving this fixed scope precedes any write. Ordinary polling/restart
      // cannot renew its deadline or repeat a completed attempt with the same id.
      test = { id: request.id, connectedAt: request.connectedAt, sessionId: snapshot.session.sessionId,
        phase: 'proposed', startedAt: clock(), expiresAt: clock() + CURRENT_TEST_MS,
        confirmedAt: null, originalCurrentA: current.value, appliedCurrentA: adapter.config.minimumCurrentA,
        permissionAt: current.measuredAt, restoreCurrentA: null, pending: null };
      test.expiresAt = test.startedAt + CURRENT_TEST_MS;
      state.currentTest = test;
      await persist();
    }
    if (terminal() || !usable()) return;
    if (test.pending) {
      const pending = test.pending;
      const confirmed = shellyCurrentCommandReadback(current, pending, adapter.commandClock?.()?.epoch);
      if (confirmed) {
        test.permissionAt = current.measuredAt; test.pending = null;
        test.phase = test.restoreCurrentA === null ? 'active' : 'restored';
        test.confirmedAt ??= clock(); rememberCurrent(current); await persist();
      } else if (currentInstructionAt(current) > pending.dispatchedAt && (current.value !== pending.value
        || time(pending.acceptedAt) && laterCurrentInstruction(current, pending))) {
        test.phase = 'superseded'; test.pending = null; await persist();
      } else if (commandChecked(current, pending) && commandClockVerified(pending) && unansweredEcho(current, pending, 'current_limit')) {
        commandCheckResult(pending, 'applied', 'current_limit');
        test.permissionAt = current.measuredAt; test.pending = null;
        test.phase = test.restoreCurrentA === null ? 'active' : 'restored';
        test.confirmedAt ??= clock(); rememberCurrent(current); await persist();
      } else if (commandChecked(current, pending) && !shellySettingSince(current, pending, 'current_limit')) {
        commandCheckResult(pending, 'not-applied', 'current_limit');
        test.pending = null; test.phase = test.restoreCurrentA === null ? 'proposed' : 'restoring'; await persist();
      } else if (commandChecked(current, pending) && !unansweredEcho(current, pending, 'current_limit')) {
        // A later selection of the same value is a native choice.
        commandCheckResult(pending, 'superseded', 'current_limit');
        test.phase = 'superseded'; test.pending = null; await persist();
      } else {
        // An absent acknowledgement cannot be replaced by matching amperage.
        // Preserve the duty and expose uncertainty until the check decides.
        test.phase = 'uncertain'; await persist(); return;
      }
    }
    if (terminal()) return;
    const expectedValue = test.phase === 'proposed' ? test.originalCurrentA : test.appliedCurrentA;
    if (current.value !== expectedValue || current.measuredAt !== test.permissionAt
      || currentInstructionAt(current) > (state.lastCurrentInstructionAt ?? test.permissionAt)) {
      if (currentInstructionAt(current) > test.permissionAt && systemEcho(current, expectedValue)) {
        test.permissionAt = current.measuredAt; rememberCurrent(current); await persist();
      } else {
        // A changed native limit, including a same-value external selection,
        // owns its new value. Restoring would overwrite that instruction.
        test.phase = 'superseded'; await persist(); return;
      }
    }
    const ending = clock() >= test.expiresAt || !sameSession() || !early && (!desired || request.id !== test.id);
    if (early && !ending && test.phase !== 'restoring') return;
    if (ending && test.phase === 'proposed') { test.phase = 'restored'; await persist(); return; }
    if (test.phase === 'uncertain') return;
    let target = test.appliedCurrentA;
    const restoring = ending || test.phase === 'restoring';
    if (restoring) {
      // A probe budget based on the confirmed low ceiling must retain it until
      // the accepted economic wait has fresh zero-draw evidence. Raising the
      // pilot while the car is still stopping could exceed the energy allowance.
      // The probe deadline retains this duty across restart. Native Stop also
      // requires physical completion during an ordinary current comparison,
      // even when Charge now or Automatic OFF has cleared economic execution.
      const waiting = economicWait || state.execution?.periods?.length && !state.execution.periods.some(period => period.startAt <= clock()
        && (period.endAt === null || period.endAt > clock()));
      const permission = snapshot.fields.start_charging, physical = snapshot.fields.phase_info, work = snapshot.fields.work_state;
      const stopped = permission?.value === false && fresh(permission) && physicalFresh(physical)
        && physical.measuredAt >= permission.measuredAt && fresh(work)
        && adapter.config.connectedStates.includes(work.value) && !adapter.config.chargingStates.includes(work.value)
        && physical.value.total_power === 0 && PHASE_KEYS.every(key => physical.value[key]?.current < .5);
      // A BMW correlation pause can follow the current comparison in this
      // same attempt. Keep its lower pilot before Stop is dispatched as well
      // as while the car is stopping. Saved pause intent covers the early
      // recovery pass, which runs before the runtime supplies its request.
      const matchingPause = owned => owned?.purpose === 'identification'
        && owned.identificationId === test.id && owned.identificationConnectedAt === test.connectedAt
        && owned.sessionId === test.sessionId && owned.startAt > clock();
      const identificationStopping = test.originalCurrentA > test.appliedCurrentA && !state.manual
        && (request?.id === test.id && request.connectedAt === test.connectedAt
          && request.phase === 'pausing' && request.pauseUntil > clock()
          || matchingPause(state.owned) || matchingPause(state.pending?.owned));
      const stopping = state.manual?.kind === 'stop' || permission?.value === false && fresh(permission);
      if (sameSession() && !stopped
        && (stopping || identificationStopping || !releaseProbe && (waiting || test.probeDeadlineAt !== undefined))) return;
      target = Math.min(test.originalCurrentA, adapter.config.maximumCurrentA);
      if (adapter.config.limiterEnabled) {
        const liveContext = context ?? (typeof getAllocation === 'function' ? await getAllocation(copy(snapshot)) : null);
        if (!liveContext) return;
        const ceiling = limitCurrent(liveContext).currentA;
        // A sub-minimum ceiling belongs to the start/stop safety path. Keep
        // restoration visible until a valid positive setting is permitted.
        if (ceiling < adapter.config.minimumCurrentA) return;
        target = Math.min(target, ceiling);
      }
      if (!adapter.config.limiterEnabled && target !== test.originalCurrentA) return;
      test.restoreCurrentA = target; test.phase = 'restoring';
    } else if (context && vehiclePilotLimit(context.vehicleCurrentA, adapter.config.minimumCurrentA) === 0) return;
    if (target === current.value) {
      test.phase = restoring ? 'restored' : 'active'; test.confirmedAt ??= clock();
      test.permissionAt = current.measuredAt; await persist(); return;
    }
    const expected = copy(current), permission = copy(snapshot.fields.start_charging);
    const generation = snapshot.generation, notificationRevision = snapshot.notificationRevision, nativeSchedule = scheduleToken(snapshot);
    const guard = () => {
      const live = adapter.snapshot();
      return !closed && intentRevision === revision && canControl()
        && live.association === state.association && live.generation === generation && live.notificationRevision === notificationRevision
        && live.reboot?.epoch === snapshot.reboot?.epoch
        && live.identificationCurrentReady === true && live.controlReady && live.online
        && sameSetting(live.fields.current_limit, expected) && sameSetting(live.fields.start_charging, permission)
        && scheduleToken(live) === nativeSchedule
        && (restoring || live.session?.sessionId === test.sessionId && clock() < test.expiresAt);
    };
    const attempt = adapter.controlAttempt?.() ?? createControlAttempt();
    try {
      test.phase = restoring ? 'restoring' : 'applying';
      test.pending = { value: target, dispatchedAt: clock(), acceptedAt: null,
        ...(snapshot.reboot?.incident ? { bootEpoch: snapshot.reboot.epoch } : {}) };
      captureCommandClock(test.pending);
      await persist();
      const receipt = await adapter.rpc('Number.Set', { owner: `service:${adapter.config.serviceId}`, role: 'current_limit', value: target },
        { mutation: true, captureReceipt: true, identificationCurrent: copy(test), guard, attempt });
      Object.assign(test.pending, commandReceiptTimes(test.pending, receipt)); await persist();
      const command = copy(test.pending);
      await refreshCommandReadback('current_limit', snapshot);
      const confirmedSnapshot = adapter.snapshot(), actual = confirmedSnapshot.fields.current_limit;
      if (!fresh(actual) || !shellyCurrentCommandReadback(actual, test.pending, adapter.commandClock?.()?.epoch)) throw fail('evse-command-unconfirmed');
      failedCommands = 0;
      test.pending = null; test.phase = restoring ? 'restored' : 'active';
      test.confirmedAt ??= clock(); test.permissionAt = actual.measuredAt; rememberCurrent(actual);
      await persist();
      return { before: snapshot, command };
    } catch (cause) {
      attempt.fail(cause);
      if (cause.code === 'evse-rpc-rejected') refusedCommandAt = test.pending?.dispatchedAt ?? null;
      if (['evse-control-unavailable', 'evse-command-revoked', 'invalid-evse-command',
        'unsupported-evse-method', 'evse-request-limit'].includes(cause.code)) {
        test.pending = null; test.phase = restoring ? 'restoring' : 'proposed';
      } else test.phase = 'uncertain';
      await persist();
    } finally { attempt.finish(); }
  }
  const stopObserving = adapter.observeStatus?.(() => { if (!closed) notifyStatus(); });
  return { status, supportsIdentification: true, invalidate() { revision++; cancelPlanning(); },
    interruptPlanning() {
      if (!planningWait) return false;
      revision++; cancelPlanning(); return true;
    },
    interruptOwnedStop() {
      if (!planningWait?.ownedStopDue()) return false;
      revision++; cancelPlanning(); return true;
    },
    // Proposal immunity belongs only to the permission Stop. A fallback
    // current write retains ordinary publication invalidation.
    ownsDueStop: () => Boolean(ownsDueStop() && !dueStopPass.stopped && (!state.pending
      || state.pending === dueStopPass.pending && state.pending.role === 'start_charging' && state.pending.value === false)),
    close() { closed = true; stopObserving?.(); revision++; cancelPlanning(); return queue.catch(() => {}); },
    update(input = {}) {
      if (Object.hasOwn(input, 'resume')) throw fail('unsupported-shelly-control-input');
      if (input.sessionPause != null && (typeof input.sessionPause !== 'object' || Array.isArray(input.sessionPause)
        || Object.keys(input.sessionPause).sort().join(',') !== 'connectedAt,requestedAt'
        || !time(input.sessionPause.connectedAt) || !time(input.sessionPause.requestedAt)
        || input.sessionPause.requestedAt < input.sessionPause.connectedAt || input.sessionPause.requestedAt > clock()))
        throw fail('invalid-session-pause');
      requestedSessionPause = input.sessionPause ? copy(input.sessionPause) : null;
      const requestedSnapshot = adapter.snapshot();
      adapter.observeRebootIntent?.({ automatic: input.enabled === true,
        chargeNow: time(input.chargeNow?.connectedAt) && input.chargeNow.connectedAt === requestedSnapshot.session?.connectedAt,
        pause: time(input.sessionPause?.connectedAt) && input.sessionPause.connectedAt === requestedSnapshot.session?.connectedAt });
      const intentRevision = ++revision;
      cancelPlanning();
      let takeoverRequested = typeof input.takeover === 'string';
      let stopPass = null;
      let remainingAdmissionMs = RPC_TIMEOUT_MS;
      const settleTakeoverAdmission = async () => {
        // Join received input, not a new query or mutation. All takeover joins
        // share one bounded allowance for actual admission waiting. Planning,
        // native reads and persistence do not consume that waiting allowance.
        // Every caller then checks the original scope and command permission.
        if (takeoverRequested && adapter.waitForInputAdmission
          && ['evse-input-persistence-pending', 'evse-source-time-pending'].includes(adapter.snapshot().commandBlockReason)) {
          const startedAt = clock(), started = performance.now();
          const admitted = await adapter.waitForInputAdmission({ deadlineAt: startedAt + Math.max(0, Math.floor(remainingAdmissionMs)) });
          remainingAdmissionMs -= Math.max(performance.now() - started, clock() - startedAt);
          if (!admitted) throw fail('evse-control-unavailable');
        }
      };
      const takeoverCurrent = takeoverRequested && (input.enabled === true
        || input.chargeNow?.connectedAt === requestedSnapshot.session?.connectedAt && time(input.chargeNow?.connectedAt))
        && hasAuthority() && input.takeover === takeoverToken(requestedSnapshot);
      if (takeoverRequested) {
        takeoverAttemptToken = input.takeover; takeoverAttemptRevision = intentRevision;
        takeoverResult = { state: 'pending', reason: null };
      }
      queue = queue.catch(() => {}).then(async () => {
        if (closed || intentRevision !== revision) return;
        if (!takeoverRequested && takeoverResult?.state !== 'pending') takeoverResult = null;
        enabled = input.enabled === true;
        if (input.replan === true) { await persist(); planningRevision = input.controlsRevision ?? null; }
        const sameSession = (state.sessionId ?? null) === (requestedSnapshot.session?.sessionId ?? null);
        const reuseRead = sameSession && !takeoverRequested && !state.automaticTakeover
          && !state.scheduleTakeoverPending && takeoverResult?.state !== 'pending';
        await adapter.refresh({ completedRead: reuseRead ? input.completedRead : undefined });
        let snapshot = adapter.snapshot();
        if (snapshot.reboot?.incident?.phase === 'ready' && state.bootEpoch !== snapshot.reboot.epoch) {
          // Desired/manual instructions and duties survive. Confirmations from
          // the previous boot do not. New writes still use the ordinary queue.
          state.bootEpoch = snapshot.reboot.epoch;
          state.ownedPause = false; state.automaticPermission = null;
          if (state.owned) {
            state.owned.permissionAt = null; state.owned.confirmedAt = null; state.owned.witnessedCharging = false;
          }
          delete state.executionStage; delete state.currentExecutionStage;
          await persist();
        }
        await manageCurrentTest({ snapshot, intentRevision, early: true, economicWait: sessionPaused(snapshot) });
        if (takeoverRequested) await settleTakeoverAdmission();
        snapshot = adapter.snapshot();
        const controlScope = snapshot;
        let acceptedTakeoverToken = null, takeoverPlan = null;
        if (takeoverRequested && (!takeoverCurrent || !canControl() || !takeoverStatus(snapshot).available || input.takeover !== takeoverToken(snapshot))) {
          takeoverResult = { state: 'blocked', reason: takeoverStatus(snapshot).available ? 'evse-takeover-changed'
            : takeoverStatus(snapshot).reason ?? 'evse-control-unavailable' };
          return;
        }
        const sessionId = snapshot.session?.sessionId;
        const chargeNow = Number.isSafeInteger(input.chargeNow?.connectedAt)
          && input.chargeNow.connectedAt === snapshot.session?.connectedAt && !sessionPaused(snapshot);
        const immediatePermission = () => ({ periods: [{ startAt: clock(), endAt: null }] });
        const changedSession = snapshot.session?.connected === true && sessionId && state.sessionId !== sessionId
          || snapshot.session?.connected === false && state.sessionId != null;
        if (changedSession) {
          failedCommands = 0;
          state.deviceHold = null;
          state.manual = null; state.manualCurrentA = null; state.ownedPause = false; state.sessionId = sessionId;
          state.execution = null; state.provisional = false;
          state.automaticTakeover = enabled && snapshot.session?.connected === true
            ? { sessionId, fingerprint: snapshot.controlReady ? automaticFingerprint(snapshot) : null } : null;
          // An old connection's stop remains visible as a restoration obligation,
          // but never grants permission to start a newly connected vehicle.
          if (state.pending?.owned) state.owned ??= copy(state.pending.owned);
          state.pending = null;
          delete state.lastStart; delete state.lastStartAt; delete state.lastCurrent; delete state.lastCurrentAtSource; delete state.permissionCommand;
          delete state.lastCurrentInstructionAt; delete state.currentExecutionStage; delete state.currentCommandAt; delete state.executionStage;
        }
        state.compatibility = compatibilityScope(state.compatibility, snapshot.session);
        if (sessionPaused(snapshot)) state.automaticTakeover = null;
        if (snapshot.session?.connected === false && snapshot.pluggedIn === false) {
          // Available capacity is an observation even without a vehicle. Do not
          // carry a departed vehicle's restrictions into this calculation or
          // dispatch any instruction to the unplugged charger.
          identification = null;
          if (adapter.config.limiterEnabled) {
            const context = typeof getAllocation === 'function' ? await getAllocation(copy(snapshot)) : input.allocation ?? {};
            const limitation = shellyCurrentLimit({ config: adapter.config, ...context,
              nativeCurrentA: null, vehicleCurrentA: null, shelly: adapter.liveCurrents(), now: clock() });
            rememberLimiter(limitation, context, snapshot);
          } else state.limiter = null;
          state.phase = 'off'; state.reason = 'disconnected';
          // Permission changes without a vehicle carry no instruction for the
          // next one. Consume them so that weeks unplugged cannot fill the record.
          const consumed = snapshot.permissionEvents?.length || snapshot.permissionOverflow;
          if (consumed) state.permissionEventCursor = snapshot.permissionSequence;
          await persist();
          if (consumed) await adapter.acknowledgePermissionEvents?.(state.permissionEventCursor);
          return;
        }
        let start = snapshot.fields.start_charging;
        let current = snapshot.fields.current_limit;
        const workState = snapshot.fields.work_state;
        const permittedState = [...adapter.config.connectedStates, ...adapter.config.chargingStates].includes(workState?.value);
        const unavailable = !snapshot.online || !snapshot.controlReady || !fresh(start) || !fresh(current)
          || !fresh(workState) || !permittedState || !sessionId;
        const currentUnavailable = adapter.config.limiterEnabled && snapshot.currentControlReady === false;
        // Capacity is an observation, not command permission. Refresh it before
        // readiness/recovery returns early, including an unresolved write lasting
        // hours. The normal path publishes its full limiter decision below.
        if (adapter.config.limiterEnabled && snapshot.session?.connected === true
          && (state.pending || unavailable || currentUnavailable)) {
          const context = typeof getAllocation === 'function' ? await getAllocation(copy(snapshot)) : input.allocation ?? {};
          const previous = state.limiter, currentSnapshot = adapter.snapshot();
          rememberLimiter(limitCurrent(context), context, snapshot);
          // Fresh capacity is independent of the idle setting already selected
          // for this connection. Re-evaluate that setting through a processing
          // hold so tighter ceilings or lost stopped evidence cannot be hidden.
          if (snapshot.observationReady && ['evse-input-persistence-pending', 'evse-source-time-pending'].includes(snapshot.commandBlockReason)
            && currentSnapshot.observationReady && (currentSnapshot.controlReady
              || ['evse-input-persistence-pending', 'evse-source-time-pending'].includes(currentSnapshot.commandBlockReason))
            && currentSnapshot.session?.connected === true
            && currentSnapshot.generation === snapshot.generation
            && currentSnapshot.session?.sessionId === snapshot.session.sessionId
            && currentSnapshot.session?.connectedAt === snapshot.session.connectedAt
            && previous?.settingMode === 'idle-fallback'
            && previous.scope?.generation === snapshot.generation
            && previous.scope?.sessionId === snapshot.session.sessionId
            && previous.scope?.connectedAt === snapshot.session.connectedAt) {
            const setting = idleCurrentSetting(currentSnapshot, context);
            if (setting !== null) Object.assign(state.limiter, { settingMode: 'idle-fallback', settingCurrentA: setting });
          }
        }
        if (unavailable) {
          // Fresh committed observations preserve the existing instruction and
          // attempt while command admission is blocked. The snapshot exposes
          // the read/admission failure; recovery still needs a full native read.
          if (instructionObservationReady(snapshot)) {
            await persist(); return;
          }
          identification = null;
          state.phase = 'unavailable'; state.reason = snapshot.commandBlockReason ?? snapshot.error
            ?? (!snapshot.online ? 'provider-offline' : !fresh(workState) || !permittedState || !sessionId
              ? 'evse-work-state-unavailable' : 'evse-read-unavailable'); await persist(); return;
        }
        if (currentUnavailable) {
          identification = null;
          state.phase = 'unavailable'; state.reason = snapshot.currentControlError ?? 'evse-current-control-unavailable'; await persist(); return;
        }
        await reconcilePermissionEvents(snapshot);
        if (!enabled && state.automaticTakeover) { state.automaticTakeover = null; await persist(); }
        if (!takeoverRequested && state.automaticTakeover) {
          const claim = state.automaticTakeover, fingerprint = automaticFingerprint(snapshot);
          if (claim.sessionId !== sessionId || claim.fingerprint !== null && claim.fingerprint !== fingerprint) {
            state.automaticTakeover = null;
            await persist();
          } else if (start.value === true && !snapshot.nativeScheduleActive && !state.manual) {
            state.automaticTakeover = null; await persist();
          } else if (!takeoverStatus(snapshot).available || !canControl()) {
            state.phase = 'unavailable'; state.reason = takeoverStatus(snapshot).reason ?? 'evse-control-unavailable';
            await persist(); return;
          } else {
            if (claim.fingerprint === null) { state.automaticTakeover = { ...claim, fingerprint }; await persist(); }
            takeoverPlan = chargeNow ? immediatePermission() : typeof getPlan === 'function'
              ? await readPlan(snapshot, { takeover: true, refresh: input.refreshPlan !== false }, intentRevision, input) : input.plan;
            if (!takeoverPlan?.periods?.length) {
              state.phase = 'unavailable'; state.reason = 'charging-plan-unavailable'; await persist(); return;
            }
            if (automaticFingerprint(adapter.snapshot()) !== fingerprint) {
              state.automaticTakeover = null; await persist();
              state.phase = 'uncertain'; state.reason = 'evse-takeover-changed'; return;
            }
            takeoverRequested = true;
            takeoverAttemptToken = takeoverToken(snapshot); takeoverAttemptRevision = intentRevision;
            takeoverResult = { state: 'pending', reason: null };
          }
        }
        if (takeoverRequested) {
          let expectedStart = copy(start);
          const expectedCurrent = copy(current), epoch = snapshot.generation;
          const takeoverContextCurrent = () => !closed && intentRevision === revision && canControl()
            && adapter.snapshot().generation === epoch && adapter.snapshot().association === state.association
            && adapter.snapshot().session?.sessionId === sessionId
            && sameSetting(adapter.snapshot().fields.current_limit, expectedCurrent)
            && currentInstructionAt(adapter.snapshot().fields.current_limit) === currentInstructionAt(expectedCurrent);
          const takeoverGuard = () => takeoverContextCurrent()
            && sameSetting(adapter.snapshot().fields.start_charging, expectedStart);
          try {
            await settleTakeoverAdmission();
            if (!takeoverGuard()) throw fail('evse-takeover-changed');
            // Consume this connection's automatic claim before any mutation.
            // A lost reply must be reconciled, never repeated as a new takeover.
            state.automaticTakeover = null;
            await persist();
            await settleTakeoverAdmission();
            if (snapshot.nativeScheduleActive) {
              if (typeof adapter.disableNativeSchedules !== 'function') throw fail('evse-native-schedule-unsupported');
              takeoverPlan ??= chargeNow ? immediatePermission() : typeof getPlan === 'function'
                ? await readPlan(snapshot, { takeover: true, refresh: input.refreshPlan !== false }, intentRevision, input) : input.plan;
              await settleTakeoverAdmission();
              if (!takeoverGuard()) throw fail('evse-takeover-changed');
              const openPeriod = takeoverPlan?.periods?.some(period => period.startAt <= clock()
                && (period.endAt === null || period.endAt > clock()));
              if (start.value === true && !openPeriod) {
                // Removing a native schedule must never briefly release the car
                // before the economic wait is installed. Confirm the native
                // start permission first, using the same durable command journal.
                const expectedSchedule = scheduleToken(snapshot), expectedScheduleRevision = snapshot.nativeScheduleRevision;
                const expiresAt = clock() + 10000;
                const pauseGuard = () => takeoverGuard() && clock() < expiresAt
                  && scheduleToken(adapter.snapshot()) === expectedSchedule
                  && adapter.snapshot().nativeScheduleRevision === expectedScheduleRevision;
                state.pending = { association: state.association, sessionId, revision: intentRevision, expiresAt,
                  ...(snapshot.reboot?.incident ? { bootEpoch: snapshot.reboot.epoch } : {}),
                  role: 'start_charging', value: false, reason: 'automatic-takeover-wait', stage: 'proposed' };
                const attempt = adapter.controlAttempt?.() ?? createControlAttempt();
                try {
                await persist();
                const receipt = await adapter.rpc('Boolean.Set', { owner: `service:${adapter.config.serviceId}`, role: 'start_charging', value: false },
                  { mutation: true, captureReceipt: true, attempt, guard: pauseGuard, beforePublish: async () => {
                    if (!pauseGuard()) throw fail('evse-takeover-changed');
                    const prior = copy(state.pending);
                    state.pending.stage = 'dispatched'; state.commandAt = state.pending.dispatchedAt = clock();
                    captureCommandClock(state.pending);
                    try { await persist(); } catch (cause) { state.pending = prior; throw cause; }
                  } });
                Object.assign(state.pending, { stage: 'accepted', ...commandReceiptTimes(state.pending, receipt) });
                state.commandAt = state.pending.dispatchedAt;
                } catch (cause) { attempt.fail(cause); throw cause; }
                finally { attempt.finish(); }
                await persist();
                await refreshCommandReadback('start_charging', snapshot);
                snapshot = adapter.snapshot();
                const externalPermission = await reconcilePermissionEvents(snapshot, state.pending);
                const readback = snapshot.fields.start_charging;
                if (externalPermission || !takeoverContextCurrent() || !snapshot.controlReady || !fresh(readback) || readback.value !== false
                  || !scopedCommandReadback(readback, state.pending)
                  || laterPermissionInstruction(readback, state.pending) && !systemEcho(readback, false)
                  || scheduleToken(snapshot) !== expectedSchedule || snapshot.nativeScheduleRevision !== expectedScheduleRevision)
                  throw fail('evse-command-unconfirmed');
                start = copy(readback); expectedStart = copy(readback);
                rememberPermissionCommand(state.pending);
                state.lastStart = false; state.lastStartAt = readback.measuredAt; state.ownedPause = true;
                state.automaticPermission = { value: false, measuredAt: readback.measuredAt };
                state.pending = null; state.executionStage = 'read-back'; await persist();
              }
              // Remember a possible native schedule effect across lost replies
              // and restart. It grants no retry or charging permission.
              state.scheduleTakeoverPending = true; state.nativeSchedule = scheduleToken(snapshot);
              await persist();
              await adapter.disableNativeSchedules({ guard: takeoverGuard, beforePublish: persist });
              await adapter.refresh({ force: true });
              snapshot = adapter.snapshot();
            }
            await settleTakeoverAdmission();
            if (!takeoverGuard() || !snapshot.controlReady || snapshot.nativeScheduleActive) throw fail('evse-takeover-changed');
            // The explicit instruction adopts this exact native permission, even
            // when the economic plan will leave an existing Stop in place. Its
            // source clock prevents that old stop reappearing after unplug/restart.
            if (devicePermission(snapshot).held && !physicalZero(snapshot)) throw fail('evse-command-unconfirmed');
            state.manual = null; state.pending = null; state.owned = null;
            // The reviewed token also supersedes this exact witnessed SYS
            // hold. Retaining it would block current preparation and a later
            // scheduled Start despite reporting a confirmed takeover. Native
            // permission stays unchanged; later edges retain their own fences.
            state.deviceHold = null;
            if (typeof input.takeover === 'string' && input.takeoverMode !== 'charge-now' && !chargeNow && adapter.config.limiterEnabled) {
              state.manualCurrentA = null;
              rememberCurrent(current);
            }
            state.automaticTakeover = null;
            state.ownedPause = start.value === false;
            state.automaticPermission = { value: start.value, measuredAt: start.measuredAt };
            state.lastStart = start.value; state.lastStartAt = start.measuredAt;
            state.nativeSchedule = scheduleToken(snapshot);
            delete state.scheduleTakeoverPending;
            await persist();
            await settleTakeoverAdmission();
            if (!takeoverGuard()) throw fail('evse-takeover-changed');
            acceptedTakeoverToken = takeoverToken(snapshot);
          } catch (cause) {
            if (cause.code === 'evse-planning-revoked') throw cause;
            takeoverResult = { state: 'blocked', reason: cause.code ?? 'evse-command-unconfirmed' };
            state.phase = 'uncertain'; state.reason = takeoverResult.reason;
            await persist(); return;
          }
        }
        // A publish timeout/restart is an uncertain physical outcome. Reconcile
        // its exact native setting before accepting another intent. The command
        // itself is never replayed: once a reading taken after the wait settles
        // its outcome, ordinary planning decides whether anything is sent.
        if (state.pending) {
          const pending = state.pending, readback = snapshot.fields[pending.role], checked = commandChecked(readback, pending);
          if (pending.stage === 'proposed') state.pending = null;
          else if (snapshot.reboot?.incident && pending.bootEpoch !== snapshot.reboot.epoch) {
            // A new boot cannot attribute its initialization to an uncertain
            // earlier command. Preserve that record and any physical duty
            // through the wait, then plan from the settings of the new boot.
            if (!checked) { state.phase = 'uncertain'; state.reason = 'evse-command-unconfirmed'; await persist(); return; }
            commandCheckResult(pending, 'restarted');
            if (pending.owned && readback.value === false) state.owned ??= copy(pending.owned);
            state.pending = null;
          }
          else if (pending.stage === 'dispatched' && unansweredEcho(readback, pending)
            && !(pending.role === 'start_charging' && pending.value === true && settingReadback(readback, pending))) {
            // The setting changed to our value while our command could have
            // been carried out, and nobody changed it since. Accept it as ours
            // after the wait, without inventing the missing acknowledgement.
            const instructed = pending.role === 'start_charging' && state.manual && !(state.manual.kind === 'stop' && state.manual.origin === 'unknown')
              && shellySettingSince({ measuredAt: state.manual.detectedAt }, pending);
            if (!checked || !commandClockVerified(pending)) {
              state.phase = 'uncertain'; state.reason = 'evse-command-unconfirmed'; await persist(); return;
            }
            commandCheckResult(pending, instructed ? 'superseded' : 'applied');
            if (pending.role === 'current_limit') {
              state.currentExecutionStage = 'read-back'; state.currentCommandAt = pending.dispatchedAt;
              rememberCurrent(readback);
            } else {
              state.lastStart = pending.value; state.lastStartAt = readback.measuredAt;
              state.permissionCommand = null; state.deviceHold = null;
              if (instructed) { state.manual = manualEvent(readback); state.ownedPause = false; state.automaticPermission = null; }
              else {
                if (state.manual?.kind === 'stop' && state.manual.origin === 'unknown') state.manual = null;
                state.executionStage = 'read-back'; state.ownedPause = pending.value === false;
                if (state.automaticPermission) state.automaticPermission = { value: pending.value, measuredAt: readback.measuredAt };
                if (pending.owned) state.owned = { ...pending.owned,
                  ...(readback.measuredAt >= pending.owned.requestedAt ? { confirmedAt: clock(), permissionAt: readback.measuredAt } : {}) };
                else if (pending.value === true) state.owned = null;
              }
            }
            state.pending = null;
          }
          else if (checked && (!shellySettingSince(readback, pending)
            || pending.role === 'start_charging' && pending.stage !== 'accepted' && readback.commandSource === 'sys')) {
            // Nothing changed the setting after the command, or the charger's
            // own system did. The latter keeps its hold and grants no pause.
            const unchanged = !shellySettingSince(readback, pending);
            commandCheckResult(pending, unchanged ? 'not-applied' : 'superseded');
            state.pending = null;
            if (!unchanged) {
              if (pending.owned && readback.value === false) state.owned ??= copy(pending.owned);
              state.ownedPause = false; state.lastStart = readback.value; state.lastStartAt = readback.measuredAt;
            }
          }
          else if (pending.role === 'start_charging' && pending.value === false && fresh(readback) && readback.value === false
            && (pending.stage !== 'accepted' || !time(pending.acceptedAt) || laterPermissionInstruction(readback, pending) && !systemEcho(readback, false))) {
            // A lost reply cannot attribute an arbitrary later false event to
            // this application: it could be an explicit native Stop instead.
            if (pending.owned) state.owned ??= copy(pending.owned);
            if (readback.commandSource !== 'sys') state.manual = manualEvent(readback, pending);
            state.execution = null; state.provisional = false;
            if (!checked || pending.owned) {
              state.phase = 'uncertain'; state.reason = pending.owned ? 'identification-resume-required' : 'evse-command-unconfirmed'; await persist(); return;
            }
            commandCheckResult(pending, 'superseded');
            state.pending = null; state.ownedPause = false;
            state.lastStart = false; state.lastStartAt = readback.measuredAt;
          }
          else if (pending.role === 'start_charging' && pending.value === false && pending.stage === 'accepted'
            && devicePermission(snapshot).held && fresh(readback) && readback.value === false && readback.commandSource === 'sys') {
            // A SYS release and subsequent Stop interrupted this write. Its
            // final false cannot become our causal pause or resume permission.
            rememberPermissionCommand(pending);
            state.pending = null; state.owned = null; state.ownedPause = false;
            state.lastStart = false; state.lastStartAt = readback.measuredAt;
          }
          else if (pending.role === 'start_charging' && pending.value === true && fresh(readback) && readback.commandSource === 'sys'
            && !compatibilityAcknowledgedStart({ pending, field: readback, held: devicePermission(snapshot).held,
              afterDispatch: afterPermissionDispatch(readback, pending),
              correlated: acceptedReadback(readback, pending) && (scopedCommandReadback(readback, pending)
                || pending.nativeClock && afterPermissionDispatch(readback, pending)) })) {
            // SYS alone cannot replace a missing ACK or command readback. An
            // acknowledged Start can, however, finish reconciliation through a
            // fresh correlated native query. A later SYS Stop supersedes it
            // while retaining the device hold; neither case replays Start.
            state.phase = 'uncertain'; state.reason = 'evse-command-unconfirmed'; await persist(); return;
          }
          else if (fresh(readback) && readback.value === pending.value && settingReadback(readback, pending)) {
            failedCommands = 0;
            if (pending.role === 'start_charging') {
              state.executionStage = 'read-back';
              rememberPermissionCommand(pending);
              state.deviceHold = null;
              state.lastStart = pending.value; state.lastStartAt = readback.measuredAt; state.ownedPause = pending.value === false;
              if (pending.owned) state.owned = { ...pending.owned, confirmedAt: clock(), permissionAt: readback.measuredAt };
              else if (pending.value === true) state.owned = null;
            } else {
              state.currentExecutionStage = 'read-back';
              state.currentCommandAt = pending.dispatchedAt;
              // A later same-value app selection is still a native ceiling.
              // Without an acknowledgement time, attribution is also unknown.
              if (pending.stage !== 'accepted' || !time(pending.acceptedAt)
                || laterCurrentInstruction(readback, pending))
                state.manualCurrentA = readback.value < adapter.config.maximumCurrentA ? readback.value : null;
              rememberCurrent(readback);
            }
            state.pending = null;
          } else if (pending.role === 'start_charging' && fresh(readback) && readback.commandSource === 'sys') {
            // A known later device transition may supersede an acknowledged
            // instruction. A missing ACK remains uncertain; SYS is never an
            // external actor or permission to retry the original write.
            if (pending.stage !== 'accepted' || !time(pending.acceptedAt) || !afterPermissionDispatch(readback, pending)) {
              state.phase = 'uncertain'; state.reason = 'evse-command-unconfirmed'; await persist(); return;
            }
            rememberPermissionCommand(pending);
            compatibilityEvent(state.compatibility, 'shelly-readback-reconciled', clock(), { policy: 'permission-transition' });
            state.pending = null; state.owned = null; state.ownedPause = false;
            state.lastStart = readback.value; state.lastStartAt = readback.measuredAt;
          } else if (pending.owned && fresh(readback) && readback.value === true && readback.measuredAt > pending.dispatchedAt) {
            // A newer explicit native start supersedes our uncertain stop.
            state.pending = null; state.owned = null; state.ownedPause = false;
            state.manual = manualEvent(readback);
            state.lastStart = true; state.lastStartAt = readback.measuredAt;
          } else if (pending.role === 'start_charging' && fresh(readback)
            && (checked && commandClockVerified(pending) || readback.measuredAt > pending.dispatchedAt)) {
            // A newer native instruction supersedes the uncertain command. A
            // automatic preference alone cannot establish its physical outcome.
            state.pending = null; state.ownedPause = false;
            state.manual = manualEvent(readback);
            state.lastStart = readback.value; state.lastStartAt = readback.measuredAt;
          } else if (pending.role === 'current_limit' && fresh(readback)
            && (checked && commandClockVerified(pending) || currentInstructionAt(readback) > pending.dispatchedAt)) {
            state.pending = null;
            state.manualCurrentA = readback.value < adapter.config.maximumCurrentA ? readback.value : null;
          }
          else { state.phase = 'uncertain'; state.reason = 'evse-command-unconfirmed'; await persist(); return; }
        }
        if (state.lastStart !== undefined && start.measuredAt > (state.lastStartAt ?? 0) && start.commandSource !== 'sys') {
          state.manual = manualEvent(start);
          state.ownedPause = false;
          state.automaticPermission = null;
        }
        if (state.lastStart === undefined && start.value === false) {
          if (sameSetting(state.automaticPermission, start)) state.ownedPause = true;
          else if (start.commandSource !== 'sys' && !isShellyRebootBaseline(start, snapshot)) state.manual ??= { kind: 'stop', detectedAt: start.measuredAt };
        }
        // A system refresh of the same permission is not an external command.
        // Unknown provenance remains conservative; it never identifies an actor.
        if (systemEcho(start, state.lastStart) && start.measuredAt > (state.lastStartAt ?? 0)) {
          if (state.automaticPermission?.value === start.value) state.automaticPermission.measuredAt = start.measuredAt;
          if (state.owned?.permissionAt === state.lastStartAt) {
            state.owned.permissionAt = start.measuredAt; state.owned.confirmedAt = clock();
          }
        }
        if (state.owned?.sessionId === sessionId && time(state.owned.permissionAt) && start.value === false
          && start.measuredAt > state.owned.permissionAt && start.commandSource !== 'sys') state.manual = manualEvent(start);
        if (state.owned && start.value === true && start.measuredAt >= state.owned.requestedAt) {
          state.owned = null; state.ownedPause = false;
        }
        observeCurrentChoice(current, snapshot.session);
        const nativeSchedule = scheduleToken(snapshot);
        if (state.scheduleTakeoverPending && state.nativeSchedule !== undefined && nativeSchedule !== state.nativeSchedule) {
          // A lost reply to our own removal must never look like a new native
          // Charge now instruction and release an existing economic pause.
          if (!['stop', 'enable'].includes(state.manual?.kind))
            state.manual = { kind: 'takeover-unconfirmed', detectedAt: clock() };
          delete state.scheduleTakeoverPending;
        }
        else if (state.nativeSchedule !== undefined && nativeSchedule !== state.nativeSchedule && state.manual?.kind !== 'stop')
          state.manual = { kind: nativeSchedule ? 'schedule' : 'charge-now', detectedAt: clock(), fingerprint: nativeSchedule };
        else if (nativeSchedule && !state.manual)
          state.manual = { kind: 'schedule', detectedAt: clock(), fingerprint: nativeSchedule };
        state.nativeSchedule = nativeSchedule;
        if (state.manual || nativeSchedule || !input.enabled) { state.execution = null; state.provisional = false; }
        // Keep device choices independently of ordinary automation permission.
        // These source clocks also distinguish readback from a later app action.
        state.lastStart = start.value; state.lastStartAt = start.measuredAt;
        rememberCurrent(current);
        await refreshIdentification(snapshot);
        if (closed || intentRevision !== revision) return;
        const userPause = sessionPaused(snapshot);
        if (state.manual || snapshot.nativeScheduleActive || userPause) identification = null;
        const restoringUnscheduled = state.owned?.sessionId === sessionId && (!input.enabled || chargeNow);
        const independentPermission = userPause || identification || chargeNow || !input.enabled;
        // Physical no-draw can arrive after permission Stop confirmation. Its
        // exact saved command keeps only the existing idle fallback reachable;
        // an arbitrary false permission supplies no such owner.
        const stopped = confirmedOwnedStop(snapshot);
        const readContext = () => typeof getAllocation === 'function' ? getAllocation(copy(snapshot)) : input.allocation ?? {};
        let context;
        if (stopped && adapter.config.limiterEnabled) context = await readContext();
        const idleSetting = context === undefined ? null : idleCurrentSetting(snapshot, context);
        const returning = stopped && adapter.config.limiterEnabled && (idleSetting === null
          || idleSetting >= adapter.config.minimumCurrentA && snapshot.fields.current_limit.value !== idleSetting);
        const ownedStop = !independentPermission && !takeoverRequested && !state.pending && fresh(start) && (start.value === true || returning)
          ? acceptedGap(snapshot, input, intentRevision) : null;
        if (ownedStop) dueStopPass = stopPass = { execution: ownedStop, revision: intentRevision, input, pending: null, stopped };
        let plan = ownedStop ? { ...copy(ownedStop), startAt: ownedStop.periods[0].startAt }
          : !independentPermission && typeof getPlan === 'function'
            ? await readPlan(snapshot, { refresh: input.refreshPlan !== false }, intentRevision, input) : input.plan;
        if (!identification && (plan == null || chargingPlanInputsUnavailable(plan)) && state.execution && !state.provisional)
          plan = { ...copy(state.execution), startAt: state.execution.periods[0].startAt };
        // Ordinary planning retains its original fresh post-wait context read.
        // A completed return must permit normal replacement-plan adoption.
        if (!ownedStop || context === undefined) context = await readContext();
        const minimumRequest = identification?.minimumCurrent === true && identification.phase !== 'pausing'
          ? identification.id : null;
        let minimumBlocked = false;
        // The selected wait already requires Stop in this reconcile, even
        // before its execution is saved after native confirmation. Do not
        // raise the temporary pilot ahead of that Stop and physical zero.
        const economicWait = !userPause && !identification && input.enabled && !chargeNow && !state.manual && !snapshot.nativeScheduleActive
          && plan?.periods?.length > 0 && !plan.periods.some(period => period.startAt <= clock()
            && (period.endAt === null || period.endAt > clock()));
        const currentPreparation = await manageCurrentTest({ snapshot, intentRevision, request: identification, context,
          economicWait: userPause || economicWait,
          releaseProbe: !userPause && (!input.enabled || chargeNow || ['enable', 'charge-now'].includes(state.manual?.kind)) });
        if (takeoverRequested && currentPreparation) {
          const { before, command } = currentPreparation;
          // Ownership persistence can admit a delayed echo after the first
          // correlated read. Join that input and confirm its exact command;
          // neither a new current choice nor a permission edge is ours to adopt.
          await settleTakeoverAdmission();
          if (adapter.snapshot().notificationPending?.includes('current_limit')) {
            await refreshCommandReadback('current_limit', before);
            await settleTakeoverAdmission();
          }
          const after = adapter.snapshot();
          // Advance this exact takeover only over our confirmed current write.
          // Permission, session, transport and native schedule must still match;
          // a newer external change cannot be adopted from a live token.
          const withoutOwnCurrent = { ...after, notificationRevision: before.notificationRevision,
            fields: { ...after.fields, current_limit: before.fields.current_limit } };
          if (fresh(after.fields.current_limit)
            && shellyCurrentCommandReadback(after.fields.current_limit, command, adapter.commandClock?.()?.epoch)
            && takeoverToken(before) === acceptedTakeoverToken && takeoverToken(withoutOwnCurrent) === acceptedTakeoverToken
            && currentInstructionAt(adapter.snapshot().fields.current_limit) === currentInstructionAt(after.fields.current_limit))
            acceptedTakeoverToken = takeoverToken(after);
        }
        snapshot = adapter.snapshot(); start = snapshot.fields.start_charging; current = snapshot.fields.current_limit;
        if (minimumRequest) {
          // Confirm the reduced native pilot before the runtime creates the
          // original probe deadline or grants a cold start. A failed/uncertain
          // current write cannot fall through to the previous higher setting.
          await refreshIdentification(snapshot);
          if (closed || intentRevision !== revision) return;
          const test = state.currentTest;
          const prepared = test?.id === minimumRequest && test.phase === 'active'
            && fresh(current) && current.value === test.appliedCurrentA && current.measuredAt === test.permissionAt;
          if (!prepared || identification?.prepareOnly) {
            // Block a start, while still processing a native Stop or zero
            // electrical/vehicle ceiling below. Preparation cannot mask them.
            minimumBlocked = true;
          }
          if (!minimumBlocked && identification?.mode === 'probe') {
            if (test.probeDeadlineAt !== undefined && test.probeDeadlineAt !== identification.probeUntil)
              throw fail('invalid-identification-request');
            // This durable physical obligation outlives the runtime attempt,
            // including a native Stop that clears the economic execution.
            test.probeDeadlineAt = identification.probeUntil;
            await persist();
          }
          if (!identification && !chargeNow && input.enabled && typeof getPlan === 'function')
            plan = await readPlan(snapshot, { refresh: input.refreshPlan !== false }, intentRevision, input);
        }
        // A native instruction received while the current-test RPC was pending
        // must fence the remaining start/stop work in this same reconcile.
        if (start.measuredAt > (state.lastStartAt ?? 0) && start.commandSource !== 'sys') {
          state.manual = manualEvent(start); state.ownedPause = false; state.automaticPermission = null;
          identification = null; state.lastStart = start.value; state.lastStartAt = start.measuredAt;
        }
        observeCurrentChoice(current, snapshot.session);
        if (takeoverRequested) await settleTakeoverAdmission();
        if (takeoverRequested && (closed || intentRevision !== revision || !canControl() || !takeoverStatus(adapter.snapshot()).available
          || takeoverToken(adapter.snapshot()) !== acceptedTakeoverToken)) {
          takeoverResult = { state: 'blocked', reason: 'evse-takeover-changed' };
          state.phase = 'uncertain'; state.reason = takeoverResult.reason; await persist(); return;
        }
        // A scoped runtime callback includes the latest requested permission.
        // Its shared allocation still governs Charge now and restoration; an
        // old captured waiting allocation cannot prevent standalone recovery.
        const allocationA = identification || restoringUnscheduled && typeof getAllocation !== 'function' ? null : context.allocationA;
        // Basic scheduling owns only start permission. Positive current limits
        // remain native until the separate installation limiter is enabled.
        const nativeCap = Math.min(current.value, ...[vehiclePilotLimit(context.vehicleCurrentA, adapter.config.minimumCurrentA), allocationA]
          .filter(value => finite(value) && value >= 0));
        const limitation = adapter.config.limiterEnabled ? limitCurrent({ ...context, allocationA })
          : { currentA: nativeCap, pause: nativeCap < adapter.config.minimumCurrentA,
            reason: 'native-current-limit', fallback: false, modelAvailable: false, guaranteedProtection: false };
        rememberLimiter(limitation, context, snapshot);
        const windows = chargeNow ? [{ startAt: clock(), endAt: null }] : plan?.periods ?? [];
        const economic = !userPause && !identification && (input.enabled || chargeNow) && !state.manual && !snapshot.nativeScheduleActive && windows.length > 0;
        const inWindow = windows.some(period => period.startAt <= clock() && (period.endAt === null || period.endAt > clock()));
        const nativeBlocked = finite(context.notBefore) && context.notBefore > clock();
        const restrict = userPause || adapter.config.limiterEnabled || economic || identification !== null || state.owned?.sessionId === sessionId;
        const probing = identification?.mode === 'probe';
        const cap = restrict ? limitation.currentA : current.value;
        const identificationPause = identification?.phase === 'pausing';
        const probeExpired = () => probing && clock() >= identification.probeUntil;
        const pause = userPause || restrict && cap < adapter.config.minimumCurrentA || economic && !inWindow || identificationPause || probeExpired();
        if (pause && !state.pending && !state.manual && !state.owned && isShellyRebootBaseline(start, snapshot) && start.value === false) {
          // An already-off startup setting needs no fabricated Stop/ACK. Its
          // fresh native baseline can satisfy the retained hold; physical-zero
          // confirmation remains separate and command history stays untouched.
          state.ownedPause = true; state.automaticPermission = { value: false, measuredAt: start.measuredAt };
        }
        const recovery = state.owned?.sessionId === sessionId && !identificationPause;
        // A current comparison can observe independently requested Charge now
        // without owning its Start. Probe and owned-pause restoration remain
        // bounded identification work and cannot acquire startup retries.
        const ordinaryChargeNow = chargeNow && !probing && !identificationPause && !recovery;
        const nativeRelease = ['enable', 'charge-now'].includes(state.manual?.kind);
        const allowStart = (economic && inWindow || identification && !identificationPause
          || state.ownedPause && !pause && (!state.automaticPermission || !input.enabled || nativeRelease))
          && !nativeBlocked && state.manual?.kind !== 'stop';
        // An unknown current-command result remains a physical duty even when
        // the runtime's identification window ends. Charge now cannot turn an
        // unconfirmed restoration into permission to release the saved Stop.
        const currentUnconfirmed = state.currentTest?.phase === 'uncertain';
        // Compatibility owns policy only. Normal preparation and every native
        // dispatch guard below still apply to an explicit or retried Start.
        const origin = chargeNow ? 'charge-now' : 'scheduled';
        const requestAt = chargeNow ? input.chargeNow.requestedAt ?? null : null;
        const permissionBefore = devicePermission(snapshot);
        const recoveryEligible = Boolean((economic || ordinaryChargeNow) && inWindow && !nativeBlocked && !state.manual
          && !snapshot.nativeScheduleActive && (!identification || ordinaryChargeNow) && !minimumBlocked && !currentUnconfirmed);
        const explicitStart = Boolean(chargeNow && takeoverRequested && input.takeoverMode === 'charge-now');
        const retry = compatibilityRecovery(state.compatibility, { now: clock(), origin, requestAt,
          eligible: recoveryEligible, held: permissionBefore.held, hold: permissionBefore.hold,
          permitted: fresh(start) && start.value === true && !permissionBefore.held,
          physicalAt: physicalFresh(snapshot.fields.phase_info) && fresh(snapshot.fields.work_state) ? snapshot.powerAt : null,
          charging: snapshot.charging === true && snapshot.powerKw > .1,
          currentA: current.value, pending: state.pending, blocked: pause, newRequest: explicitStart });
        const zero = physicalZero(snapshot);
        const startOverride = (explicitStart || retry.retry) && permissionBefore.held && zero;
        const heldBaseline = permissionBefore.hold;
        const permissionAllowsStart = () => {
          const projected = devicePermission(adapter.snapshot());
          const current = adapter.snapshot(), physical = adapter.liveCurrents();
          return !projected.held || startOverride && projected.hold?.eventAt === heldBaseline?.eventAt
            && projected.hold?.receivedAt === heldBaseline?.receivedAt && fresh(current.fields.start_charging)
            && current.fields.start_charging.value === false && physicalFresh(current.fields.phase_info)
            && current.powerKw === 0 && physical.healthy && physical.currents.every(value => value < .5);
        };
        state.chargeNowFailure = retry.failed ? { requestedAt: requestAt, reason: 'startup-retries-exhausted' } : null;
        const shouldStart = permissionAllowsStart() && !pause && allowStart && !snapshot.nativeScheduleActive && !minimumBlocked && !currentUnconfirmed;
        const mayStartNow = () => shouldStart && (chargeNow || retry.retry || identification || recovery || clock() - (state.lastPauseAt ?? 0) >= adapter.config.dwellMs);
        const selectCurrentSetting = () => {
          const idleCap = mayStartNow() ? null : idleCurrentSetting(adapter.snapshot(), context);
          const idle = idleCap !== null, settingCap = idle ? idleCap : cap;
          state.limiter.settingMode = idle ? 'idle-fallback' : 'allocated';
          state.limiter.settingCurrentA = settingCap;
          return { idle, settingCap };
        };
        const publishLimiterStatus = () => {
          selectCurrentSetting();
          const permission = adapter.snapshot().fields.start_charging;
          state.limiter.pausedByLimiter = limitation.loadCurrentA === 0 && state.ownedPause && permission.value === false
            && state.manual?.kind !== 'stop' && !identificationPause && !(economic && !inWindow)
            && !userPause && !nativeBlocked && !snapshot.nativeScheduleActive;
          notifyStatus();
        };
        publishLimiterStatus();
        let expectedStart = copy(start), expectedCurrent = copy(current), expectedNotificationRevision = snapshot.notificationRevision;
        // Admission can close while another received input becomes durable.
        // Confirm an acknowledged command read-only while authority remains;
        // every further publication still requires current admission below.
        const liveIntent = () => !closed && intentRevision === revision && hasAuthority() && adapter.snapshot().session?.sessionId === sessionId
          && adapter.snapshot().association === state.association && adapter.snapshot().reboot?.epoch === controlScope.reboot?.epoch;
        const guard = () => liveIntent() && canControl() && adapter.snapshot().notificationRevision === expectedNotificationRevision
          && (!stopPass || ownsDueStop());
        const command = async (role, value, reason, owned = null) => {
          // The existing confirmed-idle rule owns any fallback setting. The
          // accepted program itself supplies no current-setting permission.
          const permittedOwnedStop = () => !stopPass || role === 'start_charging' && value === false && !stopPass.stopped
            || role === 'current_limit' && stopPass.stopped && value === idleCurrentSetting(adapter.snapshot(), context);
          if (!permittedOwnedStop()) return false;
          const commandSnapshot = adapter.snapshot();
          // A received, unchanged input may still be committing after our
          // Stop readback. Let rpc join that bounded admission before its full
          // native/scope checks instead of abandoning the idle return here.
          const inputPending = commandSnapshot.observationReady && adapter.waitForInputAdmission
            && ['evse-input-persistence-pending', 'evse-source-time-pending'].includes(commandSnapshot.commandBlockReason);
          if (!commandSnapshot.controlReady && !inputPending || role === 'start_charging' && value === true
            && !permissionAllowsStart()) return false;
          const attempt = adapter.controlAttempt?.() ?? createControlAttempt();
          try {
          const expiresAt = clock() + 10000;
          // Save the exact baseline guarded at publication, including after a
          // current test changed the setting earlier in this reconciliation.
          if (role === 'current_limit') rememberCurrent(expectedCurrent);
          state.pending = { association: state.association, sessionId, revision: intentRevision, expiresAt, role, value, reason,
            ...(commandSnapshot.reboot?.incident ? { bootEpoch: commandSnapshot.reboot.epoch } : {}),
            stage: 'proposed', ...(owned ? { owned: copy(owned) } : {}) };
          if (stopPass) stopPass.pending = state.pending;
          attempt.storageWaiting(true);
          await persist();
          if (guard() && clock() >= expiresAt) attempt.expire();
          attempt.storageWaiting(false);
          if (!guard() || clock() >= expiresAt || !sameSetting(adapter.snapshot().fields.start_charging, expectedStart)
            || !sameSetting(adapter.snapshot().fields.current_limit, expectedCurrent)
            || scheduleToken(adapter.snapshot()) !== nativeSchedule || !permittedOwnedStop()) { state.pending = null; await persist(); return false; }
          if (!owned) {
            const prior = copy(state.pending);
            state.pending.stage = 'dispatched'; state.pending.dispatchedAt = clock();
            captureCommandClock(state.pending);
            if (role === 'current_limit') state.currentCommandAt = clock();
            else state.commandAt = clock();
            try { await persist(); } catch (cause) { state.pending = prior; throw cause; }
          }
          const receipt = await adapter.rpc(role === 'current_limit' ? 'Number.Set' : 'Boolean.Set', { owner: `service:${adapter.config.serviceId}`, role, value },
            { mutation: true, captureReceipt: true, attempt, guard: () => guard() && clock() < expiresAt
              && sameSetting(adapter.snapshot().fields.start_charging, expectedStart)
              && sameSetting(adapter.snapshot().fields.current_limit, expectedCurrent)
              && scheduleToken(adapter.snapshot()) === nativeSchedule
              && (role !== 'start_charging' || value === false && (userPause || limitation.pause) || !adapter.snapshot().nativeScheduleActive)
              && (role !== 'start_charging' || value === false
                || !probeExpired() && permissionAllowsStart())
              && (!owned || clock() < owned.startAt) && permittedOwnedStop(),
              beforePublish: async () => {
                if (!owned) {
                  if (role === 'start_charging' && value === true && retry.retry && !explicitStart) {
                    const previous = copy(state.compatibility);
                    if (!compatibilityDebit(state.compatibility, clock(), adapter.snapshot().fields.current_limit.value))
                      throw fail('evse-command-revoked');
                    try { await persist(); } catch (cause) { state.compatibility = previous; throw cause; }
                  }
                  return;
                }
                const before = adapter.snapshot(), work = before.fields.work_state, physical = before.fields.phase_info;
                const witnessedCharging = fresh(work) && physicalFresh(physical)
                  && adapter.config.chargingStates.includes(work.value) && physical.value.total_power > 0;
                if (!guard() || clock() >= owned.startAt || before.fields.start_charging.value !== true
                  || before.nativeScheduleActive || !fresh(work) || !probing && !physicalFresh(physical)
                  || !witnessedCharging && !probing) {
                  state.pending.stage = 'proposed'; await persist(); throw fail('evse-command-revoked');
                }
                const witnessed = { ...owned, requestedAt: clock(), witnessedCharging };
                const prior = copy(state.pending), priorCommandAt = state.commandAt;
                state.pending.owned = witnessed; state.pending.stage = 'dispatched';
                state.pending.dispatchedAt = state.commandAt = clock();
                captureCommandClock(state.pending);
                try { await persist(); } catch (cause) {
                  state.pending = prior;
                  if (priorCommandAt === undefined) delete state.commandAt;
                  else state.commandAt = priorCommandAt;
                  throw cause;
                }
              } });
          // Revoking an intent cannot erase a reply to an already sent command.
          // Save its acknowledgement before stopping work; the next reconcile
          // still requires native readback and must not replay the command.
          Object.assign(state.pending, { stage: 'accepted', ...commandReceiptTimes(state.pending, receipt) });
          if (role === 'start_charging') state.commandAt = state.pending.dispatchedAt;
          else state.currentCommandAt = state.pending.dispatchedAt;
          if (role === 'start_charging' && value === true && reason === 'economic-window') {
            compatibilityStart(state.compatibility, { at: state.pending.dispatchedAt, acceptedAt: state.pending.acceptedAt,
              origin, requestAt, currentA: adapter.snapshot().fields.current_limit.value });
          }
          await persist();
          if (!liveIntent()) return false;
          await refreshCommandReadback(role, snapshot);
          const after = adapter.snapshot();
          if (await reconcilePermissionEvents(after, state.pending)) throw fail('evse-command-unconfirmed');
          const readback = after.fields[role];
          if (!fresh(readback) || readback.value !== value || !settingReadback(readback, state.pending)) throw fail('evse-command-unconfirmed');
          if (role === 'start_charging' && value === false && devicePermission(after).held) {
            rememberPermissionCommand(state.pending);
            state.pending = null; state.owned = null; state.ownedPause = false;
            state.lastStart = false; state.lastStartAt = readback.measuredAt;
            expectedStart = copy(readback); expectedNotificationRevision = after.notificationRevision;
            await persist(); return false;
          }
          if (role === 'start_charging' && value === false && laterPermissionInstruction(readback, state.pending) && !systemEcho(readback, value)) {
            if (state.pending.owned) state.owned ??= copy(state.pending.owned);
            state.manual = manualEvent(readback);
            throw fail(state.pending.owned ? 'identification-resume-required' : 'evse-command-unconfirmed');
          }
          if (role === 'start_charging') {
            state.executionStage = 'read-back';
            rememberPermissionCommand(state.pending);
            if (state.deviceHold) compatibilityEvent(state.compatibility, 'shelly-permission-restored', clock(), { policy: 'permission-transition' });
            state.deviceHold = null;
            state.lastStart = value; state.lastStartAt = readback.measuredAt; state.ownedPause = value === false;
            if (state.automaticPermission) state.automaticPermission = { value, measuredAt: readback.measuredAt };
            expectedStart = copy(readback);
            if (state.pending.owned) state.owned = { ...state.pending.owned, confirmedAt: clock(), permissionAt: readback.measuredAt };
            else if (value === true) state.owned = null;
          } else {
            state.currentExecutionStage = 'read-back';
            if (laterCurrentInstruction(readback, state.pending))
              state.manualCurrentA = readback.value < adapter.config.maximumCurrentA ? readback.value : null;
            rememberCurrent(readback); expectedCurrent = copy(readback);
          }
          expectedNotificationRevision = adapter.snapshot().notificationRevision;
          failedCommands = 0;
          state.pending = null;
          await persist();
          if (stopPass && role === 'start_charging' && value === false) stopPass.stopped = true;
          return true;
          } catch (cause) { attempt.fail(cause); throw cause; }
          finally { attempt.finish(); }
        };
        if (!guard()) return;
        try {
          // Adopting an already-paused test into a real economic/fuse pause keeps
          // the setting untouched and ends only its temporary restoration duty.
          if (state.owned && !identificationPause && (userPause || economic && !inWindow || restrict && limitation.pause)
            && state.owned.sessionId === sessionId && ownSetting(snapshot)) state.owned = null;
          if (pause && start.value && state.manual?.kind !== 'stop') {
            const owned = identificationPause ? { purpose: 'identification', identificationId: identification.id,
              identificationConnectedAt: identification.connectedAt, sessionId, requestedAt: clock(), confirmedAt: null,
              permissionAt: null, startAt: identification.pauseUntil, witnessedCharging: false } : null;
            if (await command('start_charging', false, userPause ? 'session-pause' : identificationPause ? 'identification-pause'
              : economic && !inWindow ? 'economic-wait' : limitation.reason, owned)) state.lastPauseAt = clock();
          }
          const { idle, settingCap } = selectCurrentSetting();
          if ((!stopPass || stopPass.stopped && idle) && adapter.config.limiterEnabled
            && !['proposed', 'applying', 'active', 'restoring', 'uncertain'].includes(state.currentTest?.phase)
            && settingCap >= adapter.config.minimumCurrentA && settingCap !== expectedCurrent.value) {
            const decreasing = settingCap < expectedCurrent.value;
            const increaseAllowed = idle || clock() - (state.lastCurrentAt ?? 0) >= adapter.config.dwellMs;
            if (decreasing || increaseAllowed) {
              const target = Math.floor((idle || decreasing ? settingCap : Math.min(settingCap, expectedCurrent.value + adapter.config.rampA)) / adapter.config.currentStepA) * adapter.config.currentStepA;
              if (await command('current_limit', target, idle ? 'idle-fallback' : limitation.reason)) state.lastCurrentAt = clock();
            }
          }
          // Shelly has no verified native timer. Stop on the next available
          // authorized reconcile, including when a setting RPC crossed the
          // fixed probe deadline; never send a late probe start.
          if (probeExpired() && adapter.snapshot().fields.start_charging.value && state.manual?.kind !== 'stop')
            if (await command('start_charging', false, 'identification-probe-expired')) state.lastPauseAt = clock();
          if (!stopPass && mayStartNow() && permissionAllowsStart() && !adapter.snapshot().fields.start_charging.value && (!state.manual || nativeRelease)
            && !probeExpired()
            && (!adapter.config.limiterEnabled || adapter.snapshot().fields.current_limit?.value <= cap)) {
            await command('start_charging', true, recovery ? 'identification-resume'
              : identification && !ordinaryChargeNow ? 'identification-charge' : 'economic-window');
          }
          const actual = adapter.liveCurrents();
          if (state.executionStage === 'read-back' && actual.healthy && actual.times.every(at => at >= (state.commandAt ?? Infinity))
            && (pause ? actual.currents.every(v => v < .5) : actual.currents.every(v => v <= cap + 1))) state.executionStage = 'physical-effect';
          if (state.currentExecutionStage === 'read-back' && actual.healthy
            && actual.times.every(at => at >= (state.currentCommandAt ?? Infinity))
            && actual.currents.every(value => value <= adapter.snapshot().fields.current_limit.value + 1))
            state.currentExecutionStage = 'physical-effect';
          if (!guard()) return;
          if (userPause || chargeNow || state.manual) { state.execution = null; state.provisional = false; }
          else if (economic && !nativeBlocked && !state.pending) {
            const readback = adapter.snapshot(), permission = readback.fields.start_charging, currentLimit = readback.fields.current_limit;
            const adopted = shellyExecution(plan);
            if (adopted && fresh(permission) && permission.value === !pause
              && (pause || !adapter.config.limiterEnabled || fresh(currentLimit) && currentLimit.value <= cap)) {
              // This is the program the application is executing, with the
              // current permission verified on the EVSE. Future transitions
              // still require this controller; no native timer is implied.
              state.execution = adopted; state.provisional = plan.provisional === true;
            }
          }
          const permission = adapter.snapshot().fields.start_charging;
          publishLimiterStatus();
          const open = !pause && !nativeBlocked && !state.pending && !currentUnconfirmed && fresh(permission) && permission.value === true;
          const intermediate = state.execution && clock() < state.execution.finalStartAt;
          state.released = open && !identification && !state.manual && !state.provisional && !intermediate && Boolean(input.enabled || chargeNow);
          const deviceHeld = devicePermission(adapter.snapshot()).held;
          state.phase = userPause ? 'waiting' : state.manual ? 'manual' : currentUnconfirmed ? 'uncertain' : deviceHeld ? 'waiting' : identification ? 'identifying' : pause ? 'waiting'
            : input.enabled || chargeNow ? !open ? 'waiting' : state.provisional ? 'provisional' : intermediate ? 'active' : 'released' : 'off';
          // Match the phase: unresolved current duties and a known device Stop
          // outrank planning restrictions. The limiter retains its own reason.
          state.reason = userPause ? 'session-pause' : state.manual?.kind === 'stop' ? 'manual-stop'
            : state.manual?.kind === 'takeover-unconfirmed' ? 'evse-native-schedule-unconfirmed'
            : state.manual?.kind === 'instruction-unconfirmed' ? 'evse-command-unconfirmed' : snapshot.nativeScheduleActive ? 'native-schedule'
            : state.manual ? `manual-${state.manual.kind}`
            : currentUnconfirmed ? 'evse-command-unconfirmed' : deviceHeld ? 'device-permission-held'
            : nativeBlocked ? 'vehicle-not-before' : limitation.pause ? limitation.reason : identificationPause ? 'identification-pause'
              : identification ? identification.phase === 'waiting' ? 'identification-waiting' : 'identification-charging'
                : pause && economic && !inWindow ? 'economic-wait' : chargeNow && !pause ? 'charge-now' : limitation.reason;
          if (takeoverRequested) {
            let after = adapter.snapshot();
            const confirmedSchedule = scheduleToken(after), confirmedScheduleRevision = after.nativeScheduleRevision;
            const confirmedInstructionRevision = after.notificationRevision;
            // A setting can be confirmed while an independent work-state delta
            // still needs native readback. Finish one bounded read-only refresh
            // before deciding the whole takeover; this grants no new command.
            if (!state.pending && after.notificationPending?.length) {
              await adapter.refresh({ force: true });
              after = adapter.snapshot();
            }
            if (await reconcilePermissionEvents(after)) {
              state.phase = 'manual'; state.reason = state.manual?.kind === 'instruction-unconfirmed'
                ? 'evse-command-unconfirmed' : `manual-${state.manual?.kind}`;
              state.released = false;
            }
            await settleTakeoverAdmission();
            after = adapter.snapshot();
            const confirmed = !closed && intentRevision === revision && canControl()
              && after.association === controlScope.association && after.generation === controlScope.generation
              && after.session?.sessionId === controlScope.session?.sessionId
              && after.session?.connectedAt === controlScope.session?.connectedAt
              && takeoverStatus(after).available && !state.pending && !state.manual && !after.nativeScheduleActive
              && !devicePermission(after).held
              && after.notificationRevision === confirmedInstructionRevision
              && scheduleToken(after) === confirmedSchedule && after.nativeScheduleRevision === confirmedScheduleRevision
              && !after.permissionEvents?.some(event => event.sequence > (state.permissionEventCursor ?? 0))
              && sameSetting(after.fields.start_charging, { value: state.lastStart, measuredAt: state.lastStartAt })
              && sameSetting(after.fields.current_limit, { value: state.lastCurrent, measuredAt: state.lastCurrentAtSource });
            takeoverResult = { state: confirmed ? 'confirmed' : 'blocked', reason: confirmed ? null : 'evse-takeover-changed' };
          }
        } catch (cause) {
          // These local adapter rejections occur strictly before publication.
          // Keep the durable proposal, but do not turn a revoked unsent command
          // into an ambiguous dispatch that can block the next fresh reconcile.
          if (state.pending?.stage === 'dispatched' && ['evse-control-unavailable', 'evse-command-revoked',
            'invalid-evse-command', 'unsupported-evse-method', 'evse-request-limit'].includes(cause.code))
            state.pending.stage = 'proposed';
          // A native negative reply is a confirmed refusal, unlike a lost ACK.
          // A rejected ordinary Start may end its immediate request. Stop,
          // current-setting and restoration evidence retain their existing duties.
          if (cause.code === 'evse-rpc-rejected') refusedCommandAt = state.pending?.dispatchedAt ?? null;
          if (cause.code === 'evse-rpc-rejected' && state.pending?.role === 'start_charging'
            && state.pending.value === true && !state.pending.owned) state.pending = null;
          state.phase = 'uncertain'; state.reason = cause.code ?? 'command-unconfirmed';
          if (takeoverRequested) takeoverResult = { state: 'blocked', reason: state.reason };
        }
        await persist();
      }).catch(cause => {
        if (cause.code !== 'evse-planning-revoked' || !closed && intentRevision === revision) throw cause;
      }).finally(() => {
        if (dueStopPass === stopPass) dueStopPass = null;
        if (takeoverRequested && takeoverAttemptRevision === intentRevision && takeoverResult?.state === 'pending')
          takeoverResult = { state: 'blocked', reason: 'evse-takeover-changed' };
      });
      if (requestedSnapshot.reboot?.incident?.controlRestoredAt === null) queue = queue.then(async () => {
        if (closed || intentRevision !== revision || state.pending || state.currentTest?.pending
          || state.currentTest?.phase === 'uncertain' || !adapter.recordRebootControl) return;
        const result = status();
        if (adapter.snapshot().controlReady && SHELLY_REBOOT_OUTCOMES.includes(result.phase)
          && (result.confirmed || ['off', 'manual'].includes(result.phase)))
          await adapter.recordRebootControl(result.phase, { guard: () => !closed && intentRevision === revision && canControl()
            && adapter.snapshot().reboot?.epoch === requestedSnapshot.reboot?.epoch });
      });
      return queue.then(() => status());
    },
  };
}
