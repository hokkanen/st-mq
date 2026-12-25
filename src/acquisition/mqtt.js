import { runtimeLog } from '../app/runtime-log.js';
import { createEquipmentCapture } from './equipment.js';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import mqtt from 'mqtt';
import { gateMqttPublications } from '../control/mqtt-publication-gate.js';
import { heatingErrorCode, heatingErrorMessage } from '../control/mqtt.js';
import { createH66Decoder, H66_REGISTERS } from '../domain/telemetry.js';
import { createH66Controller, H66_WRITABLE_REGISTERS } from '../control/h66.js';
import { DEFAULT_TEMPERATURE_REPORT_INTERVAL_MS, DEFAULT_TEMPERATURE_REPORT_GRACE_MS } from '../domain/temperature-reports.js';
import { createFloorOverride, floorOverrideConfiguration, FLOOR_MQTT_TOPICS } from '../control/floor-override.js';
import { createGarageAdapter } from '../garage/adapter.js';
import { createGarageSender, validateGarageSenderSnapshot } from '../garage/sender.js';
import { validateGarageAdapterSnapshot } from '../garage/contract.js';
import { createShellyCn105Transport } from '../garage/shelly-cn105.js';
import { teslamateConfiguration } from '../app/config.js';
import { createShellyEvseAdapter } from '../charging/shelly-evse.js';
import { createChargingTeslaCapture, decodeChargingTeslaField } from '../charging/teslamate.js';
import { mqttRouting } from './mqtt-routing.js';
import { storageFailureCode } from '../storage/write-health.js';
import { createControlAttempt } from '../storage/control-attempt.js';
import { attachMqttStartupDiagnostic } from './startup-diagnostic.js';
import { retainStorageWithdrawal } from './storage-withdrawal.js';

export { decodeMqttTemperature } from './mqtt-temperature.js';

const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
const observationErrorCodes = new Map([
  ['STORAGE_WRITE_CANCELLED', 'write_cancelled'], ['STORAGE_WRITE_STALE', 'write_stale'],
  ['STORAGE_QUEUE_FULL', 'write_queue_full'],
]);
function observationFailure(cause) {
  const sqliteCode = Number.isSafeInteger(cause?.errcode) ? cause.errcode : null;
  const errorCategory = observationErrorCodes.get(cause?.code)
    ?? (sqliteCode !== null ? [5, 6].includes(sqliteCode & 255) ? 'database_busy' : 'database_error'
      : cause instanceof TypeError ? 'type_error' : cause instanceof RangeError ? 'range_error'
        : cause instanceof ReferenceError ? 'reference_error' : cause instanceof SyntaxError ? 'syntax_error'
          : cause === undefined ? 'observation_rejected' : 'observation_error');
  // Only a current repository source file and numeric line/column survive.
  // Error messages, function names, external paths and arbitrary error codes
  // may contain installation data and must never enter the recorded event.
  const location = typeof cause?.stack === 'string' ? cause.stack.split('\n').slice(1).flatMap(line => {
    if (!/^\s+at /.test(line)) return [];
    const path = line.match(/(?:\(|\s)(?:file:\/\/)?(\/[^()\n]+\.js:\d+:\d+)\)?$/)?.[1];
    const relative = path?.startsWith(sourceRoot) ? path.slice(sourceRoot.length) : null;
    return relative && /^[a-zA-Z0-9_/-]+\.js:\d+:\d+$/.test(relative)
      && existsSync(path.replace(/:\d+:\d+$/, '')) ? [`src/${relative}`] : [];
  })[0] : null;
  return { errorCategory, ...(location ? { location } : {}) };
}

// A failed save refuses device commands until the same reading is saved again.
// Periodic readings do that by themselves. Change-only ones might take days.
const ADMISSION_RECOVERY_MS = 5 * 60_000, ADMISSION_RECOVERY_INTERVAL_MS = 30 * 60_000;

// Each integration owns one explicit MQTT route for observations and commands.
// Credentials and raw broker errors never enter event logs.
export async function startMqtt({ engine, store, config, connect = mqtt.connect, canControl = () => true,
  reportStorageFailure = diagnostic => runtimeLog.error(diagnostic), monotonicClock = () => performance.now() }) {
  validateGarageAdapterSnapshot(store.getState?.(`garage:adapter:${config.input}`));
  validateGarageSenderSnapshot(store.getState?.(`garage:sender:${config.input}`));
  const settings = { ...(config.h66 ?? {}) };
  const intervalMs = settings.snapshotIntervalMs ?? 60_000;
  const deviceId = settings.deviceId ?? config.deviceId;
  let decoder = null;
  if (deviceId) {
    if (!Number.isFinite(intervalMs) || intervalMs < 1000) throw new RangeError('H66 snapshot interval must be at least one second');
    const verifiedRegisters = { ...(config.h66Verification ? JSON.parse(readFileSync(config.h66Verification, 'utf8')) : {}),
      ...(settings.verification ?? {}) };
    settings.verification = verifiedRegisters;
    decoder = createH66Decoder({ deviceId, verifiedRegisters, maxAgeMs: settings.maxAgeMs,
      mqttScaleByRegister: settings.mqttScaleByRegister });
  }
  const routing = mqttRouting(config);
  const equipmentSettings = config.connections.equipment;
  const equipmentOwnedSignals = equipmentSettings?.ownedSignals ?? [];
  const teslaSettings = teslamateConfiguration(config.connections.teslamate);
  const vehicleAdmissions = new Map();
  const vehicleAdmission = id => vehicleAdmissions.get(id)?.() ?? { pending: false, failed: false, reason: null };
  const teslamate = teslaSettings.enabled ? createChargingTeslaCapture({ settings: teslaSettings,
    clock: () => engine.clock(), initialState: store.getState('charging:teslamate'),
    brokerIdentity: routing.identity('ha'), saveState: state => store.setState('charging:teslamate', state),
    afterRollback: effect => store.afterRollback?.(effect),
    admissionStatus: () => vehicleAdmission('tesla'),
    onObservation: ({ boundary }) => boundary ? engine.charging?.receiveVehicleBoundary?.('tesla', boundary)
      : engine.charging?.receiveVehicleObservation?.('tesla') }) : null;
  const chargingTesla = teslamate;
  if (chargingTesla && engine.charging) engine.charging.teslaCapture = chargingTesla;
  const topicGroups = [
    ...(engine.charging?.mqttRoutes() ?? []).map(route => ({ id: `vehicle:${route.id}`, vehicleFeedId: route.id, label: route.label, broker: routing.vehicleBroker(route),
      source: route.provider === 'bmw-cardata' ? 'BMW CarData' : 'MQTT', topics: [
      { role: 'Timestamped vehicle readings', topic: route.topic, direction: 'subscribe' },
    ] })),
    ...(decoder ? [{ id: 'h66', label: 'Heat pump · H66', source: 'MQTT', topics: [
      { role: 'Telemetry subscription', topic: `${deviceId}/HP/#`, direction: 'subscribe' },
      { role: 'Status request', topic: `${deviceId}/HP/CMD`, direction: 'publish' },
      ...(settings.writeEnabled === true ? H66_WRITABLE_REGISTERS.map(index => ({ role: `Setting ${index}`, topic: `${deviceId}/HP/SET/${index}`, direction: 'publish' })) : []),
    ] }] : []),
    ...(teslamate ? [{ id: 'vehicle:tesla', vehicleFeedId: 'tesla', label: 'Tesla', source: 'TeslaMate', broker: routing.teslaBroker, topics: [
      { role: 'Vehicle subscription', topic: teslamate.topic, direction: 'subscribe' },
    ] }] : []),
  ];
  if (teslamate) engine.teslamate = teslamate;
  // Every connect explicitly subscribes below. MQTT.js automatic resubscription
  // can otherwise report cached success before the broker acknowledges a route.
  const channels = new Map();
  let equipment = null;
  const cancellation = new AbortController();
  const controlAllowed = () => canControl() && (store.canDispatch?.() ?? true)
    && [...channels.values()].every(channel => !channel.pendingReceipts && !channel.receptionFailed);
  const waitingPublications = new Set();
  const resumePublications = () => { for (const resume of [...waitingPublications]) resume(); };
  const unsubscribeStorage = store.onWriteSettled?.(resumePublications);
  const publicationFailure = (code, message) => Object.assign(new Error(message), { code });
  let stopping = false, stopped = false, disconnectedRecorded = false, lastSnapshotRequestedAt = null, lastGatewayStatusAt = null;
  let commandEvidenceRevoked = false;
  for (const [id, connection] of [['primary', config.connections.mqtt], ...(routing.ha ? [['ha', routing.ha]] : [])]) {
    const client = connect(connection.address, { username: connection.user, password: connection.pw,
      reconnectPeriod: 5000, clean: true, connectTimeout: 10_000, queueQoSZero: false, resubscribe: false });
    channels.set(id, { id, client, gate: gateMqttPublications(client, { canControl, timeoutMs: settings.readbackTimeoutMs ?? 10_000 }),
      connected: false, generation: 0, ready: false, subscriptionsReady: false, readinessFailed: false, readinessWaiters: new Set(),
      vehicleSubscriptions: new Map(), equipmentSubscriptionBuffer: null, teslaSubscriptionBuffer: null, teslaSubscriptionOverflow: false,
      pendingPublications: new Set(), pendingSubscriptions: new Set(), pendingReceipts: 0, receptionFailed: false,
      admissionFailed: false, admissionFailedSince: null, admissionRecoveredAt: null,
      recordingPending: 0,
      receiptSequence: 0, receptionOutcomes: new Map(), pendingVehicleReceipts: new Map(), admittingVehicleReceipt: null,
      admittingVehicleReplay: null });
  }
  const primary = channels.get('primary'), client = primary.client;
  const startupConnections = { observedConnections: 0, countsClipped: false };
  const startupCounts = () => ({ subscriptionRequests: 0, subscriptionCallbacks: 0,
    acceptedCallbacks: 0, rejectedCallbacks: 0, committedCallbacks: 0,
    admissionFailures: 0, countsClipped: false });
  primary.startupCounts = startupCounts();
  const countStartup = (counts, key) => {
    if (!counts) return;
    if (counts[key] < 65535) counts[key]++;
    else counts.countsClipped = true;
  };
  const readinessFailure = (error, stage, cause) => {
    try {
      let queue = null;
      try { queue = store.writeQueueStatus?.(); } catch { /* Queue evidence remains unknown. */ }
      const knownQueue = queue && ['pending', 'queued', 'activeJobs'].every(key => Number.isSafeInteger(queue[key]) && queue[key] >= 0)
        && (queue.waitingSince === null || Number.isFinite(queue.waitingSince))
        && (queue.oldestPendingMs === null || Number.isFinite(queue.oldestPendingMs) && queue.oldestPendingMs >= 0);
      const counts = primary.startupCounts;
      return attachMqttStartupDiagnostic(error, { stage, cause,
        connected: primary.connected, subscriptionsReady: primary.subscriptionsReady,
        readinessFailed: primary.readinessFailed, receptionFailed: primary.receptionFailed,
        observedConnections: startupConnections.observedConnections,
        subscriptionRequests: counts.subscriptionRequests, subscriptionCallbacks: counts.subscriptionCallbacks,
        acceptedCallbacks: counts.acceptedCallbacks, rejectedCallbacks: counts.rejectedCallbacks,
        committedCallbacks: counts.committedCallbacks, admissionFailures: counts.admissionFailures,
        replayAdmissionsPending: primary.pendingReceipts, recordingPending: primary.recordingPending,
        queuePending: knownQueue ? queue.pending : null, queueQueued: knownQueue ? queue.queued : null,
        queueActive: knownQueue ? queue.activeJobs : null,
        queueWaiting: knownQueue ? queue.waitingSince !== null : null,
        queueOldestPendingMs: knownQueue ? queue.oldestPendingMs : null,
        countsClipped: counts.countsClipped || startupConnections.countsClipped });
    } catch { return error; }
  };
  const evseConfig = engine.charging?.configuration?.chargers?.charger2;
  const primaryIdentity = routing.identity('primary');
  const evse = evseConfig?.enabled ? createShellyEvseAdapter({ config: evseConfig,
    broker: { address: primaryIdentity.address, user: primaryIdentity.username }, client, store, engine, clock: () => engine.clock(), canControl }) : null;
  if (evse) void engine.charging.setAdapter('charger2', evse);
  for (const [context, enabled] of [
    ['heat-pump-command', Boolean(decoder)], ['switch-command', Boolean(equipmentSettings?.devices?.some(row => row.enabled && ['switch', 'metered_switch'].includes(row.kind)))],
    ['cover-command', Boolean(equipmentSettings?.devices?.some(row => row.enabled && ['door', 'cover'].includes(row.kind)))], ['caravan-command', Boolean(equipmentSettings?.devices?.some(row => row.enabled && row.kind === 'dehumidifier'))],
    ['floor-control', Boolean(config.floorPreheat?.deviceMac)],
    ['garage-command', Boolean(config.garage?.enabled)], ['garage-protection', Boolean(config.garage?.enabled)],
  ]) try { store.writeHealth?.monitorCommands?.(context, { enabled }); } catch {}
  const source = decoder ? 'husdata-h66' : teslamate ? 'teslamate' : 'mqtt-temperature';
  const h66Signals = decoder ? Object.values(H66_REGISTERS).map(({ signal, unit }) => ({
    source: 'husdata-h66', device: deviceId, signal: signal === 'integral' ? 'heating_integral' : signal, unit,
  })).filter(row => !equipmentOwnedSignals.includes(row.signal)) : [];
  const markUnavailable = (signals, quality, writeOptions) => {
    const at = engine.clock(), raw = { usableForControl: false, timeBasis: 'availability-transition' };
    const observations = signals.map(signal => ({ ...signal, value: null, sourceTime: null, receivedAt: at, quality, raw }));
    const remember = () => { for (const observation of observations) engine.rememberObservation?.(observation, at); };
    // Transport withdrawal is immediate evidence, independently of the gap's
    // eventual persistence. An older rollback cannot revive these readings.
    if (!store.transactionDepth) retainStorageWithdrawal(store, signals, remember);
    const record = () => {
      for (const signal of signals) engine.recorder?.recordFailure({ ...signal, at, quality, raw });
    };
    return write(() => {
      if (store.transaction) store.transaction(record); else record();
      if (store.afterCommit) store.afterCommit(remember); else remember();
    }, writeOptions);
  };
  const subscriptionRejected = (topic, error, granted) => Boolean(error || Array.isArray(granted)
    && (!granted.length || !granted.some(row => row.topic === topic && [0, 1, 2].includes(row.qos))));
  const lastErrorAt = new Map();
  const report = (type, cause, signal = cancellation.signal) => {
    const now = engine.clock();
    if (now - (lastErrorAt.get(type) ?? -Infinity) >= 60_000) {
      // Diagnostic failures must not escape a timer or reject its catch handler.
      // Rate-limit failed attempts too; never recursively log into a busy DB.
      lastErrorAt.set(type, now);
      const errorCode = Number.isSafeInteger(cause?.errcode) ? cause.errcode : undefined;
      const diagnostic = type === 'mqtt-observation-rejected' ? observationFailure(cause) : {};
      const rejected = error => {
        const busy = Number.isSafeInteger(error?.errcode) && [5, 6].includes(error.errcode & 255);
        try { reportStorageFailure({ event: 'mqtt-event-write-failed', source, attemptedEvent: type,
          reason: busy ? 'database-busy' : 'storage-write-failed',
          ...(errorCode === undefined ? {} : { captureErrorCode: errorCode }) }); }
        catch { /* A failed diagnostic sink cannot terminate acquisition either. */ }
      };
      try {
        const action = () => store.event(type, { source, ...diagnostic, ...(errorCode === undefined ? {} : { errorCode }) }, now);
        if (store.runWrite) return store.runWrite(action, { signal }).catch(rejected);
        return action();
      } catch (error) { rejected(error); }
    }
  };
  function write(action, { isCurrent = () => !stopped && !stopping && canControl(), signal = cancellation.signal, bytes = 0, onFailure } = {}) {
    try {
      const result = store.runWrite && !store.transactionDepth ? store.runWrite(action, { signal, isCurrent, bytes }) : action();
      return Promise.resolve(result).catch(error => {
        onFailure?.(error);
        if (!stopped && !stopping && canControl()) report('mqtt-observation-rejected', error);
      });
    } catch (error) { onFailure?.(error); report('mqtt-observation-rejected', error); return Promise.resolve(); }
  }
  const publishNow = (topic, payload, options, broker = 'primary') => new Promise((resolve, reject) => {
    const channel = channels.get(broker);
    if (!channel?.connected || stopped) { reject(new Error('MQTT unavailable')); return; }
    if (!canControl()) { reject(new Error('This computer no longer controls devices')); return; }
    const { client, pendingPublications } = channel;
    const { noReplay = false, beforePublish, beforeWrite, preparePublish, signal, recordingContext, recordingDeadlineExpired,
      recordingKind, recordingAttempt, onFirstWrite, onRecordingBlocked,
      ...publicationOptions } = options ?? {};
    const generation = channel.generation;
    const readRequest = decoder && topic === `${deviceId}/HP/CMD` && payload === 'GETALL'
      || equipment?.isReadRequest(topic, payload, broker);
    const doorCommand = recordingContext === 'cover-command' && noReplay && beforePublish && beforeWrite && signal
      && equipment?.isDoorCommand(topic, payload, broker);
    const evidence = recordingAttempt ?? createControlAttempt({ store, context: recordingContext, kind: recordingKind === 'query' || readRequest ? 'query' : 'mutation' });
    let lateStorageBlock = null, dispatched = false;
    let finished = false, failed = false, outgoingId = null, outgoingRemoved = false;
    let preparing = false, prepared = false;
    const recordingPending = () => store.writePending === true || [...channels.values()].some(row => row.recordingPending > 0);
    const recordingFailed = () => [...channels.values()].some(row =>
      [...row.receptionOutcomes.values()].some(outcome => !outcome.successful && outcome.recordingFailed));
    const removeOutgoing = () => {
      if (!failed || !noReplay || outgoingRemoved || !Number.isInteger(outgoingId)) return;
      outgoingRemoved = true; client.removeOutgoingMessage?.(outgoingId);
    };
    const capturePacket = packet => {
      if (packet.cmd !== 'publish' || packet.topic !== topic || String(packet.payload) !== String(payload)) return;
      outgoingId = packet.messageId;
      client.off?.('packetsend', capturePacket);
    };
    const finish = (error, recordingExpired = false) => {
      if (finished) return;
      let blockedCode = null;
      // Keep the caller's witnessed pre-dispatch storage receipt separate from
      // the passive attempt counter, which owns exact-once accounting below.
      if (error && !readRequest && !dispatched) {
        const reason = error.code === 'MQTT_STORAGE_FAILED' && recordingFailed() ? 'recording-failed'
          : recordingExpired && waitingPublications.has(attempt) && recordingPending() ? 'recording-wait-expired' : null;
        if (reason) blockedCode = reason === 'recording-failed' ? 'MQTT_STORAGE_FAILED' : 'MQTT_STORAGE_PENDING';
      }
      // Observe only established storage causes before the actual transport
      // write. Calling MQTT publish() alone does not establish dispatch.
      if (error) {
        evidence.fail(error);
        if (error.code === 'MQTT_STORAGE_FAILED' && (recordingFailed() || store.writerFailed)) evidence.notSent('recording-failed');
        if (lateStorageBlock) evidence.notSent(lateStorageBlock);
        if (recordingExpired) {
          evidence.storageWaiting(waitingPublications.has(attempt) && recordingPending() || preparing && recordingPending());
          evidence.expire();
        }
      }
      evidence.finish();
      finished = true; failed = Boolean(error); clearTimeout(timer); pendingPublications.delete(finish);
      waitingPublications.delete(attempt); signal?.removeEventListener('abort', cancelled);
      client.off?.('packetsend', capturePacket);
      // MQTT.js normally retransmits unacknowledged QoS 1 packets after its
      // connection recovers. A manual door movement must require a new request.
      removeOutgoing();
      // Report only the witnessed pre-dispatch storage cause, after removing
      // listeners so the caller can complete and abort without reentering us.
      if (blockedCode) try { onRecordingBlocked?.(blockedCode); }
      catch { /* Reporting cannot change publication or its original deadline. */ }
      if (error) {
        const code = heatingErrorCode(error.code);
        reject(code ? publicationFailure(code, heatingErrorMessage(code)) : new Error('MQTT publication failed'));
      } else resolve();
    };
    const cancelled = () => {
      let expired = false;
      try { expired = recordingDeadlineExpired?.() === true; } catch { /* Diagnostic only. */ }
      finish(new Error('The pending device command was cancelled.'), expired);
    };
    const timer = setTimeout(() => finish(waitingPublications.has(attempt)
      ? publicationFailure('MQTT_STORAGE_PENDING', 'Device control is waiting for received observations to reach storage')
      : new Error('MQTT timeout'), true), settings.readbackTimeoutMs ?? 10_000);
    pendingPublications.add(finish);
    function attempt() {
      if (finished || preparing) return;
      if (signal?.aborted) { cancelled(); return; }
      if (!channel.connected || generation !== channel.generation || stopped || !canControl()) {
        finish(new Error('MQTT publication unavailable')); return;
      }
      if (!readRequest && !doorCommand && !controlAllowed()) {
        prepared = false;
        if (store.writerFailed || [...channels.values()].some(row => row.receptionFailed)) {
          finish(publicationFailure('MQTT_STORAGE_FAILED', 'Device control is blocked by an unsaved observation')); return;
        }
        // Only callers that can cancel and revalidate their native command may
        // wait. Never queue an unchecked action or renew its original deadline.
        if (!beforePublish || !signal) {
          finish(publicationFailure('MQTT_STORAGE_PENDING', 'Device control is waiting for received observations to reach storage')); return;
        }
        evidence.storageWaiting(recordingPending());
        waitingPublications.add(attempt); return;
      }
      waitingPublications.delete(attempt); evidence.storageWaiting(false);
      if (preparePublish && !prepared) {
        preparing = true;
        Promise.resolve().then(preparePublish).then(() => {
          preparing = false; prepared = true; attempt();
        }, error => { preparing = false; finish(error); });
        return;
      }
      try { beforePublish?.(); } catch (error) { finish(error); return; }
      // MQTT.js defers ID allocation while replaying its outgoing store. Never
      // enqueue a new command during that phase, including after storage waits.
      if (noReplay && (client.connected === false || client._storeProcessing || client._storeProcessingQueue?.length)) {
        finish(new Error('MQTT command route is reconnecting')); return;
      }
      if (noReplay) client.on?.('packetsend', capturePacket);
      const previousId = noReplay ? client.getLastMessageId?.() : null;
      const observedBeforeWrite = beforeWrite ? () => {
        const result = beforeWrite();
        // The floor route checks recording admission before its native guard.
        // A native/identity veto by itself supplies no storage-cause evidence.
        if (result === false && recordingContext === 'floor-control' && canControl()
          && !signal?.aborted && channel.connected && generation === channel.generation && !stopped) {
          if (recordingFailed() || store.writerFailed) lateStorageBlock = 'recording-failed';
          else if (recordingPending()) lateStorageBlock = 'recording-pending';
        }
        return result;
      } : undefined;
      try { client.publish(topic, payload, { ...publicationOptions, signal, beforeWrite: observedBeforeWrite,
        onFirstWrite: () => { dispatched = true; evidence.dispatched(); onFirstWrite?.(); } }, finish); }
      catch { finish(new Error('MQTT publication failed')); }
      if (noReplay) {
        const allocatedId = client.getLastMessageId?.();
        if (Number.isInteger(allocatedId) && allocatedId !== previousId) {
          outgoingId = allocatedId; client.off?.('packetsend', capturePacket);
        }
        // Disconnect can occur inside publish before any packet reaches the wire.
        removeOutgoing();
      }
    }
    signal?.addEventListener('abort', cancelled, { once: true });
    attempt();
  });
  const publish = (topic, payload, options = {}, broker) => {
    const query = options.recordingKind === 'query' || decoder && topic === `${deviceId}/HP/CMD` && payload === 'GETALL'
      || equipment?.isReadRequest(topic, payload, broker);
    const evidence = options.recordingAttempt ?? createControlAttempt({ store, context: options.recordingContext,
      kind: query ? 'query' : 'mutation' });
    const currentOptions = { ...options, recordingAttempt: evidence };
    const liveDoor = options.recordingContext === 'cover-command' && options.noReplay && options.beforePublish
      && options.beforeWrite && options.signal && equipment?.isDoorCommand(topic, payload, broker ?? 'primary');
    if (liveDoor || !store.transactionDepth || !store.afterCommit) return publishNow(topic, payload, currentOptions, broker);
    return new Promise((resolve, reject) => {
      store.afterCommit(() => { publishNow(topic, payload, currentOptions, broker).then(resolve, reject); });
      store.afterRollback?.(reason => {
        evidence.fail(reason); evidence.finish();
        reject(new Error('Observation storage failed before device publication'));
      });
    });
  };
  const refreshSubscriptions = (topics, broker = 'primary') => Promise.all([...new Set(topics)].map(topic => new Promise((resolve, reject) => {
    const channel = channels.get(broker);
    if (!channel?.connected || stopping || stopped) { reject(new Error('MQTT unavailable')); return; }
    const { client, pendingSubscriptions } = channel;
    const generation = channel.generation; let finished = false;
    const finish = error => {
      if (finished) return;
      finished = true; clearTimeout(timer); pendingSubscriptions.delete(finish);
      if (error) reject(new Error('MQTT subscription refresh failed')); else resolve();
    };
    const timer = setTimeout(() => finish(new Error('MQTT subscription timeout')), settings.readbackTimeoutMs ?? 10_000);
    pendingSubscriptions.add(finish);
    try {
      // Re-subscribing asks the broker to confirm this exact route and may replay
      // retained context. It does not request a new measurement from a publisher.
      client.subscribe(topic, { qos: 1 }, (error, granted) => finish(subscriptionRejected(topic, error, granted)
        || !channel.connected || stopping || stopped || generation !== channel.generation ? new Error('MQTT subscription unavailable') : null));
    } catch { finish(new Error('MQTT subscription failed')); }
  })));
  const floorOverride = createFloorOverride({ store, settings: config.floorPreheat ?? floorOverrideConfiguration(),
    // Input admission can change while MQTT's outgoing store holds the packet.
    publish: (topic, payload, options) => publish(topic, payload, { ...options,
      beforeWrite: () => controlAllowed() && options.beforeWrite?.() !== false }),
    canControl, clock: () => engine.clock(), monotonicClock, brokerIdentity: primaryIdentity,
    onObservation: observation => engine.ingest(observation),
    onLearningMode: change => engine.recordFloorLearningMode?.(change) });
  if (floorOverride.topics.length) topicGroups.push({ id: 'sonoff-floor', label: 'Home floor valves · SONOFF', source: 'SONOFF', broker: 'primary', topics: [
    { role: 'Lease commands and fresh status requests', topic: FLOOR_MQTT_TOPICS.command, direction: 'publish' },
    { role: 'Floor output reports and timer replies', topic: FLOOR_MQTT_TOPICS.state, direction: 'subscribe' },
    { role: 'Native availability', topic: FLOOR_MQTT_TOPICS.availability, direction: 'subscribe' },
  ] });
  engine.floorOverride = floorOverride;
  if (engine.executor) engine.executor.floorOverride = floorOverride;
  equipment = equipmentSettings ? createEquipmentCapture({ monotonicClock, engine, store, settings: equipmentSettings, publish, canControl,
    brokerIdentity: primaryIdentity, brokerForDevice: routing.equipmentBroker,
    brokerIdentityForDevice: routing.equipmentIdentity, refreshSubscriptions, topicGroups, readbackTimeoutMs: settings.readbackTimeoutMs ?? 10_000,
    temperatureReportIntervalMs: config.connections.mqtt.temperatureReportIntervalMs ?? DEFAULT_TEMPERATURE_REPORT_INTERVAL_MS,
    temperatureReportGraceMs: config.connections.mqtt.temperatureReportGraceMs ?? DEFAULT_TEMPERATURE_REPORT_GRACE_MS }) : null;
  const shelly = equipment;
  if (equipment) engine.equipment = equipment;
  // The heat-pump controller owns local regulation; MQTT carries explicit owner edits.
  const garage = engine.garage || config.garage?.adapter ? createGarageAdapter({
    settings: config.garage?.adapter, clock: () => engine.clock(), canControl, defer: action => write(action),
    productionTransport: createShellyCn105Transport({ settings: config.garage?.adapter, publish }),
    persisted: store.getState?.(`garage:adapter:${config.input}`),
    onObservation: observation => write(() => engine.ingest(observation)),
    onEnergy: observation => write(() => engine.ingestEnergy?.(observation)),
    onDiagnostic: (diagnostic, at, snapshot) => write(() => store.transaction(() => {
      store.event('garage-external-temperature-diagnostic', diagnostic, at);
      store.setState(`garage:adapter:${config.input}`, snapshot);
    })),
    onEquipmentDiagnostic: (diagnostic, at, snapshot) => write(() => store.transaction(() => {
      store.event('garage-pump-diagnostic', diagnostic, at);
      store.setState(`garage:adapter:${config.input}`, snapshot);
    })),
    onState: snapshot => write(() => engine.garage?.adapterChanged?.(snapshot)),
  }) : null;
  if (garage) {
    engine.garage?.setAdapter?.(garage);
    if (garage.topics.length) topicGroups.push({ id: 'garage-adapter',
      label: 'Garage adapter · Shelly CN105', source: 'MQTT',
      topics: [...garage.topics.map(topic => ({ role: 'Native telemetry subscription', topic, direction: 'subscribe' })),
        ...(config.garage?.adapter?.commandTopic ? [{ role: 'Explicit pump and room-target commands', topic: config.garage.adapter.commandTopic, direction: 'publish' }] : [])] });
  }
  const garageSender = config.garage?.sender ? createGarageSender({ settings: config.garage.sender, defer: action => write(action),
    protection: config.garage.protection, enabled: config.garage.enabled === true,
    publish, clock: () => engine.clock(), canControl: () => config.input !== 'offline' && canControl(),
    persisted: store.getState?.(`garage:sender:${config.input}`),
    onState: snapshot => write(() => engine.garage?.senderChanged?.(snapshot)),
    onObservation: observation => write(() => engine.ingest(observation)) }) : null;
  if (garageSender) {
    engine.garage?.setSender?.(garageSender);
    if (garageSender.topics.length) topicGroups.push({ id: 'garage-sender', label: 'Garage freeze protection', source: 'MQTT',
      topics: [...garageSender.topics.map(topic => ({ role: 'Sender status and protection reports', topic, direction: 'subscribe' })),
        ...(config.garage.sender.commandTopic ? [{ role: 'Configured protection parameters', topic: config.garage.sender.commandTopic, direction: 'publish' }] : [])] });
  }
  const requestSnapshot = async () => {
    if (!decoder) return;
    // GETALL republishes the gateway's known values. It cannot prove a new sensor measurement.
    lastSnapshotRequestedAt = engine.clock();
    await publish(`${deviceId}/HP/CMD`, 'GETALL', { qos: 0, retain: false });
  };
  const h66 = decoder ? createH66Controller({ deviceId, publish, requestSnapshot, store, clock: () => engine.clock(), config: settings,
    canControl: () => !commandEvidenceRevoked && !stopped && !stopping && canControl(),
    tariffFeedback: () => ({ ...engine.heatingActual?.(engine.clock(), {}),
      identity: engine.executor?.commandTransport?.targetIdentity?.tariff }),
    canAttributeStorageBlock: () => !commandEvidenceRevoked && !stopped && !stopping && canControl() }) : null;
  const matchesTopic = (topic, subscription) => subscription.endsWith('/#')
    ? topic.startsWith(subscription.slice(0, -1)) : subscription === topic;
  const finishReadiness = (channel, failed = false) => {
    channel.readinessFailed ||= failed;
    channel.subscriptionsReady = true;
    channel.ready = channel.connected && !channel.readinessFailed && !channel.receptionFailed;
    for (const finish of [...channel.readinessWaiters]) finish(channel.ready ? null
      : readinessFailure(new Error('MQTT primary subscriptions unavailable'), 'primary-subscriptions', 'unavailable'));
  };
  const primaryReady = () => new Promise((resolve, reject) => {
    if (primary.ready) { resolve(); return; }
    if (stopped || stopping || primary.readinessFailed) {
      reject(readinessFailure(new Error('MQTT primary subscriptions unavailable'), 'primary-subscriptions',
        stopped || stopping ? 'closed' : 'unavailable')); return;
    }
    const finish = error => { clearTimeout(timer); primary.readinessWaiters.delete(finish); error ? reject(error) : resolve(); };
    const timer = setTimeout(() => finish(readinessFailure(new Error('MQTT primary subscription readiness timed out'),
      'primary-subscriptions', 'timeout')), 20_000);
    primary.readinessWaiters.add(finish);
  });
  const ready = async () => {
    const deadline = Date.now() + 20_000;
    await primaryReady();
    // Shelly owns its RPC subscriptions directly on the primary client. Wait
    // for their SUBACK as well, without waiting for a device to be online.
    while (evse && evse.snapshot().mqtt.subscriptionStatus !== 'subscribed') {
      if (stopped || stopping || !primary.connected || evse.snapshot().mqtt.subscriptionStatus === 'failed' || Date.now() >= deadline)
        throw readinessFailure(new Error('MQTT primary charger subscriptions unavailable'), 'charger-subscriptions',
          // This existing branch combines transport, grant and deadline causes.
          // Do not infer its winning condition by reading a later wall clock.
          stopped || stopping ? 'closed' : 'unavailable');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    if (stopped || stopping || !primary.connected || !primary.ready)
      throw readinessFailure(new Error('MQTT primary subscriptions unavailable'), 'primary-subscriptions',
        stopped || stopping ? 'closed' : 'unavailable');
  };
  for (const channel of channels.values()) {
    const { client, vehicleSubscriptions } = channel;
    const isPrimary = channel.id === 'primary', ownsTesla = channel.id === routing.teslaBroker;
    const equipmentTopics = shelly?.topicsForBroker(channel.id) ?? [];
    const doorTopics = shelly?.doorTopicsForBroker(channel.id) ?? [];
    const recordedEquipmentTopics = shelly?.recordedTopicsForBroker(channel.id) ?? [];
    const vehicleRoutes = (engine.charging?.mqttRoutes() ?? []).filter(route => routing.vehicleBroker(route) === channel.id);
    // The charger adapter subscribes on this same client and owns its own
    // listener. Its frames must not enter this receiver's writer queue or take
    // an unrelated heating rollback snapshot. Include every configured route,
    // including replies and unknown H66 registers, independently of whether a
    // frame has a recording/admission key.
    const ownedTopics = [...new Set([...equipmentTopics, ...vehicleRoutes.map(route => route.topic),
      ...(ownsTesla && chargingTesla ? [teslamate.topic] : []),
      ...(isPrimary ? [...floorOverride.topics, ...(garage?.topics ?? []), ...(garageSender?.topics ?? []),
        ...(decoder ? [`${deviceId}/HP/#`] : [])] : [])])];
    const recordedOwnedTopics = ownedTopics.filter(topic => !doorTopics.includes(topic) || recordedEquipmentTopics.includes(topic)
      || vehicleRoutes.some(route => route.topic === topic) || isPrimary && [...floorOverride.topics, ...(garage?.topics ?? []), ...(garageSender?.topics ?? [])].includes(topic));
    const vehicleSource = key => {
      if (!key) return null;
      const [kind, topic] = JSON.parse(key);
      return kind === 'teslamate' ? 'tesla' : kind === 'vehicle' ? vehicleRoutes.find(route => route.topic === topic)?.id ?? null : null;
    };
    for (const id of [...vehicleRoutes.map(route => route.id), ...(ownsTesla && chargingTesla ? ['tesla'] : [])]) {
      vehicleAdmissions.set(id, () => {
        const candidate = channel.admittingVehicleReceipt;
        const admitted = candidate?.source === id && candidate.acceptedKeys.size > 0;
        const pendingReplay = messages => messages != null
          && (channel.admittingVehicleReplay !== id || messages.length > 0);
        const replaying = id === 'tesla' ? pendingReplay(channel.teslaSubscriptionBuffer)
          : vehicleRoutes.some(route => route.id === id && pendingReplay(vehicleSubscriptions.get(route.topic)?.messages));
        const pending = replaying || [...channel.pendingVehicleReceipts.values()].some(receipt => receipt.source === id
          && receipt.generation === channel.generation && !(admitted && receipt.sequence === candidate.sequence));
        const failed = [...channel.receptionOutcomes].some(([key, outcome]) => vehicleSource(key) === id && !outcome.successful
          && !(admitted && candidate.acceptedKeys.has(key) && (candidate.sequence > outcome.sequence
            || candidate.sequence === outcome.sequence && candidate.attempt > outcome.attempt)));
        return { pending, failed, reason: failed ? 'vehicle-observation-admission-failed' : pending ? 'vehicle-observation-storage-pending' : null };
      });
      if (id !== 'tesla') engine.charging?.setVehicleAdmissionStatus?.(id, () => vehicleAdmission(id));
    }
    // Only configured input routes can fence control. Native wildcard routes
    // share their configured device key; arbitrary broker topic strings cannot
    // grow this memory. H66 settings retain independent register fences.
    const receptionKey = (topic, payload) => {
      if (vehicleSubscriptions.has(topic)) return JSON.stringify(['vehicle', topic]);
      if (ownsTesla && chargingTesla && matchesTopic(topic, teslamate.topic)
        && decodeChargingTeslaField(topic.slice(teslamate.topic.length - 1), payload) !== undefined) return JSON.stringify(['teslamate', topic]);
      if (isPrimary) {
        if ([...floorOverride.topics, ...(garage?.topics ?? []), ...(garageSender?.topics ?? [])].includes(topic)) return JSON.stringify(['native', topic]);
        if (decoder && topic.startsWith(`${deviceId}/HP/`)) {
          const register = topic.slice(deviceId.length + 4).toUpperCase();
          if (Object.hasOwn(H66_REGISTERS, register)) return JSON.stringify(['h66', register]);
        }
      }
      return shelly?.receptionKey(topic, payload, channel.id) ?? null;
    };
    const receptionOutcome = (key, sequence, successful, attempt = 0) => {
      if (key === null) return;
      const previous = channel.receptionOutcomes.get(key);
      // Promise rejection can arrive after a later synchronous commit. Older
      // completions must not reinstate a resolved failure or erase a newer one.
      if (previous && (previous.sequence > sequence || previous.sequence === sequence && previous.attempt >= attempt)) return;
      channel.receptionOutcomes.set(key, { sequence, attempt, successful });
      const source = vehicleSource(key);
      if (source && !successful && previous?.successful !== false) engine.charging?.vehicleAdmissionChanged?.(source);
      channel.receptionFailed = [...channel.receptionOutcomes.values()].some(outcome => !outcome.successful);
      channel.ready = channel.connected && channel.subscriptionsReady && !channel.readinessFailed && !channel.receptionFailed;
      if (channel.ready) for (const finish of [...channel.readinessWaiters]) finish(null);
    };
    const connectedHandler = () => {
      if (channel.connected || stopped || stopping) return;
      const generation = ++channel.generation;
      channel.receptionFailed = channel.admissionFailed = false; channel.receptionOutcomes.clear();
      channel.connected = true; channel.ready = false; channel.subscriptionsReady = false; channel.readinessFailed = false;
      const counts = isPrimary ? channel.startupCounts = startupCounts() : null;
      if (isPrimary) countStartup(startupConnections, 'observedConnections');
      const currentSubscription = () => channel.connected && !stopped && !stopping && generation === channel.generation;
      let pending = 1;
      const replayVehicle = ({ id, messages, current, overflow, receive, clear, failedAdmission }) => {
        if (!messages.length) { clear(); return; }
        // Each observation owns one bounded transaction. Keep both source and
        // broker admission closed until the entire received prefix commits.
        // New packets append to this same buffer and cannot overtake it.
        pending++; channel.pendingReceipts++;
        let finished = false, failed = false;
        const active = () => currentSubscription() && current();
        const release = () => {
          if (finished) return;
          finished = true; channel.pendingReceipts--;
          if (--pending === 0 && currentSubscription()) finishReadiness(channel);
          resumePublications();
        };
        const reject = () => {
          failed = true;
          if (active()) { failedAdmission(); clear(); }
          release();
        };
        store.afterRollback(reject);
        const replay = async () => {
          while (!finished && !failed && active() && canControl()) {
            if (overflow()) { reject(); break; }
            await write(() => {
              const message = messages.shift();
              if (message) {
                const accept = () => receive(message);
                return message.onAccepted?.within ? message.onAccepted.within(accept) : accept();
              }
              store.afterCommit(() => {
                if (!active() || !canControl()) { reject(); return; }
                if (messages.length) return;
                clear(); release();
              });
              // The drained source prefix needs one admitted runtime projection.
              // Keep command/readiness gates held until this transaction commits;
              // another appended packet still fences the projection and replay.
              const previous = channel.admittingVehicleReplay;
              channel.admittingVehicleReplay = id;
              try { engine.charging?.receiveVehicleObservation?.(id); }
              finally { channel.admittingVehicleReplay = previous; }
            }, { isCurrent: () => active() && canControl(), onFailure: reject });
            if (!finished && !failed) await new Promise(resolve => setImmediate(resolve));
          }
          if (!finished) reject();
        };
        store.afterCommit(() => { void Promise.resolve().then(replay).catch(reject); });
      };
      const subscribe = (topic, options, callback, { durable = true, onReceipt } = {}) => {
        pending++;
        countStartup(counts, 'subscriptionRequests');
        let acknowledged = false;
        const done = (error, granted) => {
          if (acknowledged || !currentSubscription()) return;
          acknowledged = true;
          const rejected = subscriptionRejected(topic, error, granted);
          channel.readinessFailed ||= rejected;
          countStartup(counts, 'subscriptionCallbacks');
          countStartup(counts, rejected ? 'rejectedCallbacks' : 'acceptedCallbacks');
          onReceipt?.(error, granted);
          if (!durable) {
            try { callback(error, granted); }
            finally { if (--pending === 0 && currentSubscription()) finishReadiness(channel); }
            return;
          }
          void write(() => {
            try { callback(error, granted); }
            finally {
              const finish = () => {
                countStartup(counts, 'committedCallbacks');
                if (--pending === 0 && currentSubscription()) finishReadiness(channel);
              };
              if (store.afterCommit) store.afterCommit(finish); else finish();
            }
          }, { isCurrent: currentSubscription, onFailure: () => {
            countStartup(counts, 'admissionFailures');
            if (currentSubscription()) { channel.admissionFailed = true; finishReadiness(channel, true); }
          } });
        };
        try { client.subscribe(topic, options, done); }
        catch { done(new Error('MQTT subscription failed')); }
      };
      for (const { id, topic } of (engine.charging?.mqttRoutes() ?? []).filter(route => routing.vehicleBroker(route) === channel.id)) {
        const subscription = { subscribed: false, messages: [], overflow: false };
        vehicleSubscriptions.set(topic, subscription);
        engine.charging.setMqttStatus({ connected: true, subscribed: false, reason: 'awaiting-subscription', broker: channel.id }, id);
        subscribe(topic, { qos: 1 }, (error, granted) => {
          const rejected = subscription.overflow || subscriptionRejected(topic, error, granted);
          const failedAdmission = () => {
            subscription.subscribed = false;
            engine.charging.setMqttStatus({ connected: true, subscribed: false, reason: 'mqtt-subscription-failed', broker: channel.id }, id);
            engine.charging.vehicleAdmissionChanged?.(id);
            channel.admissionFailed ||= !rejected; channel.readinessFailed = true; channel.ready = false;
          };
          store.afterRollback(failedAdmission);
          subscription.subscribed = !rejected;
          engine.charging.setMqttStatus({ connected: true, subscribed: !rejected, reason: rejected ? 'mqtt-subscription-failed' : null, broker: channel.id }, id);
          const messages = subscription.messages;
          if (rejected) { subscription.messages = null; failedAdmission(); }
          else replayVehicle({ id, messages, current: () => vehicleSubscriptions.get(topic) === subscription && subscription.messages === messages,
            overflow: () => subscription.overflow, clear: () => { subscription.messages = null; }, failedAdmission,
            receive: message => engine.charging.receiveSoc(topic, message.payload, message.packet, message.at, null, message.onAccepted) });
        });
      }
      if (isPrimary) {
        disconnectedRecorded = false; h66?.setConnected(true);
        garage?.setConnected(true); garageSender?.setConnected(true);
        let floorSubscriptions = floorOverride.topics.length, floorSubscriptionFailed = false;
        for (const topic of floorOverride.topics) subscribe(topic, { qos: 1 }, (error, granted) => {
          if (subscriptionRejected(topic, error, granted)) floorSubscriptionFailed = true;
          if (--floorSubscriptions === 0) {
            floorOverride.setConnected(!floorSubscriptionFailed);
            floorOverride.tick(engine.clock()).catch(() => report('mqtt-floor-unavailable'));
          }
        });
        if (h66) subscribe(`${deviceId}/HP/#`, { qos: 0 }, (error, granted) => {
          if (subscriptionRejected(`${deviceId}/HP/#`, error, granted)) { markUnavailable(h66Signals, ['mqtt-subscription-failed']); report('mqtt-subscribe-error'); return; }
          requestSnapshot().catch(() => report('mqtt-snapshot-request-failed'));
        });
        for (const topic of garage?.topics ?? []) subscribe(topic, { qos: 1 }, (error, granted) => {
          if (subscriptionRejected(topic, error, granted)) { garage.subscriptionFailed(); report('mqtt-garage-subscribe-error'); }
        });
        for (const topic of garageSender?.topics ?? []) subscribe(topic, { qos: 1 }, (error, granted) => {
          if (subscriptionRejected(topic, error, granted)) { garageSender.subscriptionFailed(); report('mqtt-garage-sender-subscribe-error'); }
        });
      }
      write(() => store.event('mqtt-connected', { source, broker: channel.id, writesEnabled: Boolean(isPrimary && h66 && settings.writeEnabled === true) }, engine.clock()), { isCurrent: currentSubscription });
      if (shelly) {
        let doorSubscriptions = doorTopics.length;
        const confirmedDoorTopics = [];
        shelly.setConnected(true, channel.id, 'doors');
        const doorSubscribed = (topic, error, granted) => {
          if (subscriptionRejected(topic, error, granted)) shelly.subscriptionFailed(topic, channel.id, 'doors');
          else confirmedDoorTopics.push(topic);
          if (--doorSubscriptions === 0) shelly.confirmSubscriptions(confirmedDoorTopics, channel.id, 'doors');
        };
        for (const topic of doorTopics.filter(topic => !recordedEquipmentTopics.includes(topic)))
          subscribe(topic, { qos: 1 }, (error, granted) => doorSubscribed(topic, error, granted), { durable: false });
        let subscriptions = recordedEquipmentTopics.length; const failedTopics = [], confirmedTopics = [];
        const buffered = { messages: [], bytes: 0, overflow: new Set() };
        channel.equipmentSubscriptionBuffer = subscriptions ? buffered : null;
        if (!subscriptions) shelly.setConnected(true, channel.id, 'recorded');
        for (const topic of recordedEquipmentTopics) subscribe(topic, { qos: 1 }, (error, granted) => {
          if (subscriptionRejected(topic, error, granted)) { failedTopics.push(topic); report('mqtt-shelly-subscribe-error'); }
          else confirmedTopics.push(topic);
          if (--subscriptions === 0) {
            channel.equipmentSubscriptionBuffer = null;
            shelly.setConnected(true, channel.id, 'recorded');
            // Retain original receipt clocks across SUBACK buffering.
            for (const message of buffered.messages) {
              try { shelly.receiveRecorded(message.topic, message.payload, message.packet, message.receivedAt, channel.id, null, message.receivedMonotonicAt); }
              catch (cause) { report('mqtt-observation-rejected', cause); }
            }
            for (const failed of [...failedTopics, ...buffered.overflow]) shelly.subscriptionFailed(failed, channel.id, 'recorded');
            try { shelly.confirmSubscriptions?.(confirmedTopics.filter(topic => !buffered.overflow.has(topic)), channel.id, 'recorded'); }
            catch (error) { report('mqtt-temperature-recovery-failed', error); }
          }
        }, { onReceipt: doorTopics.includes(topic) ? (error, granted) => doorSubscribed(topic, error, granted) : null });
      }
      if (teslamate && ownsTesla) {
        chargingTesla.setConnected(false, 'awaiting-subscription'); channel.teslaSubscriptionBuffer = []; channel.teslaSubscriptionOverflow = false;
        subscribe(teslamate.topic, { qos: 0 }, (error, granted) => {
          const messages = channel.teslaSubscriptionBuffer;
          if (channel.teslaSubscriptionOverflow || !Array.isArray(granted) || subscriptionRejected(teslamate.topic, error, granted)) {
            channel.teslaSubscriptionBuffer = null;
            chargingTesla.setConnected(false, 'subscription-failed'); report('mqtt-teslamate-subscribe-error');
          } else {
            const failedAdmission = () => {
              chargingTesla.setConnected(false, 'subscription-failed');
              channel.admissionFailed = channel.readinessFailed = true; channel.ready = false;
            };
            store.afterRollback(failedAdmission);
            chargingTesla.setConnected(true);
            replayVehicle({ id: 'tesla', messages, current: () => channel.teslaSubscriptionBuffer === messages,
              overflow: () => channel.teslaSubscriptionOverflow, clear: () => { channel.teslaSubscriptionBuffer = null; }, failedAdmission,
              receive: message => chargingTesla.receive(message.topic, message.payload, message.packet, message.at, message.onAccepted) });
          }
        });
      }
      if (--pending === 0) finishReadiness(channel);
    };
    const disconnected = () => {
      if (stopped) return;
      channel.connected = false; channel.ready = false; channel.generation++; vehicleSubscriptions.clear();
      channel.equipmentSubscriptionBuffer = null; channel.teslaSubscriptionBuffer = null;
      if (ownsTesla) chargingTesla?.setConnected(false);
      for (const route of engine.charging?.mqttRoutes() ?? []) if (routing.vehicleBroker(route) === channel.id)
        engine.charging.setMqttStatus({ connected: false, subscribed: false, reason: 'mqtt-disconnected', broker: channel.id }, route.id);
      try { shelly?.setConnected(false, channel.id); }
      catch { write(() => shelly?.setConnected(false, channel.id), { isCurrent: () => !channel.connected && !stopped }); }
      for (const finish of [...channel.pendingPublications]) finish(new Error('MQTT disconnected'));
      for (const finish of [...channel.pendingSubscriptions]) finish(new Error('MQTT disconnected'));
      if (isPrimary) {
        h66?.setConnected(false); garage?.setConnected(false); garageSender?.setConnected(false); floorOverride.setConnected(false);
        if (!disconnectedRecorded) { markUnavailable(h66Signals, ['mqtt-disconnected']); disconnectedRecorded = true; }
      }
      report(isPrimary ? 'mqtt-offline' : 'mqtt-ha-offline');
    };
    client.on('connect', connectedHandler);
    client.on('error', () => report(isPrimary ? 'mqtt-error' : 'mqtt-ha-error'));
    client.on('offline', disconnected); client.on('close', disconnected);
    const receive = (topic, payload, packet, receivedAt, snapshotRequestedAt, onVehicleAccepted, receivedMonotonicAt) => {
      if (!channel.connected || stopped || stopping) return;
      const vehicleSubscription = vehicleSubscriptions.get(topic);
      if (vehicleSubscription) {
        if (vehicleSubscription.messages) {
          if (vehicleSubscription.messages.length >= 32) {
            vehicleSubscription.overflow = true; vehicleSubscription.messages.length = 0;
          }
          if (!vehicleSubscription.overflow) vehicleSubscription.messages.push({ payload: Buffer.from(payload.subarray(0, 4097)),
            packet: { retain: packet.retain, dup: packet.dup, qos: packet.qos, messageId: packet.messageId },
            at: receivedAt, onAccepted: onVehicleAccepted });
        } else if (vehicleSubscription.subscribed) return engine.charging.receiveSoc(topic, payload, packet, receivedAt, null, onVehicleAccepted);
        return false;
      }
      if (ownsTesla && chargingTesla) {
        if (channel.teslaSubscriptionBuffer && matchesTopic(topic, teslamate.topic)) {
          if (!channel.teslaSubscriptionOverflow && Buffer.byteLength(payload) <= 4096 && channel.teslaSubscriptionBuffer.length < 128)
            channel.teslaSubscriptionBuffer.push({ topic, payload: Buffer.from(payload),
              packet: { retain: packet.retain, dup: packet.dup, qos: packet.qos, messageId: packet.messageId }, at: receivedAt, onAccepted: onVehicleAccepted });
          else { channel.teslaSubscriptionOverflow = true; channel.teslaSubscriptionBuffer.length = 0; chargingTesla.setConnected(false, 'subscription-overflow'); }
          return;
        }
        if (chargingTesla.receive(topic, payload, packet, receivedAt, onVehicleAccepted)) return true;
      }
      if (isPrimary) {
        if (floorOverride.ingest(topic, payload, packet, receivedAt, receivedMonotonicAt)) return true;
        if (garage?.receive(topic, payload, packet, receivedAt)) return true;
        if (garageSender?.receive(topic, payload, packet, receivedAt)) return true;
      }
      if (channel.equipmentSubscriptionBuffer) {
        const matched = equipmentTopics.filter(subscription => matchesTopic(topic, subscription));
        if (matched.length) {
          const buffered = channel.equipmentSubscriptionBuffer, bytes = Buffer.byteLength(payload);
          if (buffered.messages.length >= 256 || bytes > 65_536 || buffered.bytes + bytes > 262_144)
            for (const subscription of matched) buffered.overflow.add(subscription);
          else { buffered.messages.push({ topic, payload: Buffer.from(payload),
              packet: { retain: packet.retain, dup: packet.dup, qos: packet.qos, messageId: packet.messageId }, receivedAt, receivedMonotonicAt }); buffered.bytes += bytes; }
          return;
        }
      }
      // Handled includes ignored frames. Only the adapter can establish that
      // this delivery admitted a reading, explicit unavailable evidence or a
      // supported health pulse; cached status and SQLite counters cannot.
      let equipmentAccepted = false;
      if (shelly?.receiveRecorded(topic, payload, packet, receivedAt, channel.id, () => { equipmentAccepted = true; }, receivedMonotonicAt)) return equipmentAccepted;
      if (!isPrimary) return;
      if (!decoder || !topic.startsWith(`${deviceId}/HP/`)) return;
      if (topic.startsWith(`${deviceId}/HP/STATUS`) && !packet.retain) lastGatewayStatusAt = receivedAt;
      const decoderCheckpoint = decoder.checkpoint(), held = engine.ingestionCheckpoint?.();
      const decoderGeneration = channel.generation;
      const controllerCheckpoint = h66.ingestionCheckpoint(), effects = [];
      let accepted = false;
      const accept = () => {
        const decoded = decoder.decode({ topic, payload, receivedAt, retained: packet.retain,
          dup: packet.dup, messageId: packet.messageId });
        if (!decoded || decoded.duplicate || decoded.signal === 'unknown') return;
        accepted = decoded.usableForControl;
        // A configured equipment or temperature source owns its logical signal.
        if (!equipmentOwnedSignals.includes(decoded.signal)) engine.ingest({ source: decoded.source, device: decoded.deviceId,
          signal: decoded.signal === 'integral' ? 'heating_integral' : decoded.signal,
          value: decoded.value, unit: decoded.unit ?? 'unknown', sourceTime: decoded.observedAt,
          receivedAt: decoded.receivedAt, quality: decoded.issues, raw: { register: decoded.register, value: decoded.raw,
            verified: Boolean(decoded.verification), verificationEvidence: decoded.verification,
            installationVerified: decoded.installationVerified,
            usableForControl: decoded.usableForControl, timeBasis: decoded.timeBasis,
            sensorMeasuredAt: decoded.sensorMeasuredAt, cached: decoded.cached,
            retained: decoded.retained, publicationMayUseGatewayCache: decoded.sourceAt == null,
            snapshotRequestedAt } });
        h66.ingest(decoded, { afterCommit: effect => effects.push(effect), receivedMonotonicAt });
      };
      const rewind = () => {
        if (decoderGeneration === channel.generation) decoder.restore(decoderCheckpoint);
        if (held) engine.restoreIngestionCheckpoint(held);
        if (decoderGeneration === channel.generation) h66.restoreIngestionCheckpoint(controllerCheckpoint);
      };
      store.afterRollback?.(rewind);
      try { if (store.transaction) store.transaction(accept); else accept(); }
      catch (error) {
        rewind();
        throw error;
      }
      for (const effect of effects) if (store.afterCommit) store.afterCommit(effect); else effect();
      return accepted;
    };
    client.on('message', (topic, payload, packet = {}) => {
      if (!channel.connected || stopped || stopping) return;
      if (!ownedTopics.some(subscription => matchesTopic(topic, subscription))) return;
      const receivedAt = engine.clock(), generation = channel.generation, bytes = Buffer.byteLength(payload);
      // Capture at transport receipt, before writer admission and SUBACK buffering.
      let receivedMonotonicAt = null;
      try { receivedMonotonicAt = monotonicClock(); } catch {}
      const snapshotRequestedAt = lastSnapshotRequestedAt;
      if (bytes > 65_536) { report('mqtt-observation-rejected'); return; }
      const body = Buffer.from(payload), metadata = { retain: packet.retain, dup: packet.dup, qos: packet.qos, messageId: packet.messageId };
      try { shelly?.receiveDoors(topic, body, metadata, receivedAt, channel.id, receivedMonotonicAt); }
      catch (cause) { report('mqtt-observation-rejected', cause); }
      if (!recordedOwnedTopics.some(subscription => matchesTopic(topic, subscription))) return;
      const key = receptionKey(topic, body), sequence = ++channel.receiptSequence;
      const source = vehicleSource(key);
      const wasUnavailable = source && (vehicleAdmission(source).pending || vehicleAdmission(source).failed);
      let keys = [key];
      if (source && source !== 'tesla') {
        let value;
        try { value = JSON.parse(body.toString()); } catch {}
        const fields = ['soc', 'usableCapacityKwh', 'chargeLimitSoc', 'pluggedIn', 'charging', 'atHome']
          .filter(field => Object.hasOwn(value ?? {}, field));
        keys = fields.length ? fields.map(field => JSON.stringify(['vehicle', topic, field])) : [key];
      }
      const vehicleReceipt = source && !metadata.retain && !metadata.dup
        ? { source, sequence, generation, attempt: 0, acceptedKeys: new Set() } : null;
      if (vehicleReceipt) channel.pendingVehicleReceipts.set(sequence, vehicleReceipt);
      const currentReceipt = () => !stopped && !stopping && canControl() && channel.connected && channel.generation === generation;
      channel.pendingReceipts++;
      // This diagnostic counter ends with the storage promise. Deferred source
      // admission can keep pendingReceipts open after storage has completed.
      if (key !== null) channel.recordingPending++;
      let released = false;
      const release = () => { if (!released) {
        released = true; channel.pendingReceipts--; channel.pendingVehicleReceipts.delete(sequence);
        if (source && currentReceipt()) engine.charging?.vehicleInputSettled?.();
      } };
      const acceptVehicle = fields => {
        if (!vehicleReceipt) return false;
        const recovering = vehicleAdmission(source).failed;
        for (const accepted of source === 'tesla' ? keys : (fields ?? []).map(field => JSON.stringify(['vehicle', topic, field])))
          vehicleReceipt.acceptedKeys.add(accepted);
        return recovering;
      };
      // Deferred source-clock admission uses the same receipt/generation and
      // commit outcome. Its original arrival never becomes a fresh timestamp.
      acceptVehicle.within = action => {
        if (!currentReceipt()) return false;
        const attempt = vehicleReceipt ? ++vehicleReceipt.attempt : 0;
        vehicleReceipt?.acceptedKeys.clear();
        const previous = channel.admittingVehicleReceipt;
        channel.admittingVehicleReceipt = vehicleReceipt;
        const committed = () => {
          release();
          if (currentReceipt()) for (const accepted of vehicleReceipt?.acceptedKeys ?? []) receptionOutcome(accepted, sequence, true, attempt);
        };
        store.afterCommit?.(committed);
        store.afterRollback?.(() => { if (currentReceipt()) for (const key of keys) receptionOutcome(key, sequence, false, attempt); });
        try {
          const result = action();
          if (!store.afterCommit) committed();
          return result;
        } finally { channel.admittingVehicleReceipt = previous; }
      };
      acceptVehicle.reject = () => {
        const attempt = vehicleReceipt ? ++vehicleReceipt.attempt : 0;
        if (currentReceipt()) for (const key of keys) receptionOutcome(key, sequence, false, attempt);
      };
      acceptVehicle.deferred = () => { if (vehicleReceipt) vehicleReceipt.deferred = true; };
      write(() => {
        if (source) return acceptVehicle.within(() => receive(topic, body, metadata, receivedAt, snapshotRequestedAt, acceptVehicle, receivedMonotonicAt));
        let accepted = false;
        const committed = () => {
          release();
          if (accepted && !metadata.retain && !metadata.dup && currentReceipt()) receptionOutcome(key, sequence, true);
        };
        if (store.afterCommit) store.afterCommit(committed);
        accepted = receive(topic, body, metadata, receivedAt, snapshotRequestedAt, null, receivedMonotonicAt) === true;
        if (!store.afterCommit) committed();
      }, { bytes: bytes + Buffer.byteLength(topic),
        isCurrent: currentReceipt,
        // Executed vehicle attempts publish rollback outcomes synchronously.
        // This rejection handler only supplies a missing pre-execution failure;
        // it cannot overwrite a later retry of the same quarantined receipt.
        onFailure: error => {
          if (error?.committed !== true && currentReceipt() && !vehicleReceipt?.attempt)
            for (const key of keys) receptionOutcome(key, sequence, false);
          if (key !== null && error?.committed !== true && storageFailureCode(error)) {
            for (const key of keys) {
              const outcome = channel.receptionOutcomes.get(key);
              if (outcome?.sequence === sequence && !outcome.successful) outcome.recordingFailed = true;
            }
            try { store.writeHealth?.failure?.(error, { context: 'mqtt-input',
              outcome: vehicleReceipt?.deferred ? 'save-failed' : 'not-retained-for-retry' }); }
            catch { /* Diagnostic failure cannot alter received input admission. */ }
          }
        },
      }).finally(() => { if (key !== null) channel.recordingPending--; release(); resumePublications(); });
      // An ordinary synchronous accepted report has already cleared its receipt
      // here. Only a real admission gap cancels selected work, so healthy traffic
      // cannot perpetually restart a slow native preflight.
      if (vehicleReceipt && !wasUnavailable && (channel.pendingVehicleReceipts.has(sequence) || vehicleReceipt.deferred))
        engine.charging?.vehicleAdmissionChanged?.(source);
    });
    channel.startIfConnected = () => { if (client.connected) connectedHandler(); };
  }
  const maintenance = h66 ? setInterval(() => {
    if (!primary.connected || stopped) return;
    requestSnapshot().catch(() => report('mqtt-snapshot-request-failed'));
    h66.reconcile({ now: engine.clock() }).catch(() => {});
  }, intervalMs) : null;
  maintenance?.unref?.();
  const shellyMaintenance = shelly ? setInterval(() => {
    if (stopped) return;
    shelly.tickDoors(engine.clock());
    write(() => shelly.tick(engine.clock()));
  }, 5000) : null;
  shellyMaintenance?.unref?.();
  // The adapter owns its 30-second poll deadline. Check it more often so
  // ordinary timer jitter cannot postpone a due poll for another full period.
  // Reconnecting discards the unsaved reading with everything else received on
  // the old connection. Every device then has to report again before it is used.
  const recoverAdmission = channel => {
    if (stopped || stopping || !channel.connected || !(channel.receptionFailed || channel.admissionFailed)) {
      channel.admissionFailedSince = null; return;
    }
    const now = monotonicClock();
    channel.admissionFailedSince ??= now;
    if (now - channel.admissionFailedSince < ADMISSION_RECOVERY_MS || !canControl() || channel.pendingPublications.size
      || channel.admissionRecoveredAt !== null && now - channel.admissionRecoveredAt < ADMISSION_RECOVERY_INTERVAL_MS
      || [...channels.values()].some(row => row.recordingPending > 0) || !(store.canDispatch?.() ?? true)) return;
    channel.admissionRecoveredAt = now; channel.admissionFailedSince = null;
    report('mqtt-admission-reconnect');
    channel.client.stream?.destroy?.();
  };
  const floorMaintenance = setInterval(() => {
    for (const channel of channels.values()) recoverAdmission(channel);
    if (!stopped && !stopping) floorOverride.tick(engine.clock()).catch(() => report('mqtt-floor-unavailable'));
  }, 5000);
  floorMaintenance.unref?.();
  for (const channel of channels.values()) channel.startIfConnected();
  const brokerStatus = () => Object.fromEntries([...channels].map(([id, channel]) => [id, { connected: channel.connected,
    ready: channel.ready && (id !== 'primary' || !evse || evse.snapshot().mqtt.subscriptionStatus === 'subscribed') }]));
  if (equipment) equipment.brokerStatus = brokerStatus;
  return { h66, garage, floorOverride, equipment, ready, revoke: () => {
    commandEvidenceRevoked = true;
    for (const channel of channels.values()) {
      channel.gate.revoke();
      // Storage-waiting commands have not reached the MQTT.js gate yet.
      for (const finish of [...channel.pendingPublications]) finish(new Error('MQTT authority revoked'));
    }
  },
    status: () => ({ ...(h66?.status() ?? { connected: primary.connected, writesEnabled: false }), brokers: brokerStatus(), lastSnapshotRequestedAt, lastGatewayStatusAt }),
    ...(h66 ? { setPhase: args => h66.setPhase(args), writeSettings: (...args) => h66.writeSettings(...args),
      restore: args => h66.restore(args), test: args => h66.test(args), requestSnapshot } : {}),
    close: async ({ restore = true } = {}) => {
      if (stopped || stopping) return;
      h66?.beginShutdown({ restore });
      const reportRestoration = type => report(type, undefined,
        AbortSignal.any([cancellation.signal, AbortSignal.timeout(5000)]));
      // Native power confirmation still needs the normal message handler and
      // publication authority. Finish restoration and its diagnostic saves
      // before disabling reception or aborting acquisition write admission.
      if (restore && canControl() && equipment) {
        try {
          const result = await equipment.restoreCaravanProbes({ resume: false });
          if (result.restorationPending) await reportRestoration('caravan-shutdown-restoration-pending');
        } catch { await reportRestoration('caravan-shutdown-restoration-pending'); }
      }
      if (restore && canControl()) await floorOverride.release({ reason: 'application-shutdown', now: engine.clock() }).catch(() => reportRestoration('floor-shutdown-restoration-pending'));
      if (restore && canControl() && h66 && primary.connected && settings.writeEnabled === true) {
        try { await h66.restore({ now: engine.clock(), reason: 'application-shutdown' }); }
        catch { await reportRestoration('h66-shutdown-restoration-pending'); }
      }
      // Freeze pending readiness evidence before cancellation clears the queue.
      const readinessClosed = primary.readinessWaiters.size
        ? readinessFailure(new Error('MQTT closed'), 'primary-subscriptions', 'closed') : null;
      // An orderly stop is a broker disconnection for recorded evidence. Without
      // these transitions the last H66 or garage report would stay covered until
      // its freshness deadline although nothing can observe a change. They are
      // queued before reception stops and keep only the authority requirement, so
      // no later receipt can reopen coverage and acquisition cancellation cannot
      // discard them while earlier saves are still queued. Like other orderly
      // shutdown saves they wait for blocked storage only briefly; revocation
      // keeps its immediate close and records none.
      const boundary = { isCurrent: () => canControl(), signal: AbortSignal.timeout(5000) }, transportBoundaries = [];
      if (restore && primary.connected) {
        if (h66Signals.length && !disconnectedRecorded) {
          transportBoundaries.push(markUnavailable(h66Signals, ['mqtt-disconnected'], boundary));
          disconnectedRecorded = true;
        }
        garage?.withdraw('mqtt-disconnected', observation => transportBoundaries.push(write(() => engine.ingest(observation), boundary)));
      }
      stopping = true;
      cancellation.abort();
      for (const channel of channels.values()) {
        channel.generation++; channel.vehicleSubscriptions.clear(); channel.equipmentSubscriptionBuffer = null; channel.teslaSubscriptionBuffer = null;
        for (const finish of [...channel.pendingSubscriptions, ...channel.readinessWaiters])
          finish(channel === primary && readinessClosed ? readinessClosed : new Error('MQTT closed'));
      }
      clearInterval(maintenance);
      clearInterval(shellyMaintenance);
      clearInterval(floorMaintenance);
      await floorOverride.close({ restore: false });
      // Physical release duties still guard heating while MQTT is unavailable.
      const floorUnavailable = createFloorOverride({ store, settings: config.floorPreheat });
      if (engine.floorOverride === floorOverride) engine.floorOverride = floorUnavailable;
      if (engine.executor?.floorOverride === floorOverride) engine.executor.floorOverride = floorUnavailable;
      await garage?.close();
      await garageSender?.close();
      if (garage) engine.garage?.setAdapter?.(null);
      // Door contacts save through their own queue; keep their stop transitions.
      if (shelly) transportBoundaries.push(shelly.close({ settle: restore && canControl() }));
      if (engine.equipment === equipment) engine.equipment = null;
      evse?.close();
      teslamate?.close();
      chargingTesla?.setConnected(false);
      if (engine.charging) {
        engine.charging.setMqttStatus({ connected: false, subscribed: false, reason: 'mqtt-disconnected' });
      }
      if (engine.teslamate === teslamate) engine.teslamate = null;
      stopped = true;
      unsubscribeStorage?.();
      for (const channel of channels.values()) {
        channel.gate.revoke(); channel.connected = false; channel.ready = false;
        for (const finish of [...channel.pendingPublications]) finish(new Error('MQTT closed'));
      }
      await h66?.close();
      await Promise.all(transportBoundaries);
      await Promise.all([...channels.values()].map(({ client }) => new Promise(resolve => {
        const timer = setTimeout(() => { try { client.stream?.destroy(); } catch {} resolve(); }, 1000);
        try { client.end(true, {}, () => { clearTimeout(timer); resolve(); }); }
        catch { clearTimeout(timer); resolve(); }
      })));
    } };
}
