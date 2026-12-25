import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/storage/store.js';
import { PairManager } from '../src/pairing/manager.js';
import { publicPairError } from '../src/pairing/peer.js';
import { readReplicaPublication } from '../src/replication/publication.js';

async function manager(t, root, name, role, platform) {
  const databasePath = join(root, `${name}.sqlite`);
  if (role === 'master') new Store(databasePath).close();
  let owned = false;
  const pair = new PairManager({ config: { directory: join(root, name), snapshotDirectory: join(root, `${name}-replica`), databasePath,
    pairId: 'fixture-pair', token: 'synthetic-storage-failure-token-0123456789', platform, listenHost: '127.0.0.1', port: 0,
    peerUrl: 'http://127.0.0.1:1', timeoutMs: 30000, intervalMs: 60000, vip: {} }, announcements: () => null,
  reportStartupFailure: () => {}, reportPeerFailure: () => {},
  vip: { acquire: async () => { owned = true; }, release: async () => { owned = false; }, status: () => ({ owned, ready: owned }) },
  hooks: { startPrimary: async () => {}, startReplica: async () => {}, stopControl: async () => {}, closeReplica: async () => {} } });
  t.after(() => pair.close());
  await pair.init(); await pair.start(); clearTimeout(pair.timer);
  if (role === 'master') await pair.promote();
  return pair;
}

test('a full disk or an unavailable database file is not reported as failed verification', () => {
  for (const code of ['ENOSPC', 'EIO', 'EROFS']) assert.equal(publicPairError(Object.assign(Error(), { code })), 'storage_failed');
  for (const errcode of [5, 13, 14, 10 | 3 << 8]) assert.equal(publicPairError(Object.assign(Error(), { code: 'ERR_SQLITE_ERROR', errcode })), 'storage_failed');
  assert.equal(publicPairError(Object.assign(Error(), { code: 'ERR_SQLITE_ERROR', errcode: 11 })), 'database_integrity_failed');
  assert.equal(publicPairError(Object.assign(Error(), { code: 'verification_failed' })), 'verification_failed');
});

for (const side of ['slave', 'master'])
test(`mirroring resumes by itself after the ${side} could not write its database`, async t => {
  const root = await mkdtemp('/tmp/stmq-pair-storage-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const master = await manager(t, root, 'master', 'master', 'hassio'), slave = await manager(t, root, 'slave', 'slave', 'ubuntu');
  slave.peer.peerUrl = `http://127.0.0.1:${master.peer.server.address().port}`;
  master.peer.peerUrl = `http://127.0.0.1:${slave.peer.server.address().port}`;
  await slave.synchronize(master.state.claim()); assert.equal(slave.sync.state, 'ready');
  const store = new Store(master.state.value.activeDbPath), tag = randomUUID();
  store.event('synthetic-storage-failure', { tag }, 200); store.close();
  // The lineage stamp is the master's first write of a synchronization. Start
  // the lock after it, so the transfer worker itself meets the failure.
  const path = side === 'slave' ? (await readReplicaPublication(slave.config.snapshotDirectory)).dbPath : master.state.value.activeDbPath;
  const lock = new DatabaseSync(path), request = slave.peer.request.bind(slave.peer);
  slave.peer.request = async (operation, ...input) => {
    if (operation === 'peer-transfer' && !lock.isTransaction) lock.exec('BEGIN IMMEDIATE');
    return request(operation, ...input);
  };
  await slave.synchronize(master.state.claim());
  assert.equal(slave.sync.error, 'storage_failed');
  assert.equal(slave.state.value.role, 'slave', 'the intact copy needs no recovery review');
  lock.exec('ROLLBACK'); lock.close(); slave.peer.request = request;
  await slave.synchronize(master.state.claim());
  assert.equal(slave.sync.state, 'ready'); assert.equal(slave.sync.error, null);
  const copy = new Store((await readReplicaPublication(slave.config.snapshotDirectory)).dbPath, { readOnly: true });
  try { assert.equal(copy.events({ type: 'synthetic-storage-failure' }).length, 1); } finally { copy.close(); }
});
