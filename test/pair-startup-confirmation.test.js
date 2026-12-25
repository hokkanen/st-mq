import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../src/storage/store.js';
import { PairManager } from '../src/pairing/manager.js';
import { PairPeer } from '../src/pairing/peer.js';
import { testCompletionLimit } from '../scripts/lib/offline-test-profile.js';

const token = 'synthetic-startup-confirmation-token-0123456789';
const failure = code => Object.assign(new Error(code), { code });

async function fixture(t) {
  const directory = await mkdtemp('/tmp/stmq-startup-confirmation-'), nodes = [];
  t.after(async () => { await Promise.all(nodes.map(node => node.pair.close())); await rm(directory, { recursive: true, force: true }); });
  return async (name, platform, { role = 'master', timeoutMs = testCompletionLimit(1000), startupConfirmationMs = testCompletionLimit(10_000),
    clock, stop = async () => {}, release = async () => {} } = {}) => {
    const databasePath = join(directory, `${name}.sqlite`);
    if (role === 'master') new Store(databasePath).close();
    const node = { owned: false, starts: 0 };
    const pair = node.pair = new PairManager({ config: { directory: join(directory, name), databasePath,
      snapshotDirectory: join(directory, `${name}-snapshots`), pairId: 'fixture-pair', platform, token,
      listenHost: '127.0.0.1', port: 0, peerUrl: 'http://127.0.0.1:1', timeoutMs, intervalMs: 60000, vip: {} },
    announcements: () => null, reportStartupFailure: () => {}, reportPeerFailure: () => {}, startupConfirmationMs, ...(clock ? { clock } : {}),
    vip: {
      acquire: async () => {
        assert.equal(nodes.some(other => other !== node && other.owned), false, 'no second computer may take the address');
        node.owned = true;
      },
      release: async () => { await release(); node.owned = false; },
      status: () => ({ owned: node.owned, ready: node.owned, error: null }),
    }, hooks: { startPrimary: async () => { node.starts++; }, startReplica: async () => {}, stopControl: stop } });
    nodes.push(node);
    await pair.init();
    if (role === 'master') await pair.state.update({ role: 'master', reason: null });
    node.start = async () => { await pair.start(); clearTimeout(pair.timer); return node; };
    node.follow = other => { pair.peer.peerUrl = `http://127.0.0.1:${other.pair.peer.server.address().port}`; };
    return node;
  };
}

test('a returning preferred master waits longer than one request for the other master to stop its control', async t => {
  const create = await fixture(t);
  let stopped = false;
  const peer = await create('peer', 'ubuntu', { stop: async () => { await delay(900); stopped = true; } });
  await peer.start();
  const returning = await create('returning', 'hassio', { timeoutMs: 300 }); returning.follow(peer);
  await returning.start();
  assert.equal(stopped, true);
  assert.equal(returning.pair.canControl(), true, returning.pair.status().error);
  assert.equal(peer.pair.state.value.role, 'protected');
  assert.equal(peer.owned, false);
});

test('a saved master waits for a starting slave whose address release is slow', async t => {
  const create = await fixture(t);
  const slave = await create('slave', 'hassio', { role: 'slave', release: () => delay(900) });
  const starting = slave.start();
  while (!slave.pair.peer.server?.listening) await delay(5);
  const master = await create('master', 'ubuntu', { timeoutMs: 300 }); master.follow(slave);
  await master.start(); await starting;
  assert.equal(master.pair.canControl(), true, master.pair.status().error);
  assert.equal(slave.pair.state.value.role, 'slave');
});

test('refused and lost replies are asked again, and still never count as confirmation', async t => {
  for (const recovers of [true, false]) {
    const create = await fixture(t), slave = await create(`slave-${recovers}`, 'hassio', { role: 'slave' });
    await slave.start(); slave.pair.controlReleased = false;
    const master = await create(`master-${recovers}`, 'ubuntu', { startupConfirmationMs: recovers ? testCompletionLimit(10_000) : 400 });
    master.follow(slave);
    const request = master.pair.peer.request.bind(master.pair.peer), problems = ['stopped', null, 'peer_unavailable', 'peer_busy'];
    let requests = 0;
    master.pair.peer.request = async (...input) => {
      const problem = problems[requests++];
      if (problem) throw failure(problem);
      if (recovers && requests > problems.length) slave.pair.controlReleased = true;
      return request(...input);
    };
    await master.start();
    assert.ok(requests > problems.length);
    assert.equal(master.pair.canControl(), recovers);
    assert.equal(master.starts, recovers ? 1 : 0);
    assert.equal(master.pair.state.value.role, recovers ? 'master' : 'protected');
  }
});

test('computers whose clocks differ after a power cut still agree on their roles', async t => {
  const create = await fixture(t), slow = () => Date.now() - 3 * 3_600_000;
  const slave = await create('slave', 'ubuntu', { role: 'slave' }); await slave.start();
  const master = await create('master', 'hassio', { clock: slow }); master.follow(slave);
  await master.start();
  assert.equal(master.pair.canControl(), true, master.pair.status().error);
  const another = await fixture(t);
  const peer = await another('peer', 'ubuntu', { clock: slow }); await peer.start();
  const returning = await another('returning', 'hassio'); returning.follow(peer);
  await returning.start();
  assert.equal(returning.pair.canControl(), true, returning.pair.status().error);
  assert.equal(peer.pair.state.value.role, 'protected', 'the claim itself crosses the clock difference');
});

test('a clock difference admits only a status repeated in the peer time, not its late message or other operations', async t => {
  const handled = [];
  const server = new PairPeer({ token, pairId: 'fixture-pair', peerUrl: 'http://127.0.0.1:1', port: 0, listenHost: '127.0.0.1',
    clock: () => Date.now() + 3_600_000, handler: async operation => { handled.push(operation); return { done: true }; } });
  await server.start(); t.after(() => server.close());
  const client = new PairPeer({ token, pairId: 'fixture-pair', peerUrl: `http://127.0.0.1:${server.server.address().port}`, handler: async () => {} });
  t.after(() => client.close());
  const sent = [], fetchImpl = client.fetchImpl;
  client.fetchImpl = (url, options) => { sent.push(options.body); return fetchImpl(url, options); };
  await assert.rejects(client.request('handover-prepare'), { code: 'peer_clock_mismatch' });
  assert.deepEqual(handled, []); assert.equal(sent.length, 1);
  assert.deepEqual(await client.request('status'), { done: true });
  assert.deepEqual(handled, ['status']);
  for (const body of sent.slice(0, 2)) {
    const response = await fetchImpl(new URL('/v2/pair', client.peerUrl), { method: 'POST', body, headers: { 'Content-Type': 'application/json' } });
    assert.equal(response.ok, true); response.dispose();
  }
  assert.deepEqual(handled, ['status'], 'a repeated old message has no effect');
  const repeated = await fetchImpl(new URL('/v2/pair', client.peerUrl), { method: 'POST', body: sent[2], headers: { 'Content-Type': 'application/json' } });
  assert.equal(repeated.status, 401); repeated.dispose();
});
