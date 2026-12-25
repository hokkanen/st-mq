import { randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { lstat, open, readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { durableJson, ownedDirectory, privateFile, replicationError } from '../replication/publication.js';
import { validCheckpoint } from '../replication/incremental.js';

export const NODE_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const ROLES = new Set(['master', 'slave', 'protected']);
export const pairError = replicationError;
const invalidState = () => Object.assign(pairError('invalid_pair_state'), {
  message: 'Saved pair state is incompatible or invalid. Preserve its files and database. Use Reset pairing → Start fresh in the dashboard, or configure a fresh pair directory for a deliberate new setup. Existing state was not replaced.',
});
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fields = (value, allowed) => record(value) && Object.keys(value).every(key => allowed.includes(key));
const sequence = value => Number.isSafeInteger(value) && value >= 0;
const lineagePoint = value => record(value) && NODE_PATTERN.test(value.epoch) && sequence(value.sequence);
const acceptedSnapshot = value => fields(value, ['epoch', 'sequence', 'generation', 'nodeId', 'digest', 'checkpoint'])
  && lineagePoint(value) && NODE_PATTERN.test(value.generation) && NODE_PATTERN.test(value.nodeId)
  && /^[a-f0-9]{64}$/.test(value.digest) && (value.checkpoint === undefined || validCheckpoint(value.checkpoint));
const stamp = value => fields(value, ['epoch', 'sequence', 'token']) && lineagePoint(value) && NODE_PATTERN.test(value.token);
function handoverTransition(value) {
  if (!record(value) || value.kind !== 'handover' || !NODE_PATTERN.test(value.token)
    || !NODE_PATTERN.test(value.peerNodeId)) return false;
  const common = ['kind', 'phase', 'token', 'peerNodeId'];
  if (value.phase === 'stopping') return fields(value, common);
  if (value.phase === 'released') return fields(value, [...common, 'generation']) && NODE_PATTERN.test(value.generation);
  // Integration owners verify the exact requirements against configuration and
  // fresh native evidence before activation. Saved handover state must preserve
  // their explicit null/object values, never manufacture absent requirements.
  return ['prepared', 'staged'].includes(value.phase) && fields(value, [...common, 'epoch', 'ocpp', 'mqtt'])
    && NODE_PATTERN.test(value.epoch) && ['ocpp', 'mqtt'].every(key => value[key] === null || record(value[key]));
}
const releaseIdentity = value => record(value)
  && ['requestId', 'donorEpoch', 'generation', 'targetEpoch', 'targetNodeId'].every(key => NODE_PATTERN.test(value[key]))
  && ['donorDigest', 'digest'].every(key => /^[a-f0-9]{64}$/.test(value[key]))
  && ['donorBytes', 'bytes'].every(key => Number.isSafeInteger(value[key]) && value[key] >= 512)
  && (value.verifyWithFullSnapshot === undefined || typeof value.verifyWithFullSnapshot === 'boolean')
  && Object.keys(value).every(key => ['requestId', 'donorEpoch', 'donorDigest', 'donorBytes',
    'generation', 'digest', 'bytes', 'targetEpoch', 'targetNodeId', 'verifyWithFullSnapshot'].includes(key));
const releaseRecord = (value, owner) => record(value) && owner.role === 'protected'
  && releaseIdentity(value.identity) && value.epoch === value.identity.targetEpoch && value.digest === value.identity.digest
  && value.identity.donorEpoch === owner.epoch
  && Object.keys(value).every(key => ['epoch', 'digest', 'identity', 'preservedSnapshot', 'journalRejoin'].includes(key))
  && (value.journalRejoin === undefined || record(value.journalRejoin) && validCheckpoint(value.journalRejoin.base)
    && validCheckpoint(value.journalRejoin.donor) && value.journalRejoin.retainedStorage === 'journal-branch'
    && (value.journalRejoin.branchId === undefined || NODE_PATTERN.test(value.journalRejoin.branchId))
    && (value.journalRejoin.transfer === undefined || record(value.journalRejoin.transfer)
      && isAbsolute(value.journalRejoin.transfer.path ?? '') && record(value.journalRejoin.transfer.metadata)
      && validCheckpoint(value.journalRejoin.transfer.metadata.base) && validCheckpoint(value.journalRejoin.transfer.metadata.target)))
  && (value.preservedSnapshot === undefined || record(value.preservedSnapshot)
    && validClaim(value.preservedSnapshot.claim) && value.preservedSnapshot.claim.role === 'protected'
    && value.preservedSnapshot.claim.nodeId === owner.nodeId && value.preservedSnapshot.claim.epoch === owner.epoch
    && NODE_PATTERN.test(value.preservedSnapshot.generation) && sequence(value.preservedSnapshot.sequence)
    && value.preservedSnapshot.digest === value.identity.donorDigest && value.preservedSnapshot.bytes === value.identity.donorBytes);
const resetRecord = (value, receipt = false) => record(value) && ['keep', 'fresh'].includes(value.mode)
  && NODE_PATTERN.test(value.requestId)
  && (receipt ? value.archiveDirectory === null || typeof value.archiveDirectory === 'string' && isAbsolute(value.archiveDirectory)
    : typeof value.backup === 'boolean' && NODE_PATTERN.test(value.originalNodeId)
      && (value.mode !== 'keep' || value.backup === false)
      && (value.backup ? (value.archiveDirectory === null || typeof value.archiveDirectory === 'string' && isAbsolute(value.archiveDirectory)) && value.storagePlan === null
        : value.archiveDirectory === null && (value.storagePlan === null || typeof value.storagePlan === 'string' && isAbsolute(value.storagePlan))))
  && (value.backup === undefined && receipt || typeof value.backup === 'boolean')
  && (value.originalNodeId === undefined && receipt || NODE_PATTERN.test(value.originalNodeId))
  && (value.storagePlan === undefined && receipt || value.storagePlan === null || typeof value.storagePlan === 'string' && isAbsolute(value.storagePlan))
  && Object.keys(value).every(key => (receipt
    ? ['mode', 'requestId', 'archiveDirectory', 'storagePlan', 'backup', 'originalNodeId', 'completedAt', 'backupCount', 'unavailableCount', 'unavailableReasons']
    : ['mode', 'requestId', 'archiveDirectory', 'storagePlan', 'backup', 'originalNodeId']).includes(key))
  && (!receipt || sequence(value.completedAt) && sequence(value.backupCount) && sequence(value.unavailableCount)
    && Array.isArray(value.unavailableReasons) && value.unavailableReasons.length <= 3
    && new Set(value.unavailableReasons).size === value.unavailableReasons.length
    && value.unavailableReasons.every(reason => ['history-unavailable', 'incompatible-database', 'invalid-database'].includes(reason))
    && (value.unavailableCount === 0 ? value.unavailableReasons.length === 0 : value.unavailableReasons.length > 0));
const STATE_FIELDS = new Set(['version', 'pairId', 'nodeId', 'platform', 'role', 'epoch', 'sequence', 'ancestors',
  'everWritten', 'bootstrapPending', 'accepted', 'activeDbPath', 'reason', 'transition', 'release', 'actions',
  'createdAt', 'updatedAt', 'activationError', 'pendingSnapshot', 'recovery', 'pendingStamp', 'dbStamp',
  'supersededPeer', 'releaseReceipt', 'reset', 'resetReceipt']);

/** Platform preference applies only to simultaneous active claims. */
export function compareAuthority(left, right) {
  if (!validClaim(left) || !validClaim(right)) throw pairError('invalid_claim');
  const rank = value => value.platform === 'hassio' ? 1 : 0;
  return rank(left) - rank(right) || (left.nodeId > right.nodeId ? 1 : left.nodeId < right.nodeId ? -1 : 0);
}

export function validClaim(value) {
  return record(value) && NODE_PATTERN.test(value.nodeId) && ['hassio', 'ubuntu'].includes(value.platform) &&
    ROLES.has(value.role) && NODE_PATTERN.test(value.epoch);
}

/** Every role change adds the epoch it ends, and the whole list is written and
 * sent with each synchronization. Handover needs a slave that already follows
 * the newest epoch, so only the latest entries can still identify a peer. */
const MAX_ANCESTORS = 64;
export const extendLineage = (ancestors, { epoch, sequence }) => [...ancestors ?? [], { epoch, sequence }].slice(-MAX_ANCESTORS);

export function acceptsLineage(accepted, claim) {
  if (!validClaim(claim)) return false;
  if (!accepted) return true;
  if (!lineagePoint(accepted) || !sequence(claim.sequence)) return false;
  if (accepted.epoch === claim.epoch) return claim.sequence >= accepted.sequence;
  return Array.isArray(claim.ancestors) && claim.ancestors.every(lineagePoint) && claim.ancestors.some(item =>
    item.epoch === accepted.epoch && item.sequence >= accepted.sequence);
}

export class PairState {
  constructor({ directory, pairId, platform, databasePath, clock = Date.now }) {
    this.directory = resolve(directory);
    this.path = join(this.directory, 'state.json');
    this.options = { pairId, platform, databasePath };
    this.clock = clock;
    this.queue = Promise.resolve();
  }

  async open({ allowInvalid = false } = {}) {
    // Reject retired role/state contracts before creating locks or changing files.
    let invalid = false;
    try { await this.readState(); }
    catch (error) {
      if (error.code !== 'ENOENT') {
        if (!allowInvalid) throw invalidState();
        invalid = true;
      }
    }
    await ownedDirectory(this.directory, '.st-mq-pair');
    const lockPath = join(this.directory, '.node-lock.sqlite');
    try { const file = await open(lockPath, 'wx', 0o600); await file.close(); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    await privateFile(lockPath);
    this.lock = new DatabaseSync(lockPath);
    try { this.lock.exec('PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS lock (id); BEGIN EXCLUSIVE'); }
    catch { this.lock.close(); this.lock = null; throw pairError('pair_already_running'); }
    if (invalid) {
      // The management page gets a noncontrolling, in-memory identity. No
      // fields from the rejected contract grant paths, history or authority.
      this.invalid = true;
      this.value = { version: 3, pairId: this.options.pairId, nodeId: randomUUID(), platform: this.options.platform,
        role: 'protected', epoch: randomUUID(), sequence: 0, ancestors: [], everWritten: true,
        bootstrapPending: false, accepted: null, activeDbPath: this.options.databasePath,
        reason: 'invalid_pair_state', activationError: 'invalid_pair_state', transition: null,
        release: null, actions: [], createdAt: this.clock() };
      return this.value;
    }
    try {
      const raw = await this.readState();
      this.value = raw;
      // A platform change is a configuration change, never a new node identity.
      if (raw.platform !== this.options.platform) await this.update({ platform: this.options.platform });
    } catch (error) {
      if (error.code !== 'ENOENT') { await this.close(); throw invalidState(); }
      let existing = false;
      try { existing = (await lstat(this.options.databasePath)).size > 0; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      const protectedExisting = existing;
      this.value = { version: 3, pairId: this.options.pairId, nodeId: randomUUID(),
        platform: this.options.platform, role: protectedExisting ? 'protected' : 'slave',
        epoch: randomUUID(), sequence: 0, ancestors: [], everWritten: existing,
        bootstrapPending: !existing,
        accepted: null, activeDbPath: this.options.databasePath, reason: protectedExisting ? 'unclassified_local_history' : null,
        transition: null, release: null, actions: [], createdAt: this.clock() };
      await this.update({});
    }
    return this.value;
  }

  async readState() {
    const raw = JSON.parse(await readFile(this.path, 'utf8'));
    return this.validate(raw);
  }

  validate(raw) {
    if (!record(raw) || Object.keys(raw).some(key => !STATE_FIELDS.has(key)) ||
      raw.version !== 3 || raw.pairId !== this.options.pairId || !validClaim(raw) ||
      (raw.transition !== null && !handoverTransition(raw.transition)) ||
      !sequence(raw.createdAt) || (raw.updatedAt !== undefined && !sequence(raw.updatedAt)) ||
      (raw.release != null && !releaseRecord(raw.release, raw)) ||
      (raw.releaseReceipt != null && (!record(raw.releaseReceipt) || !releaseIdentity(raw.releaseReceipt.identity)
        || raw.releaseReceipt.requestId !== raw.releaseReceipt.identity.requestId
        || Object.keys(raw.releaseReceipt).some(key => !['requestId', 'identity'].includes(key)))) ||
      (raw.reset != null && (!resetRecord(raw.reset) || raw.role !== 'protected' || raw.transition != null)) ||
      (raw.resetReceipt != null && !resetRecord(raw.resetReceipt, true)) ||
        !sequence(raw.sequence) || !Array.isArray(raw.ancestors) || !raw.ancestors.every(lineagePoint) ||
        !Array.isArray(raw.actions) || raw.actions.some(action => !record(action) ||
          !NODE_PATTERN.test(action.requestId) || !['handover', 'promote', 'check-recovery', 'recover', 'rejoin'].includes(action.name) ||
          !['running', 'complete', 'error'].includes(action.state)) || typeof raw.everWritten !== 'boolean' ||
        (raw.bootstrapPending !== undefined && typeof raw.bootstrapPending !== 'boolean') ||
        (raw.accepted != null && !acceptedSnapshot(raw.accepted)) ||
        (raw.activeDbPath != null && (typeof raw.activeDbPath !== 'string' || !isAbsolute(raw.activeDbPath))) ||
        ((raw.role === 'master' || raw.everWritten) && !raw.activeDbPath) ||
        [raw.dbStamp, raw.pendingStamp].some(value => value != null && !stamp(value)) ||
        (raw.supersededPeer != null && (!fields(raw.supersededPeer, ['nodeId', 'epoch']) || !NODE_PATTERN.test(raw.supersededPeer.nodeId) ||
          !NODE_PATTERN.test(raw.supersededPeer.epoch)))) throw invalidState();
    return raw;
  }

  update(patch) {
    if (this.invalid) return Promise.reject(invalidState());
    const operation = this.queue.then(async () => {
      const next = { ...this.value, ...(typeof patch === 'function' ? patch(this.value) : patch), updatedAt: this.clock() };
      this.validate(next);
      await durableJson(this.path, next);
      this.value = next;
      return next;
    });
    this.queue = operation.catch(() => {});
    return operation;
  }

  /** Original rejected bytes have already been archived by the explicit reset. */
  async beginReset(reset) {
    const next = { ...this.value, role: 'protected', reason: 'pairing_reset_pending', transition: null,
      activationError: null, release: null, reset, updatedAt: this.clock() };
    await this.queue;
    this.validate(next);
    await durableJson(this.path, next);
    this.value = next;
    this.invalid = false;
  }

  /** A deliberate reset creates a new authority identity, never an old claim. */
  async resetPairing({ activeDbPath, receipt }) {
    const operation = this.queue.then(async () => {
      const retained = Boolean(activeDbPath);
      const next = { version: 3, pairId: this.options.pairId, nodeId: randomUUID(),
        platform: this.options.platform, role: retained || receipt.mode === 'keep' ? 'protected' : 'slave',
        epoch: randomUUID(), sequence: 0, ancestors: [], everWritten: retained,
        bootstrapPending: !retained, accepted: null,
        activeDbPath: activeDbPath ?? this.options.databasePath,
        reason: receipt.mode === 'keep' ? 'pairing_reset' : null, activationError: null,
        transition: null, release: null, actions: [], createdAt: this.clock(), updatedAt: this.clock(),
        reset: null, resetReceipt: receipt };
      this.validate(next);
      await durableJson(this.path, next);
      this.value = next;
      return next;
    });
    this.queue = operation.catch(() => {});
    return operation;
  }

  claim() {
    const { nodeId, platform, role, epoch, sequence, ancestors, reason, transition } = this.value;
    return { nodeId, platform, role, epoch, sequence, ancestors, reason, transition: transition ?
      { kind: transition.kind, phase: transition.phase } : null };
  }

  async close() {
    await this.queue;
    if (this.lock) { this.lock.close(); this.lock = null; }
  }
}
