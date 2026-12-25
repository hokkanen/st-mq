import { runtimeLog } from '../app/runtime-log.js';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { mkdir } from 'node:fs/promises';
import { configurationSource } from '../app/config.js';
import { inheritConfigurationSnapshot } from '../app/configuration-preview.js';
import { startReplica } from '../app/replica.js';
import { configurePublicationRoots, durableJson, ownedDirectory } from '../replication/publication.js';
import { databaseCheckpoint } from '../replication/incremental.js';
import { peerOperation } from '../replication/coalesced.js';
import { adoptJournalDatabase, checkpointMetadata } from '../replication/journal-publication.js';
import { databaseErrorDetails } from '../storage/database-errors.js';
import { createDerivedCacheAnchorOwner } from '../storage/derived-cache-anchor.js';
import { backupDirectory } from '../storage/backup-directory.js';
import { requireLocalBroker } from './config.js';
import { PairManager, startupFailureDiagnostic } from './manager.js';
import { publicPairError } from './peer.js';
import { ocppHandoverHooks } from './ocpp.js';
import { MqttFrontend } from './mqtt-frontend.js';
import { createMqttSourceContext } from './mqtt-source-context.js';
import { NODE_PATTERN, pairError } from './state.js';
import { archiveRoot, createResetArchive, resumeResetArchive, selectResetDatabase, createLocalReset, resumeLocalReset, finishLocalReset } from './reset-storage.js';
import { resetRestorationStatus } from './reset-safety.js';

const ACTIONS = new Set(['check-recovery', 'recover', 'handover', 'promote', 'rejoin', 'reset']);
const RESET_ERRORS = new Set(['pair_reset_storage_failed', 'pair_reset_unsafe_storage',
  'pair_reset_history_unavailable', 'pair_reset_restoration_required', 'pair_reset_failed']);
const requestError = message => Object.assign(new Error(message), { statusCode: 409, publicMessage: message });
const RESET_STAGES = new Set(['stop-control', 'release-address', 'close-manager', 'check-restoration',
  'prepare-archive', 'archive', 'reset-peer', 'reset-state', 'start-manager']);

/** Shutdown aggregates can hide the failing subsystem. Keep their bounded leaf
 * diagnostics under the same privacy rules as activation failures. */
export function resetFailureDiagnostic(error, stage) {
  const failures = [], seen = new Set();
  const visit = (value, depth) => {
    if (failures.length >= 8 || seen.size >= 32 || seen.has(value)) return;
    seen.add(value);
    if (depth < 4 && Array.isArray(value?.errors) && value.errors.length) {
      for (const child of value.errors.slice(0, 8)) visit(child, depth + 1);
    } else {
      const { reason, location } = startupFailureDiagnostic(value, value?.code ?? 'runtime_failed');
      failures.push({ reason: RESET_ERRORS.has(value?.code) ? value.code : reason,
        ...(location ? { location } : {}) });
    }
  };
  visit(error, 0);
  return { event: 'paired-reset-failed', stage: RESET_STAGES.has(stage) ? stage : 'unknown', failures };
}

async function prepareAddonVipPolicy(config) {
  if (!config.addon || config.pair.vip.socketPath) return;
  await mkdir('/etc/st-mq-vip', { recursive: true, mode: 0o700 });
  const { interface: networkInterface, address, prefixLength } = config.pair.vip;
  await durableJson('/etc/st-mq-vip/policy.json', { interface: networkInterface, address, prefixLength });
}

/** One machine-local supervisor owns runtime replacement and all command gates. */
export async function startPaired({ config, readConfig, clock = Date.now, providerOptions, mqttOptions,
  startRuntime, installSignalHandlers = true, managerFactory = options => new PairManager(options),
  validateBroker = requireLocalBroker, recoveryModule = () => import('../recovery/service.js'),
  frontendFactory = options => new MqttFrontend(options),
  sourceContextFactory = createMqttSourceContext,
  managerOptions = {}, prepareVipPolicy = prepareAddonVipPolicy, checkpointSource = databaseCheckpoint,
  resetStorage = { createResetArchive, resumeResetArchive, selectResetDatabase, createLocalReset, resumeLocalReset, finishLocalReset },
  reportResetFailure = diagnostic => runtimeLog.error(diagnostic) } = {}) {
  let runtime = null, manager, closed = false, latestOperation = null;
  let primaryPath = config.dbPath;
  let closing = null;
  let resetPending = null, resetWebAccess = null;
  const resetSession = randomUUID();
  const startupAbort = new AbortController();
  let finishStartup;
  const startupSettled = new Promise(resolve => { finishStartup = resolve; });
  const requireOpen = () => { if (closing) throw requestError('This computer is shutting down.'); };
  let runtimeStarting = null, runtimeStopping = null, controllerToken = null;
  let replicaAbort = null;
  let initialMasterSeedAllowed = false;
  const mqttSources = sourceContextFactory({ configuration: () => manager?.canControl() && runtime?.engine?.config?.connections
    ? runtime.engine.config : config, directory: config.pair.directory });
  const frontend = frontendFactory({ connection: config.connections.mqtt, vip: config.pair.vip,
    onFailure: () => {
      hooks.revokeControl();
      if (!closed && !closing && manager?.canControl()) return manager.demote('mqtt_frontend_unavailable');
    } });
  const operations = new Map(), handlers = new Map();
  const runtimeConfiguration = next => inheritConfigurationSnapshot(next, { ...next, role: 'master', dbPath: primaryPath });
  function localActionStatus({ nodeId, requestId }) {
    const accepted = operations.get(requestId);
    if (nodeId !== manager.state?.value?.nodeId && accepted?.nodeId !== nodeId && manager.state?.value?.resetReceipt?.originalNodeId !== nodeId && manager.state?.value?.reset?.originalNodeId !== nodeId)
      throw requestError('This request belongs to another computer.');
    const durable = manager.state.value.actions.find(item => item.requestId === requestId);
    const operation = accepted ?? durable;
    const reset = manager.state.value.resetReceipt, interrupted = manager.state.value.reset;
    const errorCode = operation?.errorCode ?? operation?.error;
    const finishedAt = reset?.requestId === requestId ? reset.completedAt
      : durable?.finishedAt ?? operation?.finishedAt;
    return { nodeId, requestId, state: operation?.state ?? (reset?.requestId === requestId ? 'complete' : interrupted?.requestId === requestId ? 'error' : 'unknown'),
      ...((operation?.state === 'complete' || reset?.requestId === requestId) && Number.isFinite(finishedAt) ? { finishedAt } : {}),
      ...(operation ? { action: operation.action ?? operation.name,
        ...(operation.state === 'error' ? { errorCode: RESET_ERRORS.has(errorCode) ? errorCode : publicPairError({ code: errorCode }) } : {}) } : {}),
      ...(reset?.requestId === requestId ? { action: 'reset' } : !operation && interrupted?.requestId === requestId
        ? { action: 'reset', errorCode: 'pair_reset_failed' } : {}) };
  }
  function resetStatus() {
    const state = manager.state?.value;
    const token = createHash('sha256').update(JSON.stringify([resetSession, state?.nodeId, state?.epoch, state?.role,
      state?.accepted?.generation, state?.transition, state?.recovery?.releaseOperation?.requestId,
      state?.reset, state?.resetReceipt?.requestId])).digest('hex');
    return { token, archiveDirectory: archiveRoot(config), pendingMode: state?.reset?.mode ?? null, pendingBackup: state?.reset?.backup ?? null, pendingRequestId: state?.reset?.requestId ?? null,
      keepBlockedReason: manager.state?.invalid ? 'invalid_pair_state' : null,
      blockedReason: manager.busy || manager.stopping || runtime?.historyRecovery?.working() || closed || closing || resetPending ? 'busy' : null,
      lastResult: state?.resetReceipt ?? null };
  }
  const context = {
    canControl: () => !closed && Boolean(manager?.canControl()),
    recovering: () => Boolean(runtime?.historyRecovery?.busy()),
    cacheIdentity: () => manager?.state?.invalid ? null : manager?.state?.value?.nodeId ?? null,
    derivedCacheAnchor: (body,{signal}={}) => closed || closing ? Promise.reject(pairError('peer_unavailable'))
      : manager.peer.request('derived-cache-anchor',body,{timeoutMs:10_000,signal}),
    configurationSource: configurationSource(config), runtimeConfiguration,
    // Certificate ownership is node-local installation state. These messages
    // reuse the authenticated-encrypted peer channel without entering database
    // replication, control ownership or the handover readiness gate.
    webCertificates: {
      configuration: () => ({ pairId: config.pair.pairId, vipAddress: config.pair.vip.address,
        localId: manager?.state?.invalid ? null : manager?.state?.value?.nodeId ?? null,
        peerId: manager?.peerState?.nodeId ?? null }),
      request: (operation, body = {}) => {
        if (!['status', 'receive', 'get'].includes(operation) || closed || closing)
          return Promise.reject(pairError('peer_unavailable'));
        return manager.peer.request(`https-${operation}`, body, { timeoutMs: 10_000 });
      },
    },
    webSessions: {
      request: body => closed || closing ? Promise.reject(pairError('peer_unavailable'))
        : manager.peer.request('web-session', body, { timeoutMs: 10_000 }),
    },
    status: () => {
      const status = manager.status(), reset = resetStatus();
      const historyBusy = Boolean(runtime?.historyRecovery?.working()), job = runtime?.historyRecovery?.currentJob();
      return { ...status, mqttFrontend: frontend.status(), busy: status.busy || historyBusy,
        actions: { ...Object.fromEntries(Object.entries(status.actions ?? {}).map(([key, allowed]) => [key, allowed && !historyBusy])),
          reset: !reset.blockedReason }, reset,
        ...(latestOperation ? { uiOperation: { ...latestOperation,
          ...(job?.requestId === latestOperation.id && job.progress ? { progress: job.progress } : {}) } } : {}) };
    },
    async actionStatus(input) {
      if (!input || Object.keys(input).some(key => !['nodeId', 'requestId'].includes(key))
        || !NODE_PATTERN.test(input.nodeId ?? '') || !NODE_PATTERN.test(input.requestId ?? ''))
        throw requestError('Choose an operation and its original computer.');
      if (input.nodeId === manager.state?.value?.nodeId || operations.get(input.requestId)?.nodeId === input.nodeId
        || [manager.state?.value?.resetReceipt, manager.state?.value?.reset].some(value => value?.requestId === input.requestId && value.originalNodeId === input.nodeId))
        return localActionStatus(input);
      if (closed || closing) throw requestError('This computer is reconnecting.');
      return manager.peer.request('action-status', input, { timeoutMs: 5000 });
    },
    requestAction(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some(key => !['action', 'nodeId', 'requestId', 'confirmed', 'previewId', 'discardUnrecovered',
          'mode', 'resetToken', 'restorationConfirmed', 'backup', 'discardConfirmed', 'verifyWithFullSnapshot'].includes(key))
        || ('verifyWithFullSnapshot' in input && (typeof input.verifyWithFullSnapshot !== 'boolean' || input.action === 'reset'))
        || (input.action !== 'reset' && ['mode', 'resetToken', 'restorationConfirmed', 'backup', 'discardConfirmed'].some(key => key in input))
        || (input.action === 'reset' && (!['keep', 'fresh'].includes(input.mode)
          || typeof input.resetToken !== 'string' || !/^[a-f0-9]{64}$/.test(input.resetToken)
          || ['previewId', 'discardUnrecovered'].some(key => key in input)
          || (input.mode === 'fresh' ? typeof input.backup !== 'boolean' || (input.backup === false && input.discardConfirmed !== true)
            || (input.backup === true && 'discardConfirmed' in input) : ['backup', 'discardConfirmed'].some(key => key in input))
          || ('restorationConfirmed' in input && input.restorationConfirmed !== true)))
        || ('discardUnrecovered' in input && (input.action !== 'rejoin' || input.discardUnrecovered !== true))
        || !ACTIONS.has(input.action) || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(input.requestId ?? ''))
        throw requestError('Choose a paired action with a unique request ID.');
      if (input.action !== 'check-recovery' && input.confirmed !== true)
        throw requestError('Confirm this paired action before continuing.');
      if (input.action === 'reset' && input.mode === 'fresh' && input.restorationConfirmed !== true)
        throw requestError('Confirm that temporary equipment changes have been resolved before starting fresh.');
      const previous = operations.get(input.requestId);
      if (previous && !(['rejoin', 'reset'].includes(previous.action) && previous.action === input.action && previous.state === 'error')) {
        if (previous.nodeId !== input.nodeId || previous.action !== input.action || previous.mode !== input.mode || previous.backup !== input.backup)
          throw requestError('This request ID belongs to another action or computer.');
        latestOperation = previous;
        return context.status();
      }
      if (!NODE_PATTERN.test(input.nodeId ?? '') || input.nodeId !== manager.state?.value?.nodeId
        && !(manager.state?.value?.resetReceipt?.requestId === input.requestId && manager.state.value.resetReceipt.originalNodeId === input.nodeId))
        throw requestError('The computer changed. Review its role before starting a new operation.');
      const receipt = manager.state?.value?.resetReceipt;
      if (receipt?.requestId === input.requestId) {
        if (input.action !== 'reset' || input.mode !== receipt.mode || (input.mode === 'fresh' && input.backup !== receipt.backup)) throw requestError('This request ID belongs to another action.');
        latestOperation = { id: input.requestId, action: 'reset', mode: receipt.mode, state: 'complete',
          finishedAt: receipt.completedAt, result: receipt };
        return context.status();
      }
      if (closed) throw requestError('This paired computer has stopped. Reconnect to a running computer before continuing.');
      if (closing) throw requestError('This paired computer is shutting down. Wait for it to reconnect before continuing.');
      if (context.recovering() || [...operations.values()].some(value => value.state === 'running'))
        throw requestError('A paired operation is already running.');
      if (input.action === 'reset') assertReset(input);
      const operation = { id: input.requestId, nodeId: input.nodeId, action: input.action, ...(input.mode ? { mode: input.mode } : {}), ...(input.action === 'reset' && input.mode === 'fresh' ? { backup: input.backup } : {}), state: 'running', startedAt: clock() };
      operations.set(input.requestId, operation); latestOperation = operation;
      // Let the acceptance response leave the current listener before a handover
      // closes that listener and reopens the read-only view on the same port.
      setImmediate(() => {
        const done = Promise.resolve().then(() => input.action === 'reset' ? resetPairing(input) : manager.action(input.action, input));
        void done.then(result => {
          operation.state = result?.ok === false ? 'error' : 'complete'; operation.finishedAt = clock();
          if (input.action === 'reset') operation.result = result;
          if (result?.ok === false) operation.error = 'This operation did not complete. Review the current state before starting another action.';
        }, error => {
          operation.state = 'error'; operation.finishedAt = clock();
          operation.errorCode = input.action === 'reset' ? RESET_ERRORS.has(error?.code) ? error.code : 'pair_reset_failed'
            : publicPairError(error);
          operation.error = error?.publicMessage ?? 'The paired operation did not complete. Check its status and retry when ready.';
        }).finally(() => {
          while (operations.size > 64) {
            const oldest = operations.keys().next().value;
            if (operations.get(oldest).state === 'running') break;
            operations.delete(oldest);
          }
        });
      });
      return context.status();
    },
  };
  const hooks = {
    actionStatus: localActionStatus,
    webSession: body => {
      if (!manager.canControl() || !runtime?.webAccess?.sessions) throw pairError('not_master');
      return runtime.webAccess.sessions.perform(body);
    },
    dbPath: () => runtime?.store?.path ?? primaryPath,
    webCertificateStatus: () => ({ nodeId: manager?.state?.value?.nodeId ?? null,
      ...(runtime?.webAccess?.httpsManager?.pairStatus?.() ?? { enabled: false, ready: false }) }),
    webCertificateGet: () => {
      const web = runtime?.webAccess?.httpsManager;
      if (!web) throw pairError('peer_busy');
      return web.exportCertificate();
    },
    webCertificateReceive: body => {
      const web = runtime?.webAccess?.httpsManager;
      if (!web) throw pairError('peer_busy');
      return web.acceptCertificate(body);
    },
    admitStorageWrite: () => runtime?.store && !runtime.store.readOnly ? runtime.store.runWrite(() => {}) : undefined,
    derivedCacheAnchor: body => {
      if(!body || typeof body!=='object' || Array.isArray(body)
        || Object.keys(body).sort().join(',')!=='cacheId,purpose,request') throw pairError('peer_protocol_failed');
      const active=runtime,owner=manager,token=controllerToken;
      const current=()=>!closed&&!closing&&manager===owner&&!owner.stopping&&owner.canControl()
        && runtime===active && active?.store && !active.store.readOnly && !token?.revoked;
      if(!current()) throw pairError('not_master');
      return createDerivedCacheAnchorOwner({store:active.store,cacheId:body.cacheId,purpose:body.purpose,isCurrent:current})(body.request);
    },
    runStorageTask: operation => runtime?.store ? runtime.store.runStorageTask(operation) : operation(),
    managedCheckpoints: () => Boolean(runtime?.store?.walMaintenance),
    async writeLineage({ dbPath, value }) {
      const owner = manager, active = runtime, token = controllerToken;
      const current = () => manager === owner && !closed && !closing && !owner.closed && !owner.stopping
        && owner.state.value.role === 'master' && owner.state.value.epoch === value.epoch
        && owner.state.value.activeDbPath === dbPath;
      if (!current()) throw pairError('authority_changed');
      if (active?.store && !active.store.readOnly && active.store.path === dbPath) {
        const isCurrent = () => current() && runtime === active && controllerToken === token
          && !token?.revoked && owner.canControl();
        if (!isCurrent()) throw pairError('authority_changed');
        return active.store.runWrite(() => active.store.db.prepare(`INSERT INTO state(key,value,updated_at)
          VALUES('pairing-lineage',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
          .run(JSON.stringify(value), clock()), { signal: owner.abort?.signal ?? startupAbort.signal, isCurrent });
      }
      // Handover needs one final stamp after closing its controller and releasing
      // command transport. Its retained master claim still owns that database.
      const handoverToken = owner.state.value.transition?.token;
      const released = () => current() && runtime === null && owner.controlReleased === true
        && owner.state.value.transition?.kind === 'handover' && owner.state.value.transition.phase === 'stopping'
        && owner.state.value.transition.token === handoverToken;
      if (!released()) throw pairError('peer_busy');
      const cancellation = new AbortController();
      const guard = setInterval(() => { if (!released()) cancellation.abort(pairError('authority_changed')); }, 10);
      try {
        const result = await peerOperation('lineage', { dbPath, value, at: clock(),
          signal: AbortSignal.any([owner.abort.signal, cancellation.signal]) });
        if (!released()) throw pairError('authority_changed');
        return result;
      } finally { clearInterval(guard); }
    },
    ...ocppHandoverHooks({ configuration: () => context.canControl() && runtime?.engine?.config?.connections
      ? runtime.engine.config : config, store: () => runtime?.store }),
    revokeControl() {
      if (controllerToken) controllerToken.revoked = true;
      runtime?.revokeControl?.();
      void frontend.stop().catch(() => {});
    },
    stopTransport: () => frontend.stop(),
    mqttHandoverRequirements: () => ({ ...frontend.handoverRequirements(), sources: mqttSources.requirements(runtime?.store) }),
    async prepareMqttHandover({ requirements, token }) {
      const { sources, ...transport } = requirements ?? {};
      if (!isDeepStrictEqual(transport, frontend.handoverRequirements())) throw pairError('mqtt_handover_not_ready');
      await mqttSources.prepare({ requirements: sources, token });
    },
    verifyMqttHandover: ({ dbPath, requirements, token }) => mqttSources.verify({ dbPath, requirements: requirements?.sources, token }),
    authorizeMqttHandover: ({ dbPath, requirements, token }) => mqttSources.authorize({ dbPath, requirements: requirements?.sources, token }),
    authorizeMqttPromotion: ({ dbPath }) => initialMasterSeedAllowed ? undefined : mqttSources.authorizePromotion({ dbPath }),
    async preparePrimary() {
      await validateBroker(config.connections.mqtt, { addon: config.addon, vipAddress: config.pair.vip.address });
      await frontend.prepare();
    },
    async stopControl({ restore = false } = {}) {
      if (!restore) hooks.revokeControl();
      const previous = runtime; runtime = null;
      const token = controllerToken;
      if (token && (!previous || !restore)) token.revoked = true;
      replicaAbort?.abort();
      if (previous) {
        const earlier = runtimeStopping;
        const stopping = runtimeStopping = (async () => {
          await earlier?.catch(() => {});
          try {
            await previous.historyRecovery?.close();
            await previous.close({ restore, preserveWebAccess: previous.webAccess === resetWebAccess && Boolean(resetWebAccess) });
          } finally {
            if (token) token.revoked = true;
            await frontend.stop();
          }
        })();
        try { await stopping; }
        finally { if (runtimeStopping === stopping) runtimeStopping = null; }
      } else {
        // A competing claim may revoke an already-running graceful close.
        // Join it before acknowledging that OCPP and all providers stopped.
        await runtimeStopping;
        await frontend.stop();
      }
      await runtimeStarting?.catch(() => {});
    },
    async closeReplica() { const previous = runtime; runtime = null; await previous?.close(); },
    async startPrimary({ dbPath, onWriting } = {}) {
      if (closed || closing) throw requestError('This computer is shutting down.');
      primaryPath = dbPath ?? primaryPath;
      if (runtime) await hooks.stopControl({ restore: false });
      if (closed || closing) throw requestError('This computer is shutting down.');
      // Latch before onWriting consumes the genuinely fresh bootstrap marker.
      // Accepted/restored replicas must bring a verified current source seed.
      const local = manager.state?.value;
      let allowSourceSeed = initialMasterSeedAllowed || local?.bootstrapPending === true && !local.accepted && !local.everWritten;
      await onWriting?.();
      if (closed || closing) throw requestError('This computer is shutting down.');
      if (!context.canControl()) throw requestError('Controller authority changed before startup.');
      const token = controllerToken = { revoked: false };
      runtimeStarting = startRuntime({ config: runtimeConfiguration(config), readConfig, clock, providerOptions, mqttOptions,
        pairContext: { ...context, canControl: () => !token.revoked && context.canControl(),
          activateMqttSources: async (currentConfig, store) => {
            await mqttSources.activate(currentConfig, store, { allowSeed: allowSourceSeed });
            allowSourceSeed = false;
            initialMasterSeedAllowed = false;
            // Keep the last successfully applied local configuration across a
            // later slave/promotion cycle. Its configured storage path remains
            // distinct from the runtime's selected promoted database copy.
            config = inheritConfigurationSnapshot(currentConfig, { ...currentConfig, role: config.role, dbPath: config.dbPath });
          } }, installSignalHandlers: false,
        historyRecoveryOptions: { recoveryModule, timeoutMs: config.pair.timeoutMs ?? 3_600_000 },
        shutdownSignal: startupAbort.signal })
        .then(async started => {
          if (closed || closing || token.revoked) { await started.close({ restore: false }); throw requestError('This computer is shutting down.'); }
          runtime = started;
          initialMasterSeedAllowed = false;
          await frontend.start();
          if (closed || closing || token.revoked) {
            await frontend.stop();
            throw requestError('This computer is shutting down.');
          }
        });
      try { await runtimeStarting; } finally { runtimeStarting = null; }
    },
    async startReplica({ dbPath, role } = {}) {
      if (closed || closing) return;
      if (runtime) await hooks.stopControl({ restore: false });
      if (closed || closing) return;
      replicaAbort = new AbortController();
      const signal = replicaAbort.signal;
      runtimeStarting = (async () => {
        let directory = config.pair.snapshotDirectory;
        if (manager.state?.invalid || manager.state?.value?.reset) {
          // Partial archives are never interpreted as a new database or replica.
          directory = join(config.pair.directory, 'reset-view');
          await ownedDirectory(directory, '.st-mq-reset-view');
        } else if ((role ?? manager.status().role) === 'protected' && dbPath && existsSync(dbPath)) {
          try {
            directory = join(config.pair.directory, 'protected-view');
            await ownedDirectory(directory, '.st-mq-protected-view');
            configurePublicationRoots(directory, [config.pair.directory, dirname(config.dbPath)]);
            const checkpoint = await checkpointSource({ dbPath, signal });
            const snapshot = await checkpointMetadata({ dbPath, checkpoint, clock });
            if (closed || closing || signal.aborted) return;
            await adoptJournalDatabase({ directory, dbPath, metadata: snapshot, signal });
          } catch (error) {
            if (closed || closing || signal.aborted) return;
            // Protection and its management UI must survive an unreadable
            // donor. Existing verified history remains available for viewing.
            const database = databaseErrorDetails(error);
            if (database && [null, 'runtime_failed', 'snapshot_failed'].includes(manager.error)) {
              manager.error = database.code;
              manager.reportFailure(error, database.code);
              await manager.state.update({ activationError: database.code });
            } else manager.error ??= 'snapshot_failed';
            directory = config.pair.snapshotDirectory;
          }
        }
        if (closed || closing || signal.aborted) return;
        const started = await startReplica({ config: { ...config, role: 'slave', input: 'offline',
          // The read model needs local equipment mappings and defaults. The
          // viewer never constructs acquisition or control from this config.
          h66: { ...config.h66, enabled: false, writeEnabled: false }, settings: { ...config.settings },
          }, snapshotDirectory: directory, clock, pairContext: context, installSignalHandlers: false });
        if (closed || closing || signal.aborted) await started.close(); else runtime = started;
      })();
      try { await runtimeStarting; } finally { runtimeStarting = null; replicaAbort = null; }
    },
    async recoveryPreview({ donorPath, donorJournalPath, requestId, verifyWithFullSnapshot }) {
      if (!context.canControl() || !runtime?.store) throw requestError('Recovery is available on the master computer.');
      return runtime.historyRecovery.checkPath({ donorPath, donorJournalPath, source: { id: 'peer', kind: 'peer', label: 'Paired computer' },
        requestId, verifyWithFullSnapshot });
    },
    async recoveryApply({ donorPath, donorJournalPath, preview, isCurrent, requestId, verifyWithFullSnapshot }) {
      if (!context.canControl() || !runtime?.engine) throw requestError('Recovery is available on the master computer.');
      return runtime.historyRecovery.applyPath({ donorPath, donorJournalPath, preview, isCurrent,
        source: { id: 'peer', kind: 'peer', label: 'Paired computer' }, requestId, verifyWithFullSnapshot });
    },
  };
  const makeManager = state => managerFactory({ config: { ...config.pair,
    snapshotExportDirectory: join(backupDirectory(config), 'pair-exports') }, hooks, clock, ...managerOptions, ...(state ? { state } : {}) });
  manager = makeManager();

  function assertReset(input) {
    const status = resetStatus();
    if (status.blockedReason || manager.demoting) throw requestError('Wait for the current paired operation to finish before resetting.');
    if (input.resetToken !== status.token) throw requestError('Pairing changed while this confirmation was open. Review the reset again.');
    if (status.pendingRequestId && input.requestId !== status.pendingRequestId)
      throw requestError('Retry the interrupted reset with its original request ID.');
    if (status.pendingMode && (input.mode !== status.pendingMode || input.mode === 'fresh' && input.backup !== status.pendingBackup))
      throw requestError('Finish the interrupted reset with its original choice before starting another reset.');
    if (status.keepBlockedReason && input.mode === 'keep')
      throw requestError('The previous pairing state is unreadable. Start fresh archives the configured storage without interpreting that state.');
  }

  async function resetPairing(input) {
    assertReset(input);
    const old = manager;
    old.busy = true;
    old.phase = 'reset';
    resetPending = performReset(old, input);
    try { return await resetPending; }
    finally { resetPending = null; }
  }

  async function performReset(old, input) {
    let original, result, failure, stage = 'stop-control';
    const progress = value => {
      const operation = operations.get(input.requestId);
      if (operation) operation.progress = { ...value, elapsedMs: Math.max(0, clock() - operation.startedAt) };
    };
    const report = error => {
      try { void Promise.resolve(reportResetFailure(resetFailureDiagnostic(error, stage))).catch(() => {}); }
      catch { /* Diagnostics cannot prevent protection or preservation. */ }
    };
    try {
      resetWebAccess = runtime?.webAccess ?? null;
      await resetWebAccess?.beginPairReset();
      progress({ phase: 'reset-stopping' });
      old.prepareShutdown();
      // Retain command authority only for ordinary graceful restoration. It is
      // revoked before archiving, and a completed close alone is not proof that
      // every physical obligation has been resolved.
      await hooks.stopControl({ restore: old.canControl() });
      old.activeAllowed = false;
      stage = 'release-address';
      await old.vip.release();
      if (old.vip.status().owned !== false) throw requestError('The virtual address could not be released. Pairing was not reset.');
      stage = 'close-manager';
      await old.close({ preserveState: true });
      await old.snapshots.mutations;
      original = structuredClone(old.state.value);
      // Outgoing authenticated login checks remain possible during archival,
      // while this new manager has neither a peer listener nor control authority.
      if (!old.state.invalid) await old.state.update({ role: 'protected', transition: null });
      manager = makeManager(old.state);
      stage = 'check-restoration';
      if (!(original.reset?.archiveDirectory || original.reset?.storagePlan) && input.mode === 'fresh' && original.everWritten) {
        const source = await resetStorage.selectResetDatabase(config, original).catch(error => {
          if (error.code !== 'pair_reset_history_unavailable') throw error;
          return null; // Unknown history remains opaque; explicit equipment-safe confirmation is required above.
        });
        if (resetRestorationStatus(source) === 'pending')
          throw Object.assign(requestError('Temporary equipment changes still require restoration. Keep local history, or resolve them before starting fresh.'),
            { code: 'pair_reset_restoration_required' });
      }
      requireOpen();
      let journal = original.reset;
      if (!journal) {
        journal = { requestId: input.requestId, mode: input.mode, backup: input.mode === 'fresh' && input.backup,
          originalNodeId: original.nodeId, archiveDirectory: null, storagePlan: null };
        // Record consent before any potentially long file inspection. Invalid
        // saved state stays opaque until the backup has preserved its bytes.
        if (!old.state.invalid) await old.state.beginReset(journal);
      }
      if (!journal.archiveDirectory && !journal.storagePlan) {
        stage = 'prepare-archive';
        const backup = journal.backup;
        const plan = backup
          ? await resetStorage.createResetArchive({ config, state: original, mode: input.mode, requestId: input.requestId, clock, onProgress: progress })
          : await resetStorage.createLocalReset({ config, state: original, mode: input.mode, requestId: input.requestId });
        journal = { ...journal,
          archiveDirectory: backup ? plan.archiveDirectory : null, storagePlan: backup ? null : plan.storagePlan };
        await old.state.beginReset(journal);
      }
      stage = 'archive';
      result = journal.backup ? await resetStorage.resumeResetArchive(journal.archiveDirectory,
        { config, requestId: journal.requestId, mode: journal.mode, onProgress: progress })
        : await resetStorage.resumeLocalReset({ config, journal, onProgress: progress });
      if (result.keptDbPath) {
        stage = 'reset-peer';
        let checkpoint;
        try { checkpoint = await databaseCheckpoint({ dbPath: result.keptDbPath }); }
        catch (error) {
          // Opaque unsupported history can remain protected after Keep; it is
          // never converted or edited to make old pairing state readable.
          if (!databaseErrorDetails(error)) throw error;
        }
        if (checkpoint) await peerOperation('accept', { dbPath: result.keptDbPath, checkpoint });
      }
      const unavailable = (result.recoveryBackups ?? []).filter(item => item.status === 'unavailable');
      const receipt = { ...journal, requestId: input.requestId, completedAt: clock(),
        backupCount: (result.recoveryBackups ?? []).filter(item => item.status === 'complete').length,
        unavailableCount: unavailable.length + (result.recoveryBackupUnavailable ? 1 : 0),
        unavailableReasons: [...new Set([...unavailable.map(item => item.reason), result.recoveryBackupUnavailable].filter(Boolean))] };
      stage = 'reset-state';
      progress({ phase: 'reset-finishing' });
      await old.state.resetPairing({ activeDbPath: result.keptDbPath, receipt });
      if (journal.storagePlan) await resetStorage.finishLocalReset({ config, storagePlan: journal.storagePlan }).catch(() => {});
      primaryPath = result.keptDbPath ?? config.dbPath;
      result = receipt;
    } catch (error) {
      failure = error;
      hooks.revokeControl(); old.activeAllowed = false;
      await hooks.stopControl({ restore: false }).catch(() => {});
      await old.vip.release().catch(() => {});
      await old.close({ preserveState: true }).catch(() => {});
      // No failure, including archive I/O or interrupted shutdown, reinstates a
      // former master. The pending journal retains the explicit retry operation.
      await old.state.update({ role: 'protected', reason: old.state.value.reset ? 'pairing_reset_pending' : 'pairing_reset_failed',
        transition: null, activationError: null }).catch(() => {});
      report(error);
    }
    // The same SQLite lock remains held across manager replacement. There is no
    // interval in which another process can adopt these paths during a reset.
    manager = makeManager(old.state);
    initialMasterSeedAllowed = false;
    if (!closing) {
      stage = 'start-manager';
      try {
        await manager.init({ stateOpen: true });
        await resetWebAccess?.close(); resetWebAccess = null;
        await manager.start();
      }
      catch (error) { failure ??= error; report(error); }
    }
    if (failure) throw failure?.publicMessage ? failure
      : requestError(input.mode === 'fresh' && input.backup === false
        ? 'Pairing reset did not complete. Some active history may already have been discarded. Remaining storage is protected. Retry the same reset to finish.'
        : 'Pairing reset did not complete. Local history remains protected. Review the state and retry.');
    return result;
  }

  function close() {
    if (closing) return closing;
    // Manager chooses the appropriate restoring/nonrestoring shutdown while its
    // authority is still available; outer closure follows its gate revocation.
    manager.prepareShutdown?.();
    startupAbort.abort();
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
    closing = (async () => {
      await startupSettled;
      if (resetPending) await resetPending.catch(() => {});
      const errors = [];
      try { await hooks.stopControl({ restore: manager.canControl() }); } catch (error) { errors.push(error); }
      try { await manager.close(); } catch (error) { errors.push(error); }
      try { await resetWebAccess?.close(); } catch (error) { errors.push(error); }
      closed = true;
      runtimeLog.flush();
      runtimeLog[errors.length ? 'error' : 'info']({ event: 'paired-stopped', cleanupFailed: errors.length > 0 });
      if (errors.length) throw new AggregateError(errors, 'Paired cleanup completed with errors.');
    })();
    return closing;
  }
  if (installSignalHandlers) for (const signal of ['SIGTERM', 'SIGINT']) {
    const handler = () => { void close().catch(() => { process.exitCode = 1; }); };
    process.once(signal, handler); handlers.set(signal, handler);
  }
  try {
    await prepareVipPolicy(config);
    requireOpen();
    await manager.init({ allowInvalidState: true });
    initialMasterSeedAllowed = manager.state?.value?.role === 'master' && !manager.state?.value?.transition;
    requireOpen();
    await manager.start();
    requireOpen();
    runtimeLog.info({ event: 'paired-ready', role: manager.status().role, canControl: manager.canControl() });
    finishStartup();
    return { get pair() { return manager; }, get store() { return runtime?.store; }, get engine() { return runtime?.engine; },
      get server() { return runtime?.server ?? resetWebAccess?.server; }, get webAccess() { return runtime?.webAccess ?? resetWebAccess; }, close,
      status: context.status, requestAction: context.requestAction };
  } catch (error) { finishStartup(); try { await close(); } catch (cleanupError) { error.cleanupError = cleanupError; } throw error; }
}
