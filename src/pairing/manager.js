import { runtimeLog } from '../app/runtime-log.js';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { basename, dirname, join, resolve } from 'node:path';
import { lstat, open, realpath, rm, stat } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { acceptsLineage, compareAuthority, extendLineage, NODE_PATTERN, PairState, pairError, validClaim } from './state.js';
import { PairPeer, publicPairError } from './peer.js';
import { createReplicaPublicationGuard, receiveSnapshot, SnapshotRepository, validateSnapshot, verifySnapshot } from './snapshots.js';
import { VirtualIP, VIP_ERRORS } from './vip.js';
import { MQTT_FRONTEND_ERRORS } from './mqtt-frontend.js';
import { createControllerAnnouncements } from './announcements.js';
import { configurePublicationRoots, ownedDirectory, readReplicaPublication, syncDirectory } from '../replication/publication.js';
import { databaseErrorDetails, databaseErrorGuidance } from '../storage/database-errors.js';
import { databaseCheckpoint, JOURNAL_DIGEST, sameCheckpoint, validCheckpoint } from '../replication/incremental.js';
import { PeerTransfers, peerOperation, receivePeerTransfer } from '../replication/coalesced.js';
import { adoptJournalDatabase, acceptPeerPublication, applyPeerPublication, peerPublicationBoundary, checkpointMetadata, publishCheckpointMetadata, recoverJournalPublication } from '../replication/journal-publication.js';
import { acquireReceiverLock } from '../replication/receiver.js';
import { installJournal } from '../storage/journal.js';
import { checkedRecoverySource as checkedSource, emptyRecoverySource } from '../recovery/source-check.js';
import { learningVersion } from '../app/committed-learning.js';
import { mqttStartupDiagnostic } from '../acquisition/startup-diagnostic.js';

const ACTIONS = new Set(['handover', 'promote', 'check-recovery', 'recover', 'rejoin']);
const PEER_OPERATIONS = new Set(['status', 'action-status', 'snapshot', 'checkpoint', 'verify-checkpoint', 'peer-anchor',
  'peer-transfer', 'peer-transfer-chunk', 'peer-ack', 'snapshot-hashes', 'snapshot-chunk',
  'handover-prepare', 'handover-stage', 'handover-activate', 'release', 'derived-cache-anchor']);
const STARTUP_BROKER_ERRORS = new Set(['mqtt_upstream_unavailable', 'mqtt_resolution_failed']);
// Refusals that a peer can still resolve by itself while this computer starts.
const STARTUP_RETRIES = new Set(['peer_busy', 'peer_protocol_failed', 'peer_clock_mismatch', 'stopped']);
const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
// A setup failure before the first write may retry bootstrap. Protection of
// received history must never authorize replacing that history with an empty DB.
const canBootstrap = local => local.bootstrapPending === true && !local.everWritten && !local.accepted
  && (local.role === 'slave' || local.role === 'protected' && ['activation_failed', 'vip_release_failed'].includes(local.reason));
const sameDonor = (left, right) => left && right && left.claim.nodeId === right.claim.nodeId
  && left.claim.epoch === right.claim.epoch && left.claim.role === right.claim.role
  && left.digest === right.digest && left.bytes === right.bytes;
const checkedEmptyDonor = recovery => {
  const preview = recovery?.preview;
  if (!emptyRecoverySource(preview) || !sameCheckpoint(preview.incremental.checkpoint, recovery.metadata?.checkpoint)) return false;
  const { previewId, ...checked } = preview;
  return previewId === learningVersion(checked);
};

// Peer status is observation only. Never copy private diagnostics or use it as
// permission to replace history or acquire equipment control.
const publicSync = sync => ({ state: ['waiting', 'syncing', 'ready', 'error'].includes(sync?.state) ? sync.state : 'waiting',
  sourceAt: Number.isFinite(sync?.sourceAt) && sync.sourceAt > 0 ? sync.sourceAt : null,
  verifiedAt: Number.isFinite(sync?.verifiedAt) && sync.verifiedAt > 0 ? sync.verifiedAt : null,
  bytes: Number.isSafeInteger(sync?.bytes) && sync.bytes >= 0 ? sync.bytes : null,
  ...(sync?.state === 'error' && sync.error ? { error: publicPairError({ code: sync.error }) } : {}) });

/** Exceptions may contain credentials or provider payloads. Report only the
 * closed public code, numeric schema details and a repository source location,
 * never raw error text. */
export function startupFailureDiagnostic(error, code) {
  const database = databaseErrorDetails(error);
  const acquisition = mqttStartupDiagnostic(error);
  if (database && (code === 'runtime_failed' || code === error?.code)) code = database.code;
  const location = typeof error?.stack === 'string' ? error.stack.split('\n').slice(1).flatMap(line => {
    if (!/^\s+at /.test(line)) return [];
    const path = line.match(/(?:\(|\s)(?:file:\/\/)?(\/[^()\n]+\.js:\d+:\d+)\)?$/)?.[1];
    const relative = path?.startsWith(sourceRoot) ? path.slice(sourceRoot.length) : null;
    return relative && /^[a-zA-Z0-9_/-]+\.js:\d+:\d+$/.test(relative) ? [relative] : [];
  })[0] : null;
  return { event: 'paired-startup-failed', reason: publicPairError({ code }),
    ...(database && code === database.code ? {
      ...Object.fromEntries(Object.entries(database).filter(([key]) => key !== 'code')),
      guidance: databaseErrorGuidance(database),
    } : {}),
    ...(location ? { location: `src/${location}` } : {}),
    ...(acquisition ? { acquisition } : {}) };
}

export function peerFailureDiagnostic(error, operation) {
  const { reason, location } = startupFailureDiagnostic(error, error?.code ?? 'runtime_failed');
  return { event: 'paired-peer-request-failed', operation: PEER_OPERATIONS.has(operation) ? operation : 'unknown',
    reason, ...(location ? { location } : {}),
    ...(error?.code === 'ERR_SQLITE_ERROR' && Number.isSafeInteger(error.errcode) && error.errcode >= 0 && error.errcode <= 65535
      ? { sqliteCode: error.errcode } : {}) };
}

/** Bounded shutdown leaves retain source locations without provider messages. */
export function operationFailureDiagnostics(error) {
  const failures = [], seen = new Set();
  const visit = (value, depth) => {
    if (failures.length >= 8 || seen.size >= 32 || seen.has(value)) return;
    seen.add(value);
    if (depth < 4 && Array.isArray(value?.errors) && value.errors.length) {
      for (const child of value.errors.slice(0, 8)) visit(child, depth + 1);
    } else {
      const { reason, location } = startupFailureDiagnostic(value, value?.code ?? 'runtime_failed');
      failures.push({ reason, ...(location ? { location } : {}) });
    }
  };
  visit(error, 0);
  return failures;
}

/** Node-local authority is deliberately never part of the mirrored application DB. */
export class PairManager {
  constructor({ config, hooks = {}, clock = Date.now, vip, peer, state, snapshots, announcements,
    interfaces = networkInterfaces,
    startupInterfaceWait = { timeoutMs: 120_000, retryMs: 2_000 }, startupConfirmationMs = 120_000,
    reportStartupFailure = diagnostic => runtimeLog.error(diagnostic),
    reportPeerFailure = diagnostic => runtimeLog.error(diagnostic),
    reportHandoverFailure = diagnostic => runtimeLog.error(diagnostic) }) {
    this.config = config;
    this.startupInterfaceWait = startupInterfaceWait;
    this.startupConfirmationMs = startupConfirmationMs;
    configurePublicationRoots(config.snapshotDirectory, [config.directory,
      config.databasePath ? dirname(config.databasePath) : null]);
    this.hooks = hooks;
    this.reportStartupFailure = reportStartupFailure;
    this.reportHandoverFailure = reportHandoverFailure;
    this.clock = clock;
    this.state = state ?? new PairState({ ...config, clock });
    this.vip = vip ?? new VirtualIP(config.vip);
    this.interfaces = interfaces;
    this.addressProblem = null;
    this.peer = peer ?? new PairPeer({ ...config, clock, timeoutMs: Math.min(config.timeoutMs ?? 10000, 10000),
      reportHandlerFailure: (error, operation) => reportPeerFailure(peerFailureDiagnostic(error, operation)),
      handler: (operation, body) => this.handlePeer(operation, body) });
    this.snapshots = snapshots ?? new SnapshotRepository({ directory: config.snapshotExportDirectory
      ?? join(config.databasePath ? dirname(config.databasePath) : dirname(config.directory), 'backups', 'pair-exports'), clock });
    this.peerTransfers = new PeerTransfers(join(config.directory, 'peer-exports'));
    this.announcementsFactory = announcements ?? createControllerAnnouncements;
    this.activeAllowed = false;
    this.closed = false;
    this.stopping = false;
    this.busy = false;
    this.phase = null;
    this.error = null;
    this.peerState = { reachable: false, lastSeenAt: null };
    this.peerObservation = 0;
    this.peerReleased = null;
    this.peerPollError = null;
    this.sync = { state: 'waiting', sourceAt: null, verifiedAt: null, lastSuccessAt: null, error: null };
    this.lock = Promise.resolve();
    this.abort = new AbortController();
    this.localActions = new Set();
    this.controlReleased = false;
    this.startupChecking = false;
  }

  async init({ stateOpen = false, allowInvalidState = false } = {}) {
    if (!stateOpen) await this.state.open({ allowInvalid: allowInvalidState });
    // An interrupted explicit reset has no usable publication or authority.
    // Only another confirmed reset may resume its archive operation.
    if (this.state.invalid || this.state.value.reset) return this.status();
    // A captured generation cannot follow a configuration change to another
    // repository. Check its retained artifact before initialization can prune
    // exports or acknowledge any new local pairing state.
    if (this.state.value.release?.preservedSnapshot) await this.preservedReleaseSnapshot();
    await this.snapshots.init();
    await ownedDirectory(this.config.snapshotDirectory, '.st-mq-replica');
    const marker = await open(join(this.config.snapshotDirectory, '.st-mq-paired-receiver'), 'a', 0o600);
    await marker.sync(); await marker.close(); await syncDirectory(this.config.snapshotDirectory);
    // Old standalone publications lack a branch ancestry proof. Existing paired
    // publications must also match the durable accepted record after a restart.
    const publication = await recoverJournalPublication(this.config.snapshotDirectory, { signal: this.abort.signal }).catch(() => false);
    const pending = this.state.value.pendingSnapshot;
    let publicationVerified = false;
    if (this.state.value.role === 'slave' && publication && pending && publication.generation === pending.generation &&
        (publication.digest === pending.digest || publication.digestAlgorithm === JOURNAL_DIGEST && sameCheckpoint(publication.checkpoint,pending.checkpoint)) && acceptsLineage(this.state.value.accepted, pending.claim)) {
      // The checkpoint publication may have committed immediately before a
      // crash, while the separate node-state acknowledgement had not.
      try {
        await verifySnapshot(publication.dbPath, publication, this.abort.signal);
        publicationVerified = true;
        await this.state.update({ pendingSnapshot: null, accepted: { generation: publication.generation,
          digest: publication.digest, checkpoint: publication.checkpoint, epoch: pending.claim.epoch, sequence: pending.sequence, nodeId: pending.claim.nodeId } });
      } catch (error) {
        const database = databaseErrorDetails(error);
        if (database) this.reportFailure(error, database.code);
        this.sync = { ...this.sync, state: 'error', error: publicPairError(error) };
        await this.state.update({ role: 'protected', reason: 'snapshot_verification_failed', bootstrapPending: false,
          ...(database ? { activationError: database.code } : {}) });
      }
    }
    if (this.state.value.role === 'slave' && (publication === false || publication &&
        (!this.state.value.accepted || publication.generation !== this.state.value.accepted.generation))) {
      await this.state.update({ role: 'protected', reason: 'unclassified_local_history', bootstrapPending: false });
    }
    if (this.state.value.role === 'slave' && publication && this.state.value.accepted) {
      try {
        const accepted = this.state.value.accepted;
        if (publication.digest !== accepted.digest || publication.claim?.epoch !== accepted.epoch
          || publication.claim?.nodeId !== accepted.nodeId || publication.sequence !== accepted.sequence) throw pairError('verification_failed');
        if (!publicationVerified) await verifySnapshot(publication.dbPath, publication, this.abort.signal);
        this.sync = { state: 'ready', sourceAt: publication.sourceAt, verifiedAt: publication.verifiedAt,
          bytes: publication.bytes, lastSuccessAt: null, error: null };
      } catch (error) {
        const database = databaseErrorDetails(error);
        if (database) this.reportFailure(error, database.code);
        this.sync = { ...this.sync, state: 'error', error: publicPairError(error) };
        await this.state.update({ role: 'protected', reason: 'snapshot_verification_failed', bootstrapPending: false,
          ...(database ? { activationError: database.code } : {}) });
      }
    }
    if (['checking', 'recovering'].includes(this.state.value.recovery?.state)) {
      await this.state.update({ recovery: { ...this.state.value.recovery, state: 'error', error: 'recovery_interrupted' } });
    }
    if (this.state.value.actions.some(item => item.state === 'running')) {
      await this.state.update(value => ({ actions: value.actions.map(item => item.state === 'running' ?
        { ...item, state: 'error', error: 'action_interrupted', finishedAt: this.clock() } : item) }));
    }
    return this.status();
  }

  async start() {
    const startingEpoch = this.state.value.epoch;
    const previousError = this.state.value.activationError;
    if (previousError) this.error = publicPairError({ code: previousError });
    if (this.state.value.role === 'protected' && databaseErrorDetails({ code: previousError }))
      this.sync = { ...this.sync, state: 'error', error: this.error };
    this.startupChecking = true;
    await this.peer.start();
    try {
      if (this.state.value.role === 'master' && !this.state.value.transition) {
        await this.waitForStartupInterface();
        await this.waitForStartupBroker();
      }
      if (this.state.value.role === 'master' && !this.state.value.transition) await this.checkStartupAuthority();
      this.startupChecking = false;
      if (this.state.value.role === 'master' && !this.state.value.transition) await this.startPrimary();
      else {
        if (this.state.value.role === 'master') await this.state.update({ role: 'protected', reason: 'interrupted_handover' });
        try { await this.releaseTransportAtStartup(); this.controlReleased = true; }
        catch (error) {
          // A broken address helper must not make protected history and setup
          // diagnostics inaccessible. No controller is started on this path.
          this.error = VIP_ERRORS.has(error?.code) ? error.code : 'vip_failed';
          this.reportFailure(error, this.error);
          if (!this.state.invalid) await this.state.update({ role: 'protected', reason: 'vip_release_failed', activationError: this.error });
        }
        await this.startReplica();
      }
    } catch (error) {
      this.startupChecking = false;
      if (this.state.value.epoch === startingEpoch) {
        this.activeAllowed = false;
        this.error = publicPairError(error);
        await this.releaseTransport().catch(() => {});
        if (!this.activationFallbackReady || this.state.value.role !== 'protected') throw error;
      } else if (!this.canControl() && this.state.value.role !== 'protected') throw error;
    }
    this.announcements = this.announcementsFactory(this.config, {
      claim: () => this.canControl() ? this.state.claim() : { ...this.state.claim(), role: this.state.value.role === 'master' ? 'protected' : this.state.value.role },
      onConflict: claim => this.observeClaim(claim), clock: this.clock,
    });
    this.announcements?.start();
    this.schedule(0);
    return this;
  }

  /** A saved master can also start before its LAN interface has an address. Wait
   * before asking the peer, which cannot be reached until then either. A lasting
   * failure continues to the ordinary checks and protection. */
  async waitForStartupInterface() {
    const { interface: name } = this.config.vip;
    if (!name) return;
    const { timeoutMs, retryMs } = this.startupInterfaceWait, deadline = performance.now() + timeoutMs;
    const present = () => {
      try { return Boolean(this.interfaces()[name]?.some(({ address }) => isIPv4(address))); } catch { return true; }
    };
    while (!present() && this.state.value.role === 'master' && !this.stopping && !this.closed && performance.now() < deadline)
      await delay(retryMs, undefined, { signal: this.abort.signal }).catch(() => {});
    await this.demoting;
  }

  /** After a power cut the local broker can also open its listener later than
   * this service. Only that report is retried; startPrimary() repeats the check
   * and protects this computer if the broker is still missing. */
  async waitForStartupBroker() {
    const { timeoutMs, retryMs } = this.startupInterfaceWait, deadline = performance.now() + timeoutMs;
    while (this.state.value.role === 'master' && !this.stopping && !this.closed) {
      try { await this.hooks.preparePrimary?.(); break; }
      catch (error) {
        if (!STARTUP_BROKER_ERRORS.has(error?.code) || performance.now() >= deadline) break;
        await delay(retryMs, undefined, { signal: this.abort.signal }).catch(() => {});
      }
    }
    await this.demoting;
  }

  /** Ask a reachable peer before this saved master activates. One slow or refused
   * reply is retried for a bounded time: the peer may still be starting, stopping
   * its own control or correcting its clock after a power cut. */
  async checkStartupAuthority() {
    const claim = this.state.claim();
    const timeoutMs = Math.min(this.config.timeoutMs ?? 10000, 10000);
    const confirmBy = performance.now() + this.startupConfirmationMs;
    const current = () => this.state.value.role === 'master' && this.state.value.epoch === claim.epoch;
    const request = body => this.peer.request('status', body, { timeoutMs,
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(timeoutMs)]) });
    let identity = null, refused = false, failure = null;
    for (;;) {
      try {
        // Until the first valid reply this asks for identity only. A saved master
        // role does not prove that a reachable peer stopped, so the preferred node
        // then announces its claim and waits for successful fencing before
        // acquiring the address or opening any equipment connection.
        const remote = await request(identity ? { claim } : {});
        if (!validClaim(remote.claim)) throw pairError('invalid_claim');
        if (identity && (remote.claim.nodeId !== identity.nodeId || remote.claim.epoch !== identity.epoch))
          throw pairError('authority_changed');
        if (!current()) { await this.demoting; return; }
        this.recordPeerStatus(remote.claim, remote.sync);
        if (remote.claim.role !== 'master' && remote.controlReleased === true) return;
        if (!identity) {
          if (remote.claim.role === 'master' && (remote.claim.nodeId === claim.nodeId || compareAuthority(claim, remote.claim) < 0)) {
            await this.observeClaim(remote.claim, { confirmed: true });
            return;
          }
          identity = { nodeId: remote.claim.nodeId, epoch: remote.claim.epoch };
          failure = null;
          continue;
        }
        if (remote.claim.role === 'master') throw pairError('authority_changed');
        failure = pairError('timed_out');
      } catch (error) {
        if (this.stopping || this.closed || this.abort.signal.aborted) throw pairError('stopped');
        failure = ['AbortError', 'TimeoutError'].includes(error?.name) ? pairError('timed_out') : error;
        // An ordinary saved master remains independent of an offline slave. A
        // peer observed during this startup, even if its later reply is lost,
        // must explicitly confirm release before this node can activate.
        if (['peer_unavailable', 'timed_out'].includes(failure?.code)) {
          if (!identity && !refused && !this.peerState.reachable) return;
        } else if (STARTUP_RETRIES.has(failure?.code)) refused = true;
        else break;
      }
      if (performance.now() >= confirmBy) break;
      await delay(Math.min(100, timeoutMs), undefined, { signal: this.abort.signal }).catch(() => {});
      if (!current()) { await this.demoting; return; }
    }
    const code = publicPairError(failure);
    this.error = code;
    this.reportFailure(failure, code);
    if (current()) await this.state.update({ role: 'protected', reason: 'startup_authority_unconfirmed', activationError: code });
  }

  canControl() { return !this.closed && this.activeAllowed && this.state.value?.role === 'master'; }

  reportFailure(error, code) {
    try { void Promise.resolve(this.reportStartupFailure(startupFailureDiagnostic(error, code))).catch(() => {}); }
    catch { /* Diagnostic sinks cannot prevent protection or history access. */ }
  }

  serialized(action) {
    const task = this.lock.then(action);
    this.lock = task.catch(() => {});
    return task;
  }

  async releaseTransport() {
    // Removing an address does not close established broker or NAT sessions.
    // Never acknowledge release before all VIP-owned connections have closed.
    await this.hooks.stopTransport?.();
    await this.vip.release();
  }

  /** After a power cut the service can start before the LAN interface exists.
   * Only that specific report is retried, for a bounded time; release must
   * still succeed, and any other or lasting failure keeps the computer protected. */
  async releaseTransportAtStartup() {
    const { timeoutMs, retryMs } = this.startupInterfaceWait;
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      try { return await this.releaseTransport(); }
      catch (error) {
        if (error?.code !== 'vip_interface_missing' || this.stopping || this.closed || performance.now() >= deadline) throw error;
        await delay(retryMs, undefined, { signal: this.abort.signal }).catch(() => { throw error; });
      }
    }
  }

  async startPrimary() {
    if (this.stopping || this.closed) throw pairError('stopped');
    const activationEpoch = this.state.value.epoch, activationDbPath = this.state.value.activeDbPath;
    const ownsActivation = () => this.state.value.epoch === activationEpoch;
    this.activationFallbackReady = false;
    this.controlReleased = false;
    let code = 'vip_failed';
    try {
      await this.hooks.preparePrimary?.();
      if (this.stopping || this.closed) throw pairError('stopped');
      if (!ownsActivation()) throw pairError('authority_changed');
      await this.vip.acquire();
      if (this.stopping || this.closed) throw pairError('stopped');
      if (!ownsActivation()) throw pairError('authority_changed');
      this.activeAllowed = true;
      code = 'runtime_failed';
      await this.hooks.startPrimary?.({ dbPath: activationDbPath,
        onWriting: async () => {
          if (this.stopping || this.closed || this.state.value.role !== 'master' || !ownsActivation()) throw pairError('stopped');
          await this.state.update(value => {
            if (value.epoch !== activationEpoch || value.role !== 'master') throw pairError('authority_changed');
            return { bootstrapPending: false, everWritten: true };
          });
          if (this.stopping || this.closed || this.state.value.role !== 'master' || !ownsActivation()) throw pairError('stopped');
        } });
      if (!this.canControl() || !ownsActivation()) throw pairError('authority_changed');
      await this.state.update(value => {
        if (value.epoch !== activationEpoch || value.role !== 'master') throw pairError('authority_changed');
        return { bootstrapPending: false, everWritten: true, activationError: null };
      });
      this.error = null;
      this.reportRole('master', true);
    } catch (error) {
      if (!ownsActivation()) throw pairError('authority_changed');
      this.activeAllowed = false;
      this.hooks.revokeControl?.();
      if (code === 'runtime_failed') code = databaseErrorDetails(error)?.code ?? code;
      if (VIP_ERRORS.has(error?.code) || MQTT_FRONTEND_ERRORS.has(error?.code)
        || ['mqtt_local_required', 'mqtt_resolution_failed', 'mqtt_source_context_invalid'].includes(error?.code)) code = error.code;
      let stopped = true;
      try { await this.hooks.stopControl?.({ restore: false }); }
      catch { stopped = false; }
      try { await this.releaseTransport(); }
      catch (releaseError) { code = VIP_ERRORS.has(releaseError?.code) ? releaseError.code : 'vip_release_failed'; }
      if (this.stopping || this.closed) throw pairError('stopped');
      if (!ownsActivation()) throw pairError('authority_changed');
      if (this.demoting) {
        await this.demoting;
        this.activationFallbackReady = true;
        throw pairError(code);
      }
      this.reportFailure(error, code);
      await this.serialized(() => this.state.update(value => {
        if (value.epoch !== activationEpoch) throw pairError('authority_changed');
        return { role: 'protected', reason: 'activation_failed', activationError: code, transition: null, release: null };
      }));
      this.error = code;
      this.controlReleased = stopped && this.vip.status().owned === false && !this.vip.status().error;
      await this.startReplica();
      this.activationFallbackReady = true;
      throw pairError(code);
    }
  }

  async startReplica(publication) {
    if (this.stopping || this.closed) return;
    const local = this.state.value;
    let preserved = null;
    try {
      preserved = local.role === 'protected' ? await this.preservedReleaseSnapshot() : null;
      if (local.role === 'protected' && local.release?.journalRejoin)
        await databaseCheckpoint({ dbPath: await this.journalSource(), signal: this.abort.signal });
    }
    catch (error) {
      // A damaged retained donor must not take the management UI down. Keep
      // its failure visible while viewing only the last verified publication;
      // source checks and release retries still reject the damaged donor.
      const code = publicPairError(error);
      if ([null, 'runtime_failed', 'snapshot_failed'].includes(this.error)) {
        this.error = code;
        await this.state.update({ activationError: code });
      }
      this.sync = { ...this.sync, state: 'error', error: code };
      this.reportFailure(error, code);
    }
    await this.hooks.startReplica?.({ role: local.role, publication,
      dbPath: preserved?.dbPath ?? (local.role === 'protected' && local.everWritten ? local.activeDbPath : undefined) });
    this.reportRole(local.role, this.canControl());
  }

  reportRole(role, canControl) {
    const key = `${role}:${canControl}`;
    if (this.lastReportedRole === key) return;
    this.lastReportedRole = key;
    runtimeLog.info({ event: 'paired-role', role, canControl });
  }

  publicRecovery() {
    const recovery = this.state.value.recovery;
    if (!recovery) return { state: 'idle', preview: null, report: null, error: null };
    return { state: recovery.state, preview: recovery.preview ?? null, report: recovery.report ?? null,
      donorRole: recovery.metadata?.claim?.role ?? null,
      donorBytes: Number.isSafeInteger(recovery.metadata?.bytes) && recovery.metadata.bytes >= 0 ? recovery.metadata.bytes : null,
      error: recovery.error ?? null,
      pendingRelease: recovery.releaseOperation ? { requestId: recovery.releaseOperation.requestId,
        discardUnrecovered: recovery.releaseOperation.skipRecovery,
        ...(recovery.releaseOperation.noRecoveryNeeded === true ? { previewId: recovery.releaseOperation.previewId }
          : recovery.releaseOperation.skipRecovery ? { previewId: recovery.preview?.previewId } : {}),
        verifyWithFullSnapshot: recovery.releaseOperation.verifyWithFullSnapshot === true } : null };
  }

  status() {
    const local = this.state.value;
    if (!local) return { pairId: this.config.pairId, role: 'protected', canControl: false, busy: true, phase: 'initializing', actions: {} };
    const recovery = this.publicRecovery();
    const primary = local.role === 'master' && this.canControl();
    const bootstrapPending = canBootstrap(local);
    const free = !this.busy && !this.closed && !this.stopping && !local.reset && !this.state.invalid;
    const checked = local.recovery?.metadata?.claim;
    const protectedDonor = recovery.donorRole === 'protected' && (!this.peerState.reachable
      || this.peerState.role === 'protected' && this.peerState.nodeId === checked?.nodeId && this.peerState.epoch === checked?.epoch);
    return { ...this.state.claim(), pairId: this.config.pairId, canControl: this.canControl(), busy: this.busy, bootstrapPending,
      phase: this.phase, error: this.error, vip: this.vipStatus(), peer: { ...this.peerState },
      sync: { ...this.sync, error: this.sync.error ?? this.peerPollError },
      recovery, recentActions: local.actions.map(({ requestId, name, state, error, startedAt, finishedAt }) =>
        ({ requestId, name, state, error, startedAt, finishedAt })),
      actions: { handover: free && primary && !recovery.pendingRelease && this.peerState.reachable && this.peerState.role === 'slave',
        promote: free && (['slave', 'protected'].includes(local.role) && (!!local.accepted || bootstrapPending)
          || local.role === 'protected' && local.everWritten && !!local.activeDbPath),
        'check-recovery': free && primary && !recovery.pendingRelease && this.peerState.reachable && this.peerState.role !== 'master',
        recover: free && primary && protectedDonor && this.peerState.reachable
          && !recovery.pendingRelease && recovery.state === 'ready' && checkedSource(recovery.preview)
          && !emptyRecoverySource(recovery.preview),
        rejoin: free && primary && (protectedDonor || Boolean(recovery.pendingRelease))
          && (Boolean(recovery.pendingRelease) || recovery.state === 'complete' || recovery.state === 'ready' && checkedSource(recovery.preview))
          && this.peerState.reachable } };
  }

  schedule(delay) {
    if (this.closed || this.stopping) return;
    this.timer = setTimeout(() => {
      this.polling = this.poll().then(() => this.keepAddress()).finally(() => this.schedule(2000));
    }, delay);
    this.timer.unref();
  }

  async poll() {
    const observation = this.observationGeneration();
    const peerObservation = this.peerObservation;
    try {
      const result = await this.peer.request('status', { claim: this.state.claim(), sync: publicSync(this.sync) }, { signal: this.abort.signal });
      if (observation !== this.observationGeneration() || this.closed || this.stopping) return;
      if (!validClaim(result.claim)) throw pairError('invalid_claim');
      this.peerReleased = result.controlReleased === true;
      if (peerObservation === this.peerObservation) this.recordPeerStatus(result.claim, result.sync);
      if (this.peerState.reachable && validClaim(this.peerState)) await this.observeClaim(this.peerState);
    } catch (error) {
      if (observation !== this.observationGeneration() || peerObservation !== this.peerObservation || this.closed || this.stopping) return;
      this.peerObservation++;
      this.peerState = { ...this.peerState, reachable: false };
      // Status connectivity is independent of the last transfer's result.
      // A fresh peer status clears this without clearing a real sync failure.
      this.peerPollError = publicPairError(error);
    } finally {
      // Both computers may poll together. A newer incoming status supersedes
      // the outgoing reply but must still let a slave schedule synchronization.
      if (!this.closed && !this.stopping && !this.busy && !this.syncTask && this.state.value.role === 'slave'
          && this.peerState.reachable && this.peerState.role === 'master'
          && (!this.nextSyncAt || this.nextSyncAt <= this.clock()))
        this.syncTask = this.synchronize(this.peerState).finally(() => { this.syncTask = null; });
    }
  }

  /** The operating system removes the address when the LAN link drops and does
   * not restore it. Only the authorized master takes it back, never a slave
   * and never while a reachable peer has not confirmed its own release. */
  async keepAddress() {
    const { interface: name, address } = this.config.vip;
    const responsible = () => this.canControl() && !this.stopping && !this.state.value.transition
      && this.vip.status().owned === true;
    const problem = () => {
      let addresses;
      try { addresses = this.interfaces()[name]; } catch { return this.addressProblem; }
      // An interface without a working link and an address is not listed.
      if (!addresses) return 'vip_interface_missing';
      const { error } = this.vip.status();
      if (addresses.some(value => value.address === address) && !error) return null;
      return error && error !== 'vip_interface_missing' ? error : 'vip_failed';
    };
    const report = code => {
      if (code && !this.addressProblem) runtimeLog.warn({ event: 'paired-address-lost', reason: code });
      if (!code && this.addressProblem) runtimeLog.info({ event: 'paired-address-restored' });
      this.addressProblem = code;
    };
    if (!address || !responsible()) { this.addressProblem = null; return; }
    report(problem());
    if (!this.addressProblem || this.addressProblem === 'vip_interface_missing') return;
    // The peer may have been promoted during the outage. Ask again now that
    // the link is back, so a competing claim is settled before acquisition.
    await this.poll();
    if (responsible() && (!this.peerState.reachable || this.peerState.role !== 'master' && this.peerReleased)) {
      try { await this.vip.acquire(); } catch { /* The helper error is reported below and retried. */ }
    }
    if (responsible()) report(problem());
    else this.addressProblem = null;
  }

  /** Acquisition alone does not prove that the address is still assigned. */
  vipStatus() {
    const status = this.vip.status();
    return this.addressProblem ? { ...status, owned: false, ready: false, error: this.addressProblem } : status;
  }

  recordPeerStatus(claim, sync) {
    const sameIdentity = this.peerState.nodeId === claim.nodeId && this.peerState.epoch === claim.epoch && this.peerState.role === claim.role;
    this.peerObservation++;
    this.peerPollError = null;
    this.peerState = { reachable: true, lastSeenAt: this.clock(), ...claim,
      sync: sync === undefined && sameIdentity ? this.peerState.sync : publicSync(sync),
      syncReceivedAt: sync === undefined ? sameIdentity ? this.peerState.syncReceivedAt : null : this.clock() };
  }

  observationGeneration() {
    const local = this.state.value;
    return JSON.stringify([local.role,local.epoch,local.transition?.token,local.transition?.phase,this.activeAllowed]);
  }

  async observeClaim(claim, { confirmed = false } = {}) {
    if (!validClaim(claim)) throw pairError('invalid_claim');
    if (this.closed || claim.role !== 'master' || this.state.value.role !== 'master') return;
    const superseded = this.state.value.supersededPeer;
    if (!confirmed && superseded?.nodeId === claim.nodeId && superseded.epoch === claim.epoch) {
      // A valid, delayed announcement may describe the owner that handed over.
      // Challenge it afresh; silence is neither a conflict nor evidence of fencing.
      const observation = this.observationGeneration();
      try {
        const current = await this.peer.request('status', {}, { signal: this.abort.signal });
        if (observation !== this.observationGeneration()) return;
        if (!validClaim(current.claim)) throw pairError('invalid_claim');
        return this.observeClaim(current.claim, { confirmed: true });
      } catch { return; }
    }
    if (claim.nodeId === this.state.value.nodeId) {
      this.activeAllowed = false;
      return this.demote('duplicate_node_identity');
    }
    if (compareAuthority(this.state.claim(), claim) < 0) {
      // Disable publications synchronously, before filesystem or runtime awaits.
      this.activeAllowed = false;
      this.syncAbort?.abort(pairError('authority_changed'));
      return this.demote('competing_master');
    }
  }

  async demote(reason) {
    if (this.demoting) return this.demoting;
    const task = (async () => {
      this.activeAllowed = false;
      this.controlReleased = false;
      this.hooks.revokeControl?.();
      let persistenceError;
      try {
        await this.serialized(async () => {
          if (this.state.value.role !== 'master') return;
          await this.state.update({ role: 'protected', reason, release: null, transition: null });
        });
      } catch (error) { persistenceError = error; }
      const [stopped] = await Promise.allSettled([this.hooks.stopControl?.({ restore: false })]);
      const [released] = await Promise.allSettled([this.releaseTransport()]);
      if (persistenceError) { this.error = 'invalid_pair_state'; throw persistenceError; }
      const failure = released.status === 'rejected' ? pairError(VIP_ERRORS.has(released.reason?.code) ? released.reason.code : 'vip_release_failed')
        : stopped.status === 'rejected' ? pairError('runtime_failed') : null;
      this.controlReleased = !failure;
      if (failure) {
        this.error = failure.code;
        await this.state.update({ activationError: failure.code });
      }
      if (!this.closed && !this.startupChecking) await this.startReplica();
      if (failure) throw failure;
    })();
    this.demoting = task;
    try { await task; } finally { this.demoting = null; }
  }

  async assertReplica(claim, { allowRelease = false } = {}) {
    const local = this.state.value;
    const released = allowRelease && local.role === 'protected' && local.release?.epoch === claim.epoch;
    if (this.closed || local.role !== 'slave' && !released) throw pairError('protected_history');
    if (!released && !acceptsLineage(local.accepted, claim)) {
      await this.state.update({ role: 'protected', reason: 'lineage_mismatch' });
      throw pairError('lineage_mismatch');
    }
  }

  async synchronize(claim, { force = false } = {}) {
    this.syncAbort = new AbortController();
    const signal = AbortSignal.any([this.abort.signal, this.syncAbort.signal, AbortSignal.timeout(this.config.timeoutMs ?? 3600000)]);
    this.sync = { ...this.sync, state: 'syncing', error: null };
    try {
      await this.assertReplica(claim);
      let metadata = validateSnapshot(await this.peer.request('checkpoint', {}, { signal, timeoutMs: this.config.timeoutMs }));
      if (metadata.claim.role !== 'master' || metadata.claim.epoch !== claim.epoch
        || metadata.claim.nodeId !== claim.nodeId) throw pairError('authority_changed');
      const existing = await readReplicaPublication(this.config.snapshotDirectory);
      // Only an empty receiver needs a full base. A divergent or damaged base
      // is protected; it never silently falls back to replacing local history.
      let result;
      if (!existing) {
        const pending = this.state.value.pendingSnapshot;
        metadata = pending?.digestAlgorithm !== JOURNAL_DIGEST && pending?.claim?.epoch === claim.epoch
          ? validateSnapshot(pending)
          : validateSnapshot(await this.peer.request('snapshot', { force: true, forPeer: true }, { signal, timeoutMs: this.config.timeoutMs }));
        await this.state.update({ pendingSnapshot: metadata });
        result = await this.installReplica(metadata, { signal });
        await this.peer.request('peer-ack',{checkpoint:result.checkpoint},{signal,timeoutMs:this.config.timeoutMs});
      } else result = await this.installCheckpoint(metadata, { signal });
      this.sync = { state: 'ready', sourceAt: result.sourceAt, verifiedAt: result.verifiedAt, bytes: result.bytes,
        lastSuccessAt: this.clock(), error: null, transferredBytes: result.transferredBytes };
      return result;
    } catch (error) {
      this.sync = { ...this.sync, state: 'error', error: publicPairError(error) };
      if (!signal.aborted && this.state.value.role === 'slave' && ['verification_failed', 'database_journal_invalid',
        'journal_checkpoint_mismatch', 'journal_hash_mismatch', 'journal_history_expired'].includes(error?.code))
        await this.state.update({ role: 'protected', reason: error.code==='journal_history_expired' ? 'journal_history_expired' : 'snapshot_verification_failed', bootstrapPending: false });
      if (['snapshot_unavailable', 'authority_changed'].includes(error?.code)) await this.state.update({ pendingSnapshot: null });
    }
    finally { this.nextSyncAt = this.clock() + (this.config.intervalMs ?? 60000); this.syncAbort = null; }
  }

  async installReplica(metadata, { signal, allowRelease = false, adoptMetadata=false } = {}) {
    if (metadata.digestAlgorithm === JOURNAL_DIGEST) return this.installCheckpoint(metadata, { signal, allowRelease,adoptMetadata });
    await this.assertReplica(metadata.claim, { allowRelease });
    const unchanged = allowRelease ? null : await this.replicaPublicationGuard(signal);
    const guard = async () => {
      await this.assertReplica(metadata.claim, { allowRelease });
      if (unchanged) await unchanged();
    };
    return receiveSnapshot({ directory: this.config.snapshotDirectory, metadata, peer: this.peer, signal, guard,
      timeoutMs: this.config.timeoutMs,
      onProgress: value => { this.sync = { ...this.sync, ...value }; },
      commit: action => this.serialized(async () => {
        await guard();
        // Check the sender is still authoritative just before publication.
        const remote = await this.peer.request('status', { claim: this.state.claim(), sync: publicSync(this.sync) }, { signal });
        if (remote.claim?.role !== 'master' || remote.claim.epoch !== metadata.claim.epoch
          || remote.claim.nodeId !== metadata.claim.nodeId) throw pairError('authority_changed');
        await guard();
        await action();
        const result = await acceptPeerPublication({directory:this.config.snapshotDirectory,signal,guard:()=>this.assertReplica(metadata.claim,{allowRelease})});
        await this.state.update({ pendingSnapshot: null, accepted: { generation: result.generation, digest: result.digest, checkpoint: result.checkpoint,
          epoch: metadata.claim.epoch, sequence: metadata.sequence, nodeId: metadata.claim.nodeId } });
        return result;
      }) });
  }

  async installCheckpoint(metadata, { signal, allowRelease = false,adoptMetadata=false } = {}) {
    await this.assertReplica(metadata.claim, { allowRelease });
    const unlock = await acquireReceiverLock(this.config.snapshotDirectory);
    try {
      let publication = await recoverJournalPublication(this.config.snapshotDirectory, { signal });
      if (!publication) throw pairError('snapshot_unavailable');
      if (publication.checkpoint.databaseId !== metadata.checkpoint.databaseId) throw pairError('lineage_mismatch');
      const guard = () => this.assertReplica(metadata.claim, { allowRelease });
      if(sameCheckpoint(publication.checkpoint,metadata.checkpoint)) {
        const actual=await databaseCheckpoint({dbPath:publication.dbPath,signal});
        if(!sameCheckpoint(actual,publication.checkpoint))throw pairError('verification_failed');
        await this.peer.request('peer-ack',{checkpoint:publication.checkpoint},{signal,timeoutMs:this.config.timeoutMs});
        if(adoptMetadata) {
          await this.state.update({pendingSnapshot:metadata});
          publication=await this.serialized(async()=>{
            const result=await publishCheckpointMetadata({directory:this.config.snapshotDirectory,
              checkpoint:metadata.checkpoint,metadata,signal,guard});
            await this.state.update({pendingSnapshot:null,accepted:{generation:result.generation,digest:result.digest,
              checkpoint:result.checkpoint,epoch:metadata.claim.epoch,sequence:metadata.sequence,nodeId:metadata.claim.nodeId}});
            return result;
          });
        }
        return {...publication,transferredBytes:0};
      }
      let transferredBytes = 0;
      do {
        await guard();
        // Bulk work owns the configured operation budget. Fresh status proof
        // below still uses the independent, shorter polling timeout.
        const transfer=await receivePeerTransfer({directory:join(this.config.directory,'peer-incoming'),peer:this.peer,timeoutMs:this.config.timeoutMs,
          after:publication.checkpoint,signal,guard});
        const target=transfer.metadata.target;
        if(target.sequence<publication.checkpoint.sequence) throw pairError('verification_failed');
        const caughtUp=target.sequence>=metadata.checkpoint.sequence;
        // An older pending delivery reaches less than the queried sequence. The
        // previous publication's number counts only within the same epoch: under
        // a newer one it would make this copy look ahead of its own master.
        const reached=caughtUp?metadata.sequence:publication.claim?.epoch===metadata.claim.epoch?publication.sequence:0;
        const boundary=peerPublicationBoundary({...metadata,sequence:reached,
          generation:sameCheckpoint(target,metadata.checkpoint)?metadata.generation:randomUUID()},transfer.metadata);
        transferredBytes+=transfer.metadata.bytes;
        await this.state.update({pendingSnapshot:boundary});
        try {
          publication=await this.serialized(async()=>{
            const result=await applyPeerPublication({directory:this.config.snapshotDirectory,transfer,metadata:boundary,signal,guard,
              beforeCommit:async()=>{
                const remote=await this.peer.request('status',{claim:this.state.claim(),sync:publicSync(this.sync)},{signal});
                if(remote.claim?.role!=='master'||remote.claim.epoch!==metadata.claim.epoch||remote.claim.nodeId!==metadata.claim.nodeId)
                  throw pairError('authority_changed');
                await guard();
              }});
            await this.state.update({pendingSnapshot:null,accepted:{generation:result.generation,digest:result.digest,
              checkpoint:result.checkpoint,epoch:metadata.claim.epoch,sequence:boundary.sequence,nodeId:metadata.claim.nodeId}});
            return result;
          });
        } finally {await rm(transfer.path,{force:true});}
        await this.peer.request('peer-ack',{checkpoint:publication.checkpoint},{signal,timeoutMs:this.config.timeoutMs});
      } while(publication.checkpoint.sequence<metadata.checkpoint.sequence);
      if(publication.checkpoint.sequence===metadata.checkpoint.sequence && !sameCheckpoint(publication.checkpoint,metadata.checkpoint))
        throw pairError('verification_failed');
      return { ...publication, transferredBytes };
    } finally { await unlock(); }
  }

  async replicaPublicationGuard(signal = this.abort.signal) {
    const protect = async operation => {
      try { return await operation(); }
      catch (error) {
        const database = databaseErrorDetails(error);
        if (!signal?.aborted && (['verification_failed', 'database_journal_invalid', 'journal_checkpoint_mismatch', 'journal_hash_mismatch'].includes(error?.code)
          || database) && this.state.value.role === 'slave') {
          this.sync = { ...this.sync, state: 'error', error: publicPairError(error) };
          await this.state.update({ role: 'protected', reason: 'snapshot_verification_failed', bootstrapPending: false,
            ...(database ? { activationError: database.code } : {}) });
        }
        throw error;
      }
    };
    const unchanged = await protect(() => createReplicaPublicationGuard({ directory: this.config.snapshotDirectory,
      accepted: this.state.value.accepted, signal }));
    return () => protect(unchanged);
  }

  async exportSnapshot({ force = false, pin = false } = {}) {
    let local = this.state.value;
    // A legitimate publication can replace the manifest while a read-only
    // comparison is taking its backup. Serialize with publication so the local
    // mutation guard never mistakes normal mirroring for divergent writes.
    if (local.role === 'slave') return this.serialized(() => this.exportReplicaSnapshot({ force, pin, role: 'slave' }));
    if (local.role === 'protected' && (!local.everWritten || !local.activeDbPath))
      return this.exportReplicaSnapshot({ force, pin, role: 'protected' });
    if (local.role === 'master') {
      await this.prepareExportStamp();
      local = this.state.value;
    }
    const epoch = local.epoch;
    const role = local.role;
    return this.snapshots.create({ dbPath: local.activeDbPath ?? this.hooks.dbPath?.(), claim: this.state.claim(),
      sequence: this.state.value.sequence, signal: this.abort.signal, force, pin,
      assertSource: () => { if (this.closed || this.state.value.epoch !== epoch || this.state.value.role !== role) throw pairError('authority_changed'); } });
  }

  async journalSource() {
    const local = this.state.value;
    if (local.role === 'master' || local.role === 'protected' && local.everWritten && local.activeDbPath)
      return local.activeDbPath ?? this.hooks.dbPath?.();
    const publication = await readReplicaPublication(this.config.snapshotDirectory)
      .catch(() => { throw pairError('verification_failed'); });
    if (!publication) throw pairError('snapshot_unavailable');
    return publication.dbPath;
  }

  async exportCheckpoint() {
    if (this.state.value.role === 'master') await this.prepareExportStamp();
    const claim = this.state.claim(), dbPath = await this.journalSource();
    const checkpoint = await this.peerOperation('checkpoint',{dbPath,enroll:claim.role==='master',signal:this.abort.signal});
    if (this.state.value.epoch !== claim.epoch || this.state.value.role !== claim.role) throw pairError('authority_changed');
    return checkpointMetadata({ dbPath, checkpoint, claim, sequence: this.state.value.sequence, clock: this.clock });
  }

  peerOperation(operation,options) {
    return peerOperation(operation,{...options,...this.peerStorageOptions(),onYield:()=>this.hooks.admitStorageWrite?.()});
  }
  peerStorageOptions() {
    return this.hooks.runStorageTask ? {onStorage:operation=>this.hooks.runStorageTask(operation),
      managedCheckpoints:Boolean(this.hooks.managedCheckpoints?.())} : {};
  }

  async exportPeerSeed() {
    const dbPath=await this.journalSource();
    let anchor=await this.peerOperation('enroll',{dbPath,signal:this.abort.signal});
    if(anchor.completedSourcePath) {
      await this.acknowledgePeerTransfer(anchor.checkpoint,dbPath);
      anchor=await this.peerOperation('anchor',{dbPath,signal:this.abort.signal});
    }
    if(anchor.pending?.sourcePath) {
      const generation=/export-([a-f0-9-]{36})\.sqlite$/.exec(anchor.pending.sourcePath)?.[1];
      if(!generation) throw pairError('verification_failed');
      const {hashes,...metadata}=await this.snapshots.load(generation);
      return metadata;
    }
    const metadata=await this.exportSnapshot({force:true,pin:true});
    await this.peerTransfers.export({dbPath,...this.peerStorageOptions(),onYield:()=>this.hooks.admitStorageWrite?.(),after:anchor.checkpoint,refresh:true,sourcePath:join(this.snapshots.directory,`export-${metadata.generation}.sqlite`),sourceSnapshot:metadata,signal:this.abort.signal});
    return metadata;
  }

  async acknowledgePeerTransfer(checkpoint,dbPath) {
    dbPath??=await this.journalSource();
    const {sourcePath,...result}=await this.peerOperation('acknowledge',{dbPath,checkpoint,signal:this.abort.signal});
    if(result.complete && sourcePath) {
      const generation=/export-([a-f0-9-]{36})\.sqlite$/.exec(sourcePath)?.[1];
      if(generation && this.state.value.recovery?.releaseOperation?.metadata?.generation!==generation)
        await this.snapshots.unpin(generation);
      if(!generation)throw pairError('verification_failed');
      await this.peerOperation('release-source',{dbPath,sourcePath,signal:this.abort.signal});
    }
    return result;
  }

  async fullVerification(dbPath, checkpoint) {
    const { verifyDatabase } = await import('../storage/full-verifier.js');
    return verifyDatabase({ dbPath, checkpoint, signal: this.abort.signal, origin: 'pairing' });
  }

  async commonPeerCheckpoint(metadata, dbPath = this.state.value.activeDbPath) {
    const current=await databaseCheckpoint({dbPath,signal:this.abort.signal});
    if(current.databaseId!==metadata.checkpoint.databaseId) return null;
    let local=await this.peerOperation('anchor',{dbPath,signal:this.abort.signal});
    if(local?.completedSourcePath) {
      await this.acknowledgePeerTransfer(local.checkpoint,dbPath);
      local=await this.peerOperation('anchor',{dbPath,signal:this.abort.signal});
    }
    let remote=await this.peer.request('peer-anchor',{}, {signal:this.abort.signal,timeoutMs:this.config.timeoutMs});
    if(!local || !remote) return null;
    if(!validCheckpoint(remote.checkpoint)) throw pairError('peer_protocol_failed');
    // An acknowledgement may have been lost before either side diverged. The
    // peer's durable accepted anchor is sufficient to finish that same rebase.
    if(local.pending && sameCheckpoint(local.pending.target,remote.checkpoint)) {
      await this.acknowledgePeerTransfer(remote.checkpoint,dbPath);
      local=await this.peerOperation('anchor',{dbPath,signal:this.abort.signal});
    }
    if(remote.pendingTarget && sameCheckpoint(remote.pendingTarget,local.checkpoint)) {
      await this.peer.request('peer-ack',{checkpoint:local.checkpoint},{signal:this.abort.signal,timeoutMs:this.config.timeoutMs});
      remote=await this.peer.request('peer-anchor',{}, {signal:this.abort.signal,timeoutMs:this.config.timeoutMs});
    }
    if(!sameCheckpoint(local.checkpoint,remote.checkpoint)) return null;
    if(local.contentHash!==remote.contentHash) throw pairError('verification_failed');
    return local.checkpoint;
  }

  async stageRecoveryJournal(metadata,base) {
    const transfer=await receivePeerTransfer({directory:join(this.config.directory,'peer-recovery'),peer:this.peer,after:base,timeoutMs:this.config.timeoutMs,
      refresh:true,signal:this.abort.signal,guard:async()=>{if(!this.canControl())throw pairError('not_master');}});
    if(!sameCheckpoint(transfer.metadata.target,metadata.checkpoint)) {
      await rm(transfer.path,{force:true});throw pairError('recovery_required');
    }
    return transfer.path;
  }

  async exportReplicaSnapshot({ force, pin, role }) {
    const local = this.state.value;
    if (local.role !== role) throw pairError('authority_changed');
    const unchanged = role === 'slave' ? await this.replicaPublicationGuard() : null;
    // During an interrupted release the selected publication may already be
    // the replacement. The retained donor remains the history under review.
    const publication = role === 'protected' && await this.preservedReleaseSnapshot()
      || await readReplicaPublication(this.config.snapshotDirectory);
    if (!publication) throw pairError('snapshot_unavailable');
    return this.snapshots.create({ dbPath: publication.dbPath, claim: this.state.claim(), sequence: local.sequence,
      signal: this.abort.signal, force, pin, assertSource: async () => {
        if (this.closed || this.state.value.epoch !== local.epoch || this.state.value.role !== role) throw pairError('authority_changed');
        if (unchanged) await unchanged();
      } });
  }

  async preservedReleaseSnapshot() {
    const local = this.state.value, metadata = local.release?.preservedSnapshot;
    if (!metadata) return null;
    validateSnapshot(metadata);
    const identity = local.release.identity;
    if (metadata.claim.role !== 'protected' || metadata.claim.nodeId !== local.nodeId
      || metadata.claim.epoch !== local.epoch || metadata.digest !== identity?.donorDigest
      || metadata.bytes !== identity?.donorBytes) throw pairError('invalid_pair_state');
    const dbPath = join(this.snapshots.directory, `export-${metadata.generation}.sqlite`);
    let pin;
    try { pin = await lstat(join(this.snapshots.directory, `export-${metadata.generation}.pin`)); }
    catch { throw pairError('snapshot_unavailable'); }
    if (!pin.isFile() || pin.isSymbolicLink()) throw pairError('snapshot_unavailable');
    await verifySnapshot(dbPath, metadata, this.abort.signal);
    return { ...metadata, dbPath };
  }

  async readLineage(dbPath) {
    if (this.hooks.readLineage) return this.hooks.readLineage({ dbPath });
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare("SELECT value FROM state WHERE key='pairing-lineage'").get();
      return row ? JSON.parse(row.value) : null;
    } finally { db.close(); }
  }

  async writeLineage(dbPath, value) {
    if (this.hooks.writeLineage) return this.hooks.writeLineage({ dbPath, value });
    const db = new DatabaseSync(dbPath);
    installJournal(db);
    try {
      db.exec('PRAGMA busy_timeout=1000');
      db.prepare("INSERT INTO state(key,value,updated_at) VALUES('pairing-lineage',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
        .run(JSON.stringify(value), this.clock());
    } finally { db.close(); }
  }

  async prepareExportStamp() {
    return this.serialized(async () => {
      let local = this.state.value;
      if (local.role !== 'master') throw pairError('not_master');
      const actual = await this.readLineage(local.activeDbPath);
      const equal = (a, b) => a && b && a.epoch === b.epoch && a.sequence === b.sequence && a.token === b.token;
      if (equal(actual, local.pendingStamp)) {
        await this.state.update({ dbStamp: actual, sequence: actual.sequence, pendingStamp: null });
        local = this.state.value;
      } else if (local.dbStamp && !equal(actual, local.dbStamp)) {
        // A rollback or replacement of only the application database breaks its
        // ancestry even when the machine's authority file survived unchanged.
        await this.state.update({ epoch: randomUUID(), sequence: 0, ancestors: [], dbStamp: null,
          pendingStamp: null, reason: 'database_history_changed' });
        local = this.state.value;
      }
      const stamp = { epoch: local.epoch, sequence: local.sequence + 1, token: randomUUID() };
      await this.state.update({ pendingStamp: stamp });
      await this.writeLineage(local.activeDbPath, stamp);
      await this.state.update({ sequence: stamp.sequence, dbStamp: stamp, pendingStamp: null });
    });
  }

  action(name, body = {}) {
    const task = this.runAction(name, body);
    this.localActions.add(task);
    void task.then(() => this.localActions.delete(task), () => this.localActions.delete(task));
    return task;
  }

  async runAction(name, body = {}) {
    if (this.closed || this.stopping) throw pairError('stopped');
    if (this.state.invalid || this.state.value.reset) throw pairError('protected_history');
    if (!ACTIONS.has(name)) throw pairError('invalid_action');
    if (!NODE_PATTERN.test(body.requestId ?? '')) throw pairError('invalid_request_id');
    const previous = this.state.value.actions.find(item => item.requestId === body.requestId);
    if (previous) {
      if (previous.name !== name) throw pairError('invalid_request_id');
      const retryRelease = name === 'rejoin' && previous.state === 'error'
        && this.state.value.recovery?.releaseOperation?.requestId === body.requestId;
      if (!retryRelease) return { ok: previous.state === 'complete', duplicate: true, status: this.status() };
    }
    if (name !== 'check-recovery' && body.confirmed !== true) throw pairError('confirmation_required');
    if (this.busy || this.demoting) throw pairError('peer_busy');
    this.busy = true;
    this.phase = name;
    this.error = null;
    try {
      await this.state.update(value => ({ actions: [...value.actions.filter(item => item.requestId !== body.requestId).slice(-31),
        { requestId: body.requestId, name, state: 'running', startedAt: this.clock() }] }));
      this.syncAbort?.abort(pairError('authority_changed'));
      await this.syncTask;
      if (name === 'promote') await this.promote(body);
      else if (name === 'handover') await this.handover(body);
      else if (name === 'check-recovery') await this.checkRecovery(body);
      else if (name === 'recover') await this.recover(body);
      else await this.rejoin(body);
      await this.finishAction(body.requestId, 'complete');
      return { ok: true, status: this.status() };
    } catch (error) {
      this.error = publicPairError(error);
      await this.finishAction(body.requestId, 'error', this.error);
      throw pairError(this.error);
    } finally { this.busy = false; this.phase = null; }
  }

  finishAction(requestId, state, error) {
    return this.state.update(value => ({ actions: value.actions.map(item => item.requestId === requestId ?
      { ...item, state, error, finishedAt: this.clock() } : item) }));
  }

  async promote({ handover = false, verifyWithFullSnapshot = false } = {}) {
    if (!handover && canBootstrap(this.state.value)) {
      let present;
      try { present = await lstat(this.state.value.activeDbPath); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (!present || present.isFile() && present.size === 0) {
        await this.hooks.closeReplica?.();
        await this.state.update({ role: 'master', epoch: randomUUID(), sequence: 0, ancestors: [],
          reason: null, transition: null, release: null, recovery: null, dbStamp: null, pendingStamp: null });
        await this.startPrimary();
        return;
      }
    }
    if (this.state.value.role === 'protected' && this.state.value.everWritten && this.state.value.activeDbPath && !handover) {
      const source = await this.exportCheckpoint();
      const dbPath = await this.journalSource();
      await verifySnapshot(dbPath, source, this.abort.signal);
      if (verifyWithFullSnapshot) await this.fullVerification(dbPath, source.checkpoint);
      await this.hooks.authorizeMqttPromotion?.({ dbPath });
      await this.hooks.closeReplica?.();
      const epoch = randomUUID();
      await this.serialized(() => this.state.update({ role: 'master', epoch, sequence: 0,
        ancestors: extendLineage(this.state.value.ancestors, { epoch: source.claim.epoch, sequence: source.sequence }),
        reason: null, transition: null, release: null, recovery: null, dbStamp: null, pendingStamp: null }));
      await this.startPrimary();
      return;
    }
    if (!['slave', 'protected'].includes(this.state.value.role) || !this.state.value.accepted) throw pairError('protected_history');
    const publication = await readReplicaPublication(this.config.snapshotDirectory);
    const accepted = this.state.value.accepted;
    if (!publication || publication.generation !== accepted.generation || publication.digest !== accepted.digest
      || publication.claim?.epoch !== accepted.epoch || publication.claim?.nodeId !== accepted.nodeId
      || publication.sequence !== accepted.sequence) throw pairError('verification_failed');
    await verifySnapshot(publication.dbPath, publication, this.abort.signal);
    if (verifyWithFullSnapshot) await this.fullVerification(publication.dbPath, publication.checkpoint);
    if (!handover) await this.hooks.authorizeMqttPromotion?.({ dbPath: publication.dbPath });
    await this.hooks.closeReplica?.();
    const epoch = randomUUID(), destination = publication.dbPath;
    const ancestors = extendLineage(publication.claim?.ancestors, this.state.value.accepted);
    await this.serialized(() => this.state.update({ role: 'master', epoch, sequence: 0,
      ancestors, activeDbPath: destination, everWritten: true, reason: null, transition: null, release: null,
      recovery: null, dbStamp: null, pendingStamp: null,
      supersededPeer: handover ? { nodeId: this.state.value.accepted.nodeId, epoch: this.state.value.accepted.epoch } : null }));
    await this.startPrimary();
    if (!handover) this.nextSyncAt = 0;
  }

  async handover({ verifyWithFullSnapshot = false } = {}) {
    if (!this.canControl()) throw pairError('not_master');
    if (this.state.value.recovery?.releaseOperation) throw pairError('invalid_transition');
    const claim = this.state.claim(), token = randomUUID();
    const ocpp = await this.hooks.handoverRequirements?.() ?? null;
    const mqtt = await this.hooks.mqttHandoverRequirements?.() ?? null;
    const remote = await this.peer.request('handover-prepare', { claim, token, ocpp, mqtt }, { timeoutMs: this.config.timeoutMs });
    if (remote.role !== 'slave') throw pairError('invalid_transition');
    if (!Object.hasOwn(remote, 'ocpp') || !isDeepStrictEqual(remote.ocpp, ocpp)) throw pairError('ocpp_handover_not_ready');
    if (!Object.hasOwn(remote, 'mqtt') || !isDeepStrictEqual(remote.mqtt, mqtt)) throw pairError('mqtt_handover_not_ready');
    if (!this.canControl() || this.state.value.epoch !== claim.epoch) throw pairError('authority_changed');
    await this.state.update(value => {
      if (!this.canControl() || value.epoch !== claim.epoch) throw pairError('authority_changed');
      return { transition: { kind: 'handover', phase: 'stopping', token, peerNodeId: remote.nodeId } };
    });
    let stage = 'stop-control';
    try {
      // Graceful restoration is allowed until it is flushed. Authority-loss
      // demotion can still synchronously revoke the gate during this await.
      await this.hooks.stopControl?.({ restore: true });
      this.activeAllowed = false;
      stage = 'release-address';
      await this.releaseTransport();
      this.controlReleased = true;
      if (this.state.value.role !== 'master') throw pairError('authority_changed');
      stage = 'final-checkpoint';
      const metadata = await this.exportCheckpoint();
      const dbPath = await this.journalSource();
      const verification = verifyWithFullSnapshot ? await this.fullVerification(dbPath, metadata.checkpoint) : null;
      stage = 'stage-peer';
      await this.peer.request('handover-stage', { token, metadata, verification }, { timeoutMs: this.config.timeoutMs });
      stage = 'release-authority';
      await this.serialized(() => this.state.update({ role: 'protected', reason: 'handover_released',
        transition: { kind: 'handover', phase: 'released', token, peerNodeId: remote.nodeId, generation: metadata.generation } }));
      stage = 'activate-peer';
      const activated = await this.peer.request('handover-activate', { token }, { timeoutMs: this.config.timeoutMs });
      if (activated.role !== 'master' || activated.accepted?.generation !== metadata.generation) throw pairError('invalid_transition');
      // The peer accepted the exact final copy. There is no independent history
      // left to recover; normal lineage gating can now follow its new branch.
      if (this.state.value.role !== 'protected' || this.state.value.transition?.token !== token) throw pairError('authority_changed');
      stage = 'adopt-replica';
      const publication = await adoptJournalDatabase({ directory: this.config.snapshotDirectory,
        dbPath, metadata, signal: this.abort.signal });
      await this.state.update({ role: 'slave', reason: null, transition: null, recovery: null, everWritten: false, activeDbPath: null, accepted: {
        generation: metadata.generation, digest: metadata.digest, checkpoint: metadata.checkpoint, epoch: metadata.claim.epoch,
        sequence: metadata.sequence, nodeId: metadata.claim.nodeId } });
      this.sync = { state: 'ready', sourceAt: publication.sourceAt, verifiedAt: publication.verifiedAt,
        bytes: publication.bytes, lastSuccessAt: this.clock(), error: null, transferredBytes: publication.transferredBytes };
      stage = 'start-replica';
      await this.startReplica();
      this.nextSyncAt = 0;
    } catch (error) {
      const code = stage === 'stop-control' && publicPairError(error) === 'peer_protocol_failed'
        ? 'handover_shutdown_failed' : publicPairError(error);
      try { void Promise.resolve(this.reportHandoverFailure({ event: 'paired-handover-failed', stage,
        failures: operationFailureDiagnostics(error) })).catch(() => {}); } catch { /* Reporting cannot grant authority. */ }
      this.activeAllowed = false;
      this.hooks.revokeControl?.();
      await this.state.update({ role: 'protected', reason: 'interrupted_handover' });
      await this.hooks.stopControl?.({ restore: false }).catch(() => {});
      await this.releaseTransport().catch(() => {});
      await this.startReplica();
      throw pairError(code);
    }
  }

  async checkRecovery({ requestId, verifyWithFullSnapshot = false } = {}) {
    if (!this.canControl()) throw pairError('not_master');
    if (!this.hooks.recoveryPreview) throw pairError('recovery_unavailable');
    const previous = this.state.value.recovery;
    if (previous?.releaseOperation) throw pairError('invalid_transition');
    const completedReceipt = previous?.report?.status === 'complete' ? previous : {};
    await this.state.update({ recovery: { ...completedReceipt, state: 'checking' } });
    try {
      // Full verification pins its own observed boundary. Normal mirroring may
      // advance meanwhile, so select the source checkpoint only after it ends.
      if (verifyWithFullSnapshot) await this.peer.request('verify-checkpoint', {}, { timeoutMs: this.config.timeoutMs });
      let metadata, donorPath, donorJournalPath;
      for (let attempt = 0; ; attempt++) {
        const peerObservation = this.peerObservation;
        const next = validateSnapshot(await this.peer.request('checkpoint', {}, { timeoutMs: this.config.timeoutMs }));
        if (next.claim.role === 'master' || metadata && (next.claim.nodeId !== metadata.claim.nodeId
          || next.claim.epoch !== metadata.claim.epoch || next.claim.role !== metadata.claim.role)) throw pairError('authority_changed');
        metadata = next;
        if (peerObservation === this.peerObservation) this.recordPeerStatus(metadata.claim);
        try {
          const base = await this.commonPeerCheckpoint(metadata);
          if (base) donorJournalPath = await this.stageRecoveryJournal(metadata, base);
          break;
        } catch (error) {
          // Normal mirroring can advance the slave's accepted anchor between
          // these independent reads. Reselect the source, never relax the exact
          // checkpoint checks or retry a changed/protected donor decision.
          if (metadata.claim.role !== 'slave' || attempt >= 2
            || !['journal_peer_conflict', 'recovery_required'].includes(error?.code)) throw error;
        }
      }
      if (!donorJournalPath) {
        // Independent databases have no journal ancestry to compare. An owner
        // initiated recovery is the exceptional repair that needs a full base.
        metadata = validateSnapshot(await this.peer.request('snapshot', { force: true }, { timeoutMs: this.config.timeoutMs }));
        const donor = await receiveSnapshot({ directory: join(this.config.directory, 'recovery'), metadata,
          peer: this.peer, signal: this.abort.signal, timeoutMs: this.config.timeoutMs, publish: false,
          guard: async () => { if (!this.canControl()) throw pairError('not_master'); } });
        donorPath = donor.dbPath;
      }
      const preview = await this.hooks.recoveryPreview({ donorPath, donorJournalPath, requestId, verifyWithFullSnapshot });
      if (!checkedSource(preview))
        throw pairError('recovery_unavailable');
      const completed = completedReceipt.report && sameDonor(previous.metadata, metadata);
      await this.state.update({ recovery: { state: completed ? 'complete' : 'ready', metadata, donorPath, donorJournalPath, preview,
        ...(completed ? { report: previous.report } : {}) } });
    } catch (error) {
      await this.state.update({ recovery: { ...completedReceipt, state: 'error', error: publicPairError(error) } });
      throw error;
    }
  }

  async recover(body) {
    if (!this.canControl()) throw pairError('not_master');
    const recovery = this.state.value.recovery;
    if (recovery?.state !== 'ready' || recovery.metadata?.claim?.role !== 'protected'
      || recovery.releaseOperation || !checkedSource(recovery.preview) || emptyRecoverySource(recovery.preview)
      || body.previewId !== recovery.preview.previewId) throw pairError('invalid_transition');
    if (!this.hooks.recoveryApply) throw pairError('recovery_unavailable');
    await this.recoveryFiles(recovery);
    await this.assertRecoveryDonor(recovery);
    if (body.verifyWithFullSnapshot === true && recovery.donorJournalPath)
      await this.peer.request('verify-checkpoint', { checkpoint: recovery.metadata.checkpoint }, { timeoutMs: this.config.timeoutMs });
    await this.state.update({ recovery: { ...recovery, state: 'recovering' } });
    try {
      const report = await this.hooks.recoveryApply({ donorPath: recovery.donorPath, donorJournalPath: recovery.donorJournalPath,
        preview: recovery.preview, requestId: body.requestId, verifyWithFullSnapshot: body.verifyWithFullSnapshot === true,
        isCurrent: () => this.canControl() });
      if (!this.canControl()) throw pairError('authority_changed');
      await this.state.update({ recovery: { ...recovery, state: 'complete', report: report.report ?? report } });
    } catch (error) {
      await this.state.update({ recovery: { ...recovery, state: 'error', error: publicPairError(error) } });
      throw error;
    }
  }

  async assertRecoveryDonor(recovery) {
    const peerObservation = this.peerObservation;
    const current = await this.peer.request('status', {}, { signal: this.abort.signal });
    if (!validClaim(current.claim)) throw pairError('invalid_claim');
    if (peerObservation === this.peerObservation) this.recordPeerStatus(current.claim, current.sync);
    const checked = recovery.metadata.claim;
    if (!this.canControl() || !this.peerState.reachable || this.peerState.role !== 'protected'
      || this.peerState.nodeId !== checked.nodeId || this.peerState.epoch !== checked.epoch) throw pairError('invalid_transition');
  }

  async assertDisposableRecoveryFile(path, info) {
    for (const protectedPath of [this.config.databasePath, this.state.value.activeDbPath]) {
      if (!protectedPath) continue;
      if (resolve(protectedPath) === path) throw pairError('unsafe_file');
      const protectedInfo = await stat(protectedPath).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (info && protectedInfo && info.dev === protectedInfo.dev && info.ino === protectedInfo.ino)
        throw pairError('unsafe_file');
    }
  }

  async recoveryFiles(recovery) {
    const files = [];
    for (const [key, subdirectory] of [['donorPath', 'recovery'], ['donorJournalPath', 'peer-recovery']]) {
      const path = recovery[key];
      if (path === undefined) continue;
      const directory = resolve(this.config.directory, subdirectory);
      const validName = typeof path === 'string' && (key === 'donorPath'
        ? NODE_PATTERN.test(recovery.metadata?.generation) && basename(path) === `incoming-${recovery.metadata.generation}.sqlite`
        : /^incoming-peer-([a-f0-9-]{36})\.changes$/.test(basename(path))
          && NODE_PATTERN.test(basename(path).slice(14, -8)));
      if (typeof path !== 'string' || !validName || dirname(path) !== directory || resolve(path) !== path)
        throw pairError('invalid_pair_state');
      const root = await realpath(this.config.directory), parent = await lstat(directory);
      if (!parent.isDirectory() || parent.isSymbolicLink() || await realpath(directory) !== join(root, subdirectory))
        throw pairError('unsafe_directory');
      const marker = await lstat(join(directory, key === 'donorPath' ? '.st-mq-recovery-download' : '.st-mq-peer-receive'));
      if (!marker.isFile() || marker.isSymbolicLink()) throw pairError('unsafe_directory');
      const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
      if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)) throw pairError('unsafe_file');
      await this.assertDisposableRecoveryFile(path, info);
      // Missing files grant no cleanup authority over a later arrival. Retain
      // identity across the remote release so a replaced copy cannot be removed.
      if (info) files.push({ path, directory, parent, info });
    }
    return files;
  }

  async removeRecoveryFiles(files) {
    for (const file of files) {
      const parent = await lstat(file.directory), info = await lstat(file.path).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (!parent.isDirectory() || parent.isSymbolicLink() || parent.dev !== file.parent.dev || parent.ino !== file.parent.ino
        || info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.dev !== file.info.dev || info.ino !== file.info.ino))
        throw pairError('unsafe_file');
      await this.assertDisposableRecoveryFile(file.path, info);
      if (info) await rm(file.path);
    }
  }

  async rejoin(body = {}) {
    if (!this.canControl()) throw pairError('not_master');
    const recovery = this.state.value.recovery;
    if (recovery?.metadata?.claim?.role !== 'protected') throw pairError('recovery_required');
    const recoveryFiles = await this.recoveryFiles(recovery);
    const skipRecovery = body.discardUnrecovered === true;
    let operation = recovery.releaseOperation;
    let noRecoveryNeeded = false;
    if (operation) {
      // A saved release is an already authorized replacement with an uncertain
      // result. Verify exactly that request even after the source-check UI
      // contract changes; an old preview alone grants no new permission.
      if (operation.requestId !== body.requestId || operation.skipRecovery !== skipRecovery
        || operation.verifyWithFullSnapshot !== (body.verifyWithFullSnapshot === true)
        || skipRecovery && body.previewId !== recovery.preview?.previewId
        || operation.noRecoveryNeeded !== undefined && operation.noRecoveryNeeded !== true
        || operation.noRecoveryNeeded === true && (skipRecovery || !/^[a-f0-9]{64}$/.test(operation.previewId ?? '')
          || body.previewId !== operation.previewId)) throw pairError('invalid_transition');
    } else if (skipRecovery) {
      if (recovery?.state !== 'ready' || !checkedSource(recovery.preview)) throw pairError('recovery_required');
      if (emptyRecoverySource(recovery.preview) || body.previewId !== recovery.preview.previewId) throw pairError('invalid_transition');
    } else if (recovery?.state === 'ready' && checkedEmptyDonor(recovery)) {
      if (body.previewId !== recovery.preview.previewId) throw pairError('invalid_transition');
      noRecoveryNeeded = true;
    } else if (recovery?.state !== 'complete') throw pairError('recovery_required');
    if (!operation) {
      await this.assertRecoveryDonor(recovery);
      let metadata = await this.exportCheckpoint();
      const base=await this.commonPeerCheckpoint(recovery.metadata);
      const incremental=Boolean(base);
      let verification;
      if(incremental) {
        let sourcePath,sourceSnapshot;
        if(body.verifyWithFullSnapshot===true) {
          const snapshot=sourceSnapshot=await this.exportSnapshot({force:true,pin:true});
          sourcePath=join(this.snapshots.directory,`export-${snapshot.generation}.sqlite`);
          verification=await this.fullVerification(sourcePath,snapshot.checkpoint);
        }
        const delivery=await this.peerTransfers.export({dbPath:await this.journalSource(),...this.peerStorageOptions(),after:base,refresh:true,sourcePath,sourceSnapshot,
          signal:this.abort.signal,onYield:()=>this.hooks.admitStorageWrite?.()});
        metadata=peerPublicationBoundary(metadata,delivery);
      } else {
        metadata=await this.exportPeerSeed();
        if(body.verifyWithFullSnapshot===true) verification=await this.fullVerification(
          join(this.snapshots.directory,`export-${metadata.generation}.sqlite`),metadata.checkpoint);
      }
      operation = { requestId: body.requestId, donor: recovery.metadata, metadata, skipRecovery,
        ...(noRecoveryNeeded ? { noRecoveryNeeded: true, previewId: recovery.preview.previewId } : {}),
        verifyWithFullSnapshot: body.verifyWithFullSnapshot === true, ...(verification ? { verification } : {}) };
      await this.state.update({ recovery: { ...recovery, releaseOperation: operation } });
    }
    const metadata = operation.metadata;
    let result;
    try { result = await this.peer.request('release', operation, { timeoutMs: this.config.timeoutMs }); }
    catch (error) {
      // This rejection is issued before the peer changes its role or database.
      // It needs a new check, whereas a lost response must retain the same release.
      if (error?.code === 'recovery_required') {
        await this.state.update({ recovery: { ...recovery, releaseOperation: null } });
        if (metadata.digestAlgorithm !== JOURNAL_DIGEST) await this.snapshots.unpin(metadata.generation).catch(() => {});
      }
      throw error;
    }
    if (result.role !== 'slave' || result.releaseReceipt?.digest !== metadata.digest
      || result.releaseReceipt?.generation !== metadata.generation || result.releaseReceipt?.requestId !== operation.requestId)
      throw pairError('verification_failed');
    const report = operation.noRecoveryNeeded === true ? { ...recovery.preview, status: 'no-recovery-needed',
      imported: 0, model: { status: 'unchanged' } } : skipRecovery ? { ...recovery.preview, status: 'skipped', recoverySkipped: true,
      imported: 0, model: { status: 'unchanged' } } : recovery.report;
    await this.state.update({ recovery: { state: 'resolved', report } });
    if (metadata.digestAlgorithm !== JOURNAL_DIGEST) await this.snapshots.unpin(metadata.generation).catch(() => {});
    await this.removeRecoveryFiles(recoveryFiles);
    this.recordPeerStatus(result, result.sync);
  }

  async releaseJournal({ donor, metadata, identity, verification, verifyWithFullSnapshot }) {
    const dbPath = await this.journalSource();
    let rejoin = this.state.value.release?.journalRejoin;
    if (!rejoin) {
      const current = await databaseCheckpoint({ dbPath, signal: this.abort.signal });
      if (!sameCheckpoint(current, donor.checkpoint)) throw pairError('recovery_required');
      const base = await this.commonPeerCheckpoint(metadata, dbPath);
      if (!base) throw pairError('lineage_mismatch');
      // Freeze and fully receive the selected target before changing the donor.
      // A later source checkpoint or lost reply cannot invalidate this replay.
      const transfer=await receivePeerTransfer({directory:join(this.config.directory,'peer-rejoin'),peer:this.peer,timeoutMs:this.config.timeoutMs,
        after:base,signal:this.abort.signal,guard:async()=>{
          if(this.state.value.role!=='protected')throw pairError('authority_changed');
        }});
      if(!sameCheckpoint(transfer.metadata.target,metadata.checkpoint)) {
        await rm(transfer.path,{force:true});throw pairError('recovery_required');
      }
      rejoin = { base, donor: donor.checkpoint, retainedStorage: 'journal-branch',transfer };
      await this.state.update({ role: 'protected', reason: 'rejoining', release: {
        epoch: metadata.claim.epoch, digest: metadata.digest, identity, journalRejoin: rejoin } });
    }
    await this.hooks.closeReplica?.();
    let current = await databaseCheckpoint({ dbPath, signal: this.abort.signal });
    if (sameCheckpoint(current, rejoin.donor) && !sameCheckpoint(current, rejoin.base)) {
      const branchId = await this.peerOperation('rewind', { dbPath, checkpoint: rejoin.base, signal: this.abort.signal });
      rejoin = { ...rejoin, branchId };
      await this.state.update({ release: { ...this.state.value.release, journalRejoin: rejoin } });
      current = rejoin.base;
    }
    if (sameCheckpoint(current, rejoin.base)) {
      await adoptJournalDatabase({ directory: this.config.snapshotDirectory, dbPath,
        metadata: { ...metadata, checkpoint: rejoin.base, digest: rejoin.base.hash, generation: randomUUID() }, signal: this.abort.signal });
    }
    if(!rejoin.transfer || !resolve(rejoin.transfer.path).startsWith(`${resolve(join(this.config.directory,'peer-rejoin'))}/`))
      throw pairError('verification_failed');
    const guard=()=>this.assertReplica(metadata.claim,{allowRelease:true});
    const result=await applyPeerPublication({directory:this.config.snapshotDirectory,transfer:rejoin.transfer,metadata,
      signal:this.abort.signal,guard,beforeCommit:guard});
    await this.state.update({pendingSnapshot:null,accepted:{generation:result.generation,digest:result.digest,
      checkpoint:result.checkpoint,epoch:metadata.claim.epoch,sequence:metadata.sequence,nodeId:metadata.claim.nodeId}});
    await this.peer.request('peer-ack',{checkpoint:result.checkpoint},{signal:this.abort.signal,timeoutMs:this.config.timeoutMs});
    if (verifyWithFullSnapshot) {
      if (!verification || !sameCheckpoint(verification.checkpoint, metadata.checkpoint)) throw pairError('verification_failed');
      const actual = await this.fullVerification(result.dbPath, metadata.checkpoint);
      if (actual.digest !== verification.digest) throw pairError('full_verification_content_mismatch');
    }
    await this.state.update({ role: 'slave', reason: null, release: null, transition: null, everWritten: false,
      activeDbPath: null, recovery: null, activationError: null,
      releaseReceipt: { requestId: identity.requestId, identity } });
    this.sync = { state: 'ready', sourceAt: result.sourceAt, verifiedAt: result.verifiedAt, bytes: result.bytes,
      lastSuccessAt: this.clock(), error: null, transferredBytes: result.transferredBytes };
    this.error = null;
    await rm(rejoin.transfer.path,{force:true});
    await this.startReplica(result);
    return { ...this.state.claim(), accepted: this.state.value.accepted, releaseReceipt: identity,
      retainedStorage: 'journal-branch', sync: publicSync(this.sync) };
  }

  async handlePeer(operation, body) {
    if (this.closed || this.stopping) throw pairError('stopped');
    if (operation === 'action-status') {
      if (!body || Object.keys(body).some(key => !['nodeId', 'requestId'].includes(key))
        || !NODE_PATTERN.test(body.nodeId ?? '') || !NODE_PATTERN.test(body.requestId ?? '')
        || !this.hooks.actionStatus) throw pairError('invalid_request_id');
      return this.hooks.actionStatus(body);
    }
    if ((this.state.invalid || this.state.value.reset) && !['status', 'https-status'].includes(operation)) throw pairError('protected_history');
    if (operation === 'web-session') {
      if (!this.canControl() || !this.hooks.webSession) throw pairError('not_master');
      return this.hooks.webSession(body);
    }
    if(operation==='derived-cache-anchor') {
      if(!this.canControl() || !this.hooks.derivedCacheAnchor) throw pairError('not_master');
      return this.hooks.derivedCacheAnchor(body);
    }
    if (operation === 'https-status' || operation === 'https-get') {
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length)
        throw pairError('peer_protocol_failed');
      const hook = operation === 'https-status' ? this.hooks.webCertificateStatus : this.hooks.webCertificateGet;
      if (!hook) throw pairError('peer_protocol_failed');
      return hook();
    }
    if (operation === 'https-receive') {
      if (!this.hooks.webCertificateReceive) throw pairError('peer_protocol_failed');
      return this.hooks.webCertificateReceive(body);
    }
    if (operation === 'status') {
      if (body.claim) {
        await this.observeClaim(body.claim);
        this.recordPeerStatus(body.claim, body.sync);
      }
      return { claim: this.state.claim(), sync: publicSync(this.sync),
        controlReleased: this.controlReleased && !this.canControl() && !this.demoting && this.state.value.role !== 'master' };
    }
    if (operation === 'snapshot') return body.forPeer===true ? this.exportPeerSeed() : this.exportSnapshot({ force: body.force === true });
    if (operation === 'checkpoint') return this.exportCheckpoint();
    if (operation === 'verify-checkpoint') return this.fullVerification(await this.journalSource(), body.checkpoint);
    if (operation === 'peer-anchor') {
      if(Object.keys(body).length)throw pairError('peer_protocol_failed');
      const anchor=await this.peerOperation('anchor',{dbPath:await this.journalSource(),signal:this.abort.signal});
      return anchor && {checkpoint:anchor.checkpoint,contentHash:anchor.contentHash,pendingTarget:anchor.pending?.target ?? null};
    }
    if (operation === 'peer-transfer') {
      if(!Object.keys(body).every(key=>['after','refresh'].includes(key)) || !validCheckpoint(body.after)
        || body.refresh!==undefined && typeof body.refresh!=='boolean')throw pairError('peer_protocol_failed');
      const dbPath=await this.journalSource();
      const anchor=await this.peerOperation('anchor',{dbPath,signal:this.abort.signal});
      // A receiver's accepted checkpoint also recovers a lost seed acknowledgement.
      // Keep pin cleanup with this owner, including a crash after the SQLite ack.
      if(anchor?.completedSourcePath) await this.acknowledgePeerTransfer(anchor.checkpoint,dbPath);
      else if(anchor?.pending && sameCheckpoint(anchor.pending.target,body.after))
        await this.acknowledgePeerTransfer(body.after,dbPath);
      return this.peerTransfers.export({dbPath,...this.peerStorageOptions(),onYield:()=>this.hooks.admitStorageWrite?.(),after:body.after,
        refresh:body.refresh===true && (['slave','protected'].includes(this.state.value.role)||Boolean(this.state.value.recovery?.releaseOperation)),signal:this.abort.signal});
    }
    if (operation === 'peer-transfer-chunk') {
      if(!Object.keys(body).every(key=>['id','offset'].includes(key)))throw pairError('peer_protocol_failed');
      return this.peerTransfers.chunk({...body,...this.peerStorageOptions()});
    }
    if (operation === 'peer-ack') {
      if(Object.keys(body).some(key=>key!=='checkpoint') || !validCheckpoint(body.checkpoint))throw pairError('peer_protocol_failed');
      return this.acknowledgePeerTransfer(body.checkpoint);
    }
    if (operation === 'snapshot-hashes') return this.snapshots.hashes(body);
    if (operation === 'snapshot-chunk') return this.snapshots.chunk(body);
    if (operation === 'handover-prepare') {
      if (!validClaim(body.claim) || body.claim.role !== 'master' || !NODE_PATTERN.test(body.token ?? '')) throw pairError('invalid_transition');
      if (!Object.hasOwn(body, 'ocpp')) throw pairError('ocpp_handover_not_ready');
      if (!Object.hasOwn(body, 'mqtt') || !this.hooks.prepareMqttHandover
        && !isDeepStrictEqual(body.mqtt, await this.hooks.mqttHandoverRequirements?.() ?? null))
        throw pairError('mqtt_handover_not_ready');
      await this.assertReplica(body.claim);
      if (this.busy) throw pairError('peer_busy');
      this.busy = true;
      try {
        await this.hooks.preparePrimary?.();
        await this.hooks.prepareMqttHandover?.({ requirements: body.mqtt, token: body.token });
        if (body.ocpp !== null && (!this.hooks.prepareHandover || !this.hooks.verifyHandover)) throw pairError('ocpp_handover_not_ready');
        await this.hooks.prepareHandover?.(body.ocpp);
        // Prove this receiver can use the master's current database while the
        // master is still operating. Empty receivers need the same check;
        // transport/equipment readiness alone says nothing about the database.
        this.syncAbort?.abort(pairError('authority_changed')); await this.syncTask;
        const publication = await this.synchronize(body.claim, { force: true });
        if (!publication || this.sync.state !== 'ready') throw pairError(this.sync.error ?? 'verification_failed');
        await this.assertReplica(publication.claim);
        await this.state.update({ transition: { kind: 'handover', phase: 'prepared', token: body.token,
          peerNodeId: body.claim.nodeId, epoch: body.claim.epoch, ocpp: body.ocpp, mqtt: body.mqtt } });
        return { ...this.state.claim(), ocpp: body.ocpp, mqtt: body.mqtt };
      } finally { this.busy = false; }
    }
    if (operation === 'handover-stage') {
      if (this.busy || this.state.value.transition?.token !== body.token || this.state.value.role !== 'slave') throw pairError('invalid_transition');
      const metadata = validateSnapshot(body.metadata);
      if (metadata.claim.epoch !== this.state.value.transition.epoch
        || metadata.claim.nodeId !== this.state.value.transition.peerNodeId) throw pairError('authority_changed');
      this.busy = true;
      try {
        this.syncAbort?.abort(pairError('authority_changed')); await this.syncTask;
        const publication = await this.installReplica(metadata, { signal: this.abort.signal,adoptMetadata:true });
        if (body.verification) {
          const actual = await this.fullVerification(publication.dbPath, metadata.checkpoint);
          if (!sameCheckpoint(actual.checkpoint, body.verification.checkpoint)) throw pairError('full_verification_checkpoint_mismatch');
          if (actual.digest !== body.verification.digest) throw pairError('full_verification_content_mismatch');
        }
        await this.hooks.verifyHandover?.({ dbPath: publication.dbPath, requirements: this.state.value.transition.ocpp });
        await this.hooks.verifyMqttHandover?.({ dbPath: publication.dbPath, requirements: this.state.value.transition.mqtt,
          token: body.token });
        await this.state.update({ transition: { ...this.state.value.transition, phase: 'staged' } });
        return this.state.claim();
      } finally { this.busy = false; }
    }
    if (operation === 'handover-activate') {
      if (this.state.value.transition?.token !== body.token || this.state.value.transition.phase !== 'staged') throw pairError('invalid_transition');
      if (this.busy) throw pairError('peer_busy');
      const remote = await this.peer.request('status', { claim: this.state.claim(), sync: publicSync(this.sync) });
      if (remote.claim?.role !== 'protected' || remote.claim.transition?.phase !== 'released'
        || remote.claim.nodeId !== this.state.value.transition.peerNodeId
        || remote.claim.epoch !== this.state.value.transition.epoch
        || remote.controlReleased !== true) throw pairError('invalid_transition');
      this.busy = true;
      try {
        const publication = await readReplicaPublication(this.config.snapshotDirectory);
        if (!publication || publication.generation !== this.state.value.accepted?.generation) throw pairError('verification_failed');
        await this.hooks.verifyHandover?.({ dbPath: publication.dbPath, requirements: this.state.value.transition.ocpp });
        await this.hooks.authorizeMqttHandover?.({ dbPath: publication.dbPath, requirements: this.state.value.transition.mqtt,
          token: body.token });
        await this.promote({ handover: true });
        return { ...this.state.claim(), accepted: this.state.value.accepted };
      }
      finally { this.busy = false; }
    }
    if (operation === 'release') {
      const donor = validateSnapshot(body.donor), metadata = validateSnapshot(body.metadata);
      if (!NODE_PATTERN.test(body.requestId ?? '')) throw pairError('invalid_request_id');
      const identity = { requestId: body.requestId, donorEpoch: donor.claim.epoch, donorDigest: donor.digest,
        donorBytes: donor.bytes, generation: metadata.generation, digest: metadata.digest,
        bytes: metadata.bytes, targetEpoch: metadata.claim.epoch, targetNodeId: metadata.claim.nodeId,
        verifyWithFullSnapshot: body.verifyWithFullSnapshot === true };
      const receipt = this.state.value.releaseReceipt;
      if (receipt?.requestId === body.requestId) {
        if (JSON.stringify(receipt.identity) !== JSON.stringify(identity) || this.state.value.role !== 'slave'
          || this.state.value.epoch !== donor.claim.epoch || this.state.value.everWritten
          || this.state.value.accepted?.epoch !== metadata.claim.epoch || this.state.value.accepted?.sequence < metadata.sequence)
          throw pairError('invalid_transition');
        const publication = await readReplicaPublication(this.config.snapshotDirectory);
        if (publication?.generation !== this.state.value.accepted?.generation || publication.digest !== this.state.value.accepted?.digest) throw pairError('verification_failed');
        await verifySnapshot(publication.dbPath,publication,this.abort.signal);
        return { ...this.state.claim(), accepted: this.state.value.accepted, releaseReceipt: identity, sync: publicSync(this.sync) };
      }
      if (this.busy || !['protected', 'slave'].includes(this.state.value.role)) throw pairError('protected_history');
      if (donor.claim.epoch !== this.state.value.epoch || donor.claim.nodeId !== this.state.value.nodeId ||
          metadata.claim.role !== 'master') throw pairError('authority_changed');
      // A donor that wrote again after the checked snapshot is never erased by
      // a stale recovery completion. The epoch changes on every promotion.
      this.busy = true;
      try {
        this.syncAbort?.abort(pairError('authority_changed')); await this.syncTask;
        if (this.state.value.release && !isDeepStrictEqual(this.state.value.release.identity, identity))
          throw pairError('invalid_transition');
        if (metadata.digestAlgorithm === JOURNAL_DIGEST) return await this.releaseJournal({ donor, metadata, identity,
          verification: body.verification, verifyWithFullSnapshot: body.verifyWithFullSnapshot === true });
        const preserved = await this.preservedReleaseSnapshot();
        const retainReplica = !this.state.value.everWritten || !this.state.value.activeDbPath
          || resolve(this.state.value.activeDbPath).startsWith(`${resolve(this.config.snapshotDirectory)}/`);
        const currentDonor = preserved ?? await this.exportSnapshot({ force: true, pin: retainReplica });
        if (currentDonor.digest !== donor.digest || currentDonor.bytes !== donor.bytes) {
          if (retainReplica && !preserved) await this.snapshots.unpin(currentDonor.generation);
          throw pairError('recovery_required');
        }
        // Former-master databases remain at their original paths. A protected
        // replica instead needs a pinned, self-contained copy: publication
        // retention otherwise deletes its unmatched history on the next sync.
        const { dbPath: retainedPath, ...preservedSnapshot } = currentDonor;
        await this.state.update({ role: 'protected', release: { epoch: metadata.claim.epoch, digest: metadata.digest, identity,
          ...(retainReplica ? { preservedSnapshot } : {}) }, reason: 'rejoining' });
        let result, acceptedUnchanged;
        const accepted = this.state.value.accepted;
        if (accepted?.generation === metadata.generation) {
          // Current seed acceptance replaces its byte digest with the journal
          // checkpoint digest. Resume this exact accepted release; republishing
          // the original seed would rewrite an already accepted generation.
          acceptedUnchanged = await this.replicaPublicationGuard(this.abort.signal);
          result = await readReplicaPublication(this.config.snapshotDirectory);
          if (!result || result.digestAlgorithm !== JOURNAL_DIGEST
            || !sameCheckpoint(accepted.checkpoint, metadata.checkpoint)
            || !sameCheckpoint(result.checkpoint, metadata.checkpoint)
            || !isDeepStrictEqual(result.claim, metadata.claim) || result.sequence !== metadata.sequence
            || result.bytes !== metadata.bytes || result.chunkBytes !== metadata.chunkBytes
            || result.sourceStartedAt !== metadata.sourceStartedAt || result.sourceAt !== metadata.sourceAt
            || result.dbPath !== join(resolve(this.config.snapshotDirectory), `snapshot-${metadata.generation}.sqlite`))
            throw pairError('verification_failed');
          await this.fullVerification(result.dbPath, metadata.checkpoint);
          const remote = await this.peer.request('status', { claim: this.state.claim(), sync: publicSync(this.sync) }, { signal: this.abort.signal });
          if (remote.claim?.role !== 'master' || remote.claim.epoch !== metadata.claim.epoch
            || remote.claim.nodeId !== metadata.claim.nodeId) throw pairError('authority_changed');
          await this.assertReplica(metadata.claim, { allowRelease: true });
          await acceptedUnchanged();
        } else result = await this.installReplica(metadata, { signal: this.abort.signal, allowRelease: true });
        if (body.verifyWithFullSnapshot === true) {
          if (!body.verification || !sameCheckpoint(body.verification.checkpoint, metadata.checkpoint))
            throw pairError('full_verification_checkpoint_mismatch');
          const actual = await this.fullVerification(result.dbPath, metadata.checkpoint);
          if (actual.digest !== body.verification.digest) throw pairError('full_verification_content_mismatch');
        }
        await this.peer.request('peer-ack',{checkpoint:result.checkpoint},{signal:this.abort.signal,timeoutMs:this.config.timeoutMs});
        await acceptedUnchanged?.();
        await this.hooks.closeReplica?.();
        await this.state.update({ role: 'slave', reason: null, release: null, transition: null, everWritten: false,
          activeDbPath: null, recovery: null, activationError: null, releaseReceipt: { requestId: body.requestId, identity } });
        this.sync = { state: 'ready', sourceAt: result.sourceAt, verifiedAt: result.verifiedAt, bytes: result.bytes,
          lastSuccessAt: this.clock(), error: null, transferredBytes: result.transferredBytes };
        this.error = null;
        await this.startReplica(result);
        // Retain the former primary database, including its SQLite sidecars.
        // Recovery intentionally excludes some datasets and may reject source
        // records. Rejoin replaces the selected replica, not the only original
        // evidence. A null activeDbPath fences these inactive files: later
        // promotion always selects the verified publication, never this history.
        return { ...this.state.claim(), accepted: this.state.value.accepted, releaseReceipt: identity, sync: publicSync(this.sync) };
      } finally { this.busy = false; }
    }
    throw pairError('invalid_action');
  }

  prepareShutdown() {
    this.stopping = true;
    clearTimeout(this.timer);
    this.abort.abort(pairError('stopped'));
    this.syncAbort?.abort(pairError('stopped'));
  }

  async close({ preserveState = false } = {}) {
    this.prepareShutdown();
    this.closed = true;
    this.activeAllowed = false;
    await Promise.allSettled([this.peer.close(), this.announcements?.close(), this.releaseTransport()]);
    await Promise.allSettled([this.polling, this.syncTask, this.demoting, ...this.localActions]);
    await this.lock;
    if (!preserveState) await this.state.close();
  }
}
