import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/storage/store.js';
import { PairManager } from '../src/pairing/manager.js';
import { testCompletionLimit } from '../scripts/lib/offline-test-profile.js';

const failure = code => Object.assign(new Error(code), { code });
const deferred = () => Promise.withResolvers();

async function fixture(t) {
  const directory = await mkdtemp('/tmp/stmq-startup-authority-'), nodes = [], events = [];
  t.after(async () => { await Promise.all(nodes.map(node => node.pair.close())); await rm(directory, { recursive: true, force: true }); });
  async function create(name, platform, { role = 'master', timeoutMs = testCompletionLimit(1000), startupInterfaceWait } = {}) {
    const databasePath = join(directory, `${name}.sqlite`);
    if (role === 'master') new Store(databasePath).close();
    const node = { name, owned: false, starts: 0, stopError: null, releaseError: null, releaseErrors: [], releases: 0, restore: [] };
    const pair = new PairManager({ config: { directory: join(directory, name), databasePath,
      snapshotDirectory: join(directory, `${name}-snapshots`), pairId: 'fixture-pair', platform,
      token: 'synthetic-startup-authority-token-0123456789abcdef', listenHost: '127.0.0.1', port: 0,
      peerUrl: 'http://127.0.0.1:1', timeoutMs, intervalMs: 60000, vip: {} },
    announcements: () => null, reportStartupFailure: () => {}, startupConfirmationMs: 1000, ...(startupInterfaceWait ? { startupInterfaceWait } : {}), vip: {
      acquire: async () => {
        assert.equal(nodes.some(other => other !== node && other.owned), false, 'no second host may acquire the address');
        node.owned = true; events.push(`${name}:acquire`);
      },
      release: async () => {
        node.releases++;
        const queued = node.releaseErrors.shift();
        if (queued || node.releaseError) throw failure(queued ?? node.releaseError);
        node.owned = false; events.push(`${name}:release`);
      },
      status: () => ({ owned: node.owned, ready: node.owned, error: node.releaseError }),
    }, hooks: {
      startPrimary: async () => { node.starts++; events.push(`${name}:start`); },
      stopControl: async ({ restore }) => { node.restore.push(restore); events.push(`${name}:stop`); if (node.stopError) throw failure(node.stopError); },
      startReplica: async () => {},
    } });
    node.pair = pair; nodes.push(node);
    await pair.init();
    if (role === 'master') await pair.state.update({ role: 'master', reason: null });
    node.start = async () => { await pair.start(); clearTimeout(pair.timer); return node; };
    node.follow = other => { pair.peer.peerUrl = `http://127.0.0.1:${other.pair.peer.server.address().port}`; };
    return node;
  }
  return { create, events };
}

test('a preferred saved master waits for the live peer to release control and address before starting', async t => {
  const f = await fixture(t), peer = await f.create('peer', 'ubuntu'); await peer.start();
  const returning = await f.create('returning', 'hassio'); returning.follow(peer);
  await returning.start();
  assert.equal(returning.pair.canControl(), true);
  assert.equal(peer.pair.canControl(), false);
  assert.equal(peer.pair.state.value.role, 'protected');
  assert.deepEqual(peer.restore, [false]);
  assert.ok(f.events.indexOf('peer:stop') < f.events.indexOf('returning:acquire'));
  assert.ok(f.events.indexOf('peer:release') < f.events.indexOf('returning:acquire'));
  assert.equal(returning.starts, 1);
});

test('a lower-priority saved master returns protected without opening equipment or acquiring the address', async t => {
  const f = await fixture(t), peer = await f.create('peer', 'hassio'); await peer.start();
  const returning = await f.create('returning', 'ubuntu'); returning.follow(peer);
  await returning.start();
  assert.equal(peer.pair.canControl(), true);
  assert.equal(returning.pair.state.value.role, 'protected');
  assert.equal(returning.starts, 0);
  assert.equal(f.events.includes('returning:acquire'), false);
});

test('a malformed saved transition cannot restart master control or acquire the address', async t => {
  const f = await fixture(t), node = await f.create('invalid-transition', 'ubuntu', { timeoutMs: 30 });
  await node.pair.state.close();
  const path = node.pair.state.path;
  const saved = JSON.parse(await readFile(path, 'utf8'));
  const bytes = JSON.stringify({ ...saved, transition: false });
  await writeFile(path, bytes);
  await node.pair.state.open({ allowInvalid: true });
  await node.start();
  assert.equal(node.starts, 0);
  assert.equal(node.pair.canControl(), false);
  assert.equal(node.pair.state.value.role, 'protected');
  assert.equal(f.events.includes('invalid-transition:acquire'), false);
  assert.equal(await readFile(path, 'utf8'), bytes, 'invalid authority evidence remains available for diagnosis');
});

test('simultaneous saved-master restarts agree on one winner without reciprocal fencing deadlock', async t => {
  const f = await fixture(t), high = await f.create('high', 'hassio'), low = await f.create('low', 'ubuntu');
  const listening = deferred(); let started = 0;
  for (const [node, peer] of [[high, low], [low, high]]) {
    const start = node.pair.peer.start.bind(node.pair.peer);
    node.pair.peer.start = async () => {
      const address = await start();
      peer.pair.peer.peerUrl = `http://127.0.0.1:${address.port}`;
      if (++started === 2) listening.resolve();
      await listening.promise;
      return address;
    };
  }
  await Promise.all([high.start(), low.start()]);
  assert.equal(high.pair.canControl(), true);
  assert.equal(low.pair.state.value.role, 'protected');
  assert.equal(high.starts, 1); assert.equal(low.starts, 0);
  assert.equal(f.events.filter(event => event.endsWith(':acquire')).length, 1);
});

test('a lost fencing acknowledgement after observing a master never authorizes startup', async t => {
  const f = await fixture(t), peer = await f.create('peer', 'ubuntu'); await peer.start();
  const returning = await f.create('returning', 'hassio'); returning.follow(peer);
  const request = returning.pair.peer.request.bind(returning.pair.peer);
  returning.pair.peer.request = async (operation, body, options) => {
    const result = await request(operation, body, options);
    if (body.claim) throw failure('peer_unavailable');
    return result;
  };
  await returning.start();
  assert.equal(returning.starts, 0); assert.equal(returning.pair.canControl(), false);
  assert.equal(returning.pair.state.value.reason, 'startup_authority_unconfirmed');
  assert.equal(peer.pair.state.value.role, 'protected');
});

test('a peer that still claims master cannot authorize the returning preferred master to activate', async t => {
  const f = await fixture(t), peer = await f.create('peer', 'ubuntu'); await peer.start();
  const returning = await f.create('returning', 'hassio');
  returning.pair.peer.request = () => peer.pair.handlePeer('status', {});
  await returning.start();
  assert.equal(returning.starts, 0);
  assert.equal(returning.pair.state.value.reason, 'startup_authority_unconfirmed');
  assert.equal(peer.pair.canControl(), true);
});

test('a non-master role without current release proof never authorizes startup', async t => {
  const f = await fixture(t), peer = await f.create('slave', 'ubuntu', { role: 'slave' }); await peer.start();
  const returning = await f.create('returning', 'hassio', { timeoutMs: 30 });
  returning.pair.peer.request = async () => {
    const { controlReleased, ...unconfirmed } = await peer.pair.handlePeer('status', {});
    return unconfirmed;
  };
  await returning.start();
  assert.equal(returning.starts, 0);
  assert.equal(returning.pair.state.value.role, 'protected');
  assert.equal(returning.pair.status().error, 'timed_out');
});

test('a slave starting before its network interface exists waits for it instead of becoming protected', async t => {
  const f = await fixture(t);
  const slave = await f.create('slave', 'ubuntu', { role: 'slave', startupInterfaceWait: { timeoutMs: 1000, retryMs: 1 } });
  slave.releaseErrors.push('vip_interface_missing', 'vip_interface_missing');
  await slave.start();
  assert.equal(slave.releases, 3);
  assert.equal(slave.pair.state.value.role, 'slave');
  assert.equal(slave.pair.status().error, null);
  assert.equal(slave.starts, 0);
});

test('a network interface that stays missing past the startup wait still protects the slave', async t => {
  const f = await fixture(t);
  const slave = await f.create('slave', 'ubuntu', { role: 'slave', startupInterfaceWait: { timeoutMs: 20, retryMs: 5 } });
  slave.releaseError = 'vip_interface_missing';
  await slave.start();
  assert.ok(slave.releases > 1);
  assert.equal(slave.pair.state.value.role, 'protected');
  assert.equal(slave.pair.state.value.reason, 'vip_release_failed');
  assert.equal(slave.pair.status().error, 'vip_interface_missing');
});

test('other address release failures protect the slave without waiting', async t => {
  const f = await fixture(t);
  const slave = await f.create('slave', 'ubuntu', { role: 'slave', startupInterfaceWait: { timeoutMs: 1000, retryMs: 1 } });
  slave.releaseError = 'vip_release_failed';
  await slave.start();
  assert.equal(slave.releases, 1);
  assert.equal(slave.pair.state.value.role, 'protected');
});

for (const problem of ['release', 'stop']) test(`failed peer ${problem} is reported instead of acknowledging startup fencing`, async t => {
  const f = await fixture(t), peer = await f.create('peer', 'ubuntu'); await peer.start();
  if (problem === 'release') peer.releaseError = 'vip_release_failed'; else peer.stopError = 'runtime_failed';
  const returning = await f.create('returning', 'hassio'); returning.follow(peer);
  await returning.start();
  assert.equal(returning.starts, 0);
  assert.equal(returning.pair.state.value.role, 'protected');
  assert.equal(peer.pair.canControl(), false);
  assert.equal((await peer.pair.handlePeer('status', {})).controlReleased, false);
  assert.equal(returning.pair.status().error, problem === 'release' ? 'vip_release_failed' : 'runtime_failed');
});

test('a saved master can start after a bounded silent-peer timeout with no observed competing claim', async t => {
  const f = await fixture(t), node = await f.create('master', 'ubuntu', { timeoutMs: 30 });
  let timedOut = false;
  node.pair.peer.request = async (operation, body, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { timedOut = true; reject(failure('timed_out')); }, { once: true });
  });
  await node.start();
  assert.equal(timedOut, true); assert.equal(node.pair.canControl(), true); assert.equal(node.starts, 1);
});

test('malformed or unauthenticated reachable peer responses cannot be treated as an offline slave', async t => {
  for (const response of ['malformed', 'authentication']) {
    const f = await fixture(t), node = await f.create(response, 'ubuntu');
    node.pair.peer.request = async () => {
      if (response === 'authentication') throw failure('peer_authentication_failed');
      return { claim: { role: 'slave' }, controlReleased: true };
    };
    await node.start();
    assert.equal(node.starts, 0);
    assert.equal(node.pair.state.value.role, 'protected');
  }
});

test('HTTP refusals, redirects and interrupted responses never become offline-master startup permission', async t => {
  for (const status of [302, 500, 503, 200]) {
    const server = createServer((request, response) => {
      request.resume(); response.writeHead(status, { Location: 'http://127.0.0.1:1/' });
      if (status === 200) response.flushHeaders(); else response.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    const f = await fixture(t), node = await f.create(`http-${status}`, 'ubuntu', { timeoutMs: 100 });
    node.pair.peer.peerUrl = `http://127.0.0.1:${server.address().port}`;
    await node.start();
    assert.equal(node.starts, 0);
    assert.equal(node.pair.state.value.role, 'protected');
    assert.equal(node.pair.status().error, status === 503 ? 'peer_busy' : 'peer_protocol_failed');
  }
});

test('a peer with an unfinished initial address release does not yet acknowledge control release', async t => {
  const f = await fixture(t), peer = await f.create('slave', 'ubuntu', { role: 'slave' });
  const entered = deferred(), resume = deferred(), release = peer.pair.vip.release;
  peer.pair.vip.release = async () => { entered.resolve(); await resume.promise; return release(); };
  const starting = peer.start();
  await entered.promise;
  assert.equal((await peer.pair.handlePeer('status', {})).controlReleased, false);
  resume.resolve(); await starting;
  assert.equal((await peer.pair.handlePeer('status', {})).controlReleased, true);
});

/** Model the address on the LAN interface separately from the helper's last result. */
function watchAddress(node) {
  const { pair } = node, address = '192.0.2.50', lan = { link: true, assigned: true, acquires: 0, releases: 0, failure: null };
  pair.config.vip = { interface: 'eth0', address, prefixLength: 24 };
  pair.interfaces = () => lan.link
    ? { eth0: [{ address: '192.0.2.10' }, ...(lan.assigned ? [{ address }] : [])] } : { lo: [{ address: '127.0.0.1' }] };
  const { acquire, release } = pair.vip;
  let error = null;
  pair.vip.acquire = async () => {
    lan.acquires++; error = lan.link ? lan.failure : 'vip_interface_missing';
    if (error) throw failure(error);
    await acquire(); lan.assigned = true;
  };
  pair.vip.release = async () => { lan.releases++; await release(); lan.assigned = false; };
  pair.vip.status = () => ({ owned: node.owned, ready: node.owned && !error, error });
  return lan;
}
test('a master starting before its network interface has an address waits, then asks the peer before acquiring', async t => {
  for (const promoted of [false, true]) {
    const f = await fixture(t), peer = await f.create('peer', 'hassio', { role: promoted ? 'master' : 'slave' }); await peer.start();
    const master = await f.create('master', 'ubuntu', { startupInterfaceWait: { timeoutMs: testCompletionLimit(1000), retryMs: 1 } });
    const lan = watchAddress(master), request = master.pair.peer.request.bind(master.pair.peer), { interfaces } = master.pair;
    let reads = 0;
    lan.link = false; lan.assigned = false; master.follow(peer);
    master.pair.interfaces = () => {
      if (++reads === 3) lan.link = true;
      // The link can be up before IPv4, which reaching the peer needs.
      return reads === 2 ? { eth0: [{ address: 'fe80::1' }] } : interfaces();
    };
    master.pair.peer.request = (...args) => { assert.equal(lan.link, true, 'the peer is asked once it can answer'); return request(...args); };
    await master.start();
    assert.equal(reads >= 3, true);
    assert.equal(master.pair.canControl(), !promoted);
    assert.deepEqual([master.starts, lan.acquires], promoted ? [0, 0] : [1, 1]);
    assert.equal(master.pair.state.value.role, promoted ? 'protected' : 'master');
  }
});

test('a network interface that stays missing past the startup wait still protects the master', async t => {
  const f = await fixture(t);
  const master = await f.create('master', 'ubuntu', { startupInterfaceWait: { timeoutMs: 20, retryMs: 5 } });
  const lan = watchAddress(master); lan.link = false; lan.assigned = false;
  await master.start();
  assert.equal(master.starts, 0);
  assert.equal(master.pair.state.value.reason, 'activation_failed');
  assert.equal(master.pair.status().error, 'vip_interface_missing');
});

test('a master starting before its local broker listens waits, then asks the peer before acquiring', async t => {
  for (const promoted of [false, true]) {
    const f = await fixture(t), peer = await f.create('peer', 'hassio', { role: promoted ? 'master' : 'slave' }); await peer.start();
    const master = await f.create('master', 'ubuntu', { startupInterfaceWait: { timeoutMs: testCompletionLimit(1000), retryMs: 1 } });
    const request = master.pair.peer.request.bind(master.pair.peer);
    let probes = 0;
    master.follow(peer);
    master.pair.hooks.preparePrimary = async () => { if (++probes < 3) throw failure('mqtt_upstream_unavailable'); };
    master.pair.peer.request = (...args) => { assert.equal(probes >= 3, true, 'the peer is asked after the broker wait'); return request(...args); };
    await master.start();
    assert.equal(master.pair.canControl(), !promoted);
    assert.equal(master.starts, promoted ? 0 : 1);
    assert.equal(master.pair.state.value.role, promoted ? 'protected' : 'master');
  }
});

test('a broker that stays missing, or another preparation failure, still protects the master', async t => {
  for (const [code, repeated] of [['mqtt_upstream_unavailable', true], ['mqtt_local_required', false]]) {
    const f = await fixture(t);
    const master = await f.create('master', 'ubuntu', { startupInterfaceWait: { timeoutMs: 20, retryMs: 5 } });
    let probes = 0;
    master.pair.hooks.preparePrimary = async () => { probes++; throw failure(code); };
    await master.start();
    assert.equal(master.starts, 0);
    assert.equal(probes > 2, repeated);
    assert.equal(master.pair.state.value.reason, 'activation_failed');
    assert.equal(master.pair.status().error, code);
  }
});

const addressStatus = node => node.pair.status().vip;

test('a master reports and restores an address removed by a LAN outage', async t => {
  const f = await fixture(t), master = await f.create('master', 'ubuntu'); await master.start();
  const lan = watchAddress(master);
  await master.pair.keepAddress();
  assert.equal(lan.acquires, 0, 'an assigned address is left alone');
  assert.deepEqual(addressStatus(master), { owned: true, ready: true, error: null });

  lan.link = false; lan.assigned = false;
  await master.pair.keepAddress(); await master.pair.keepAddress();
  assert.equal(lan.acquires, 0, 'nothing is assigned while the link is down');
  assert.deepEqual(addressStatus(master), { owned: false, ready: false, error: 'vip_interface_missing' });
  assert.equal(master.pair.canControl(), true);

  lan.link = true;
  await master.pair.keepAddress();
  assert.equal(lan.acquires, 1);
  assert.deepEqual(addressStatus(master), { owned: true, ready: true, error: null });
  assert.equal(master.starts, 1, 'restoring the address does not restart control');
});

test('a failed restoration stays visible and is retried, even after the link drops during it', async t => {
  const f = await fixture(t), master = await f.create('master', 'ubuntu'); await master.start();
  const lan = watchAddress(master); lan.assigned = false; lan.failure = 'vip_command_failed';
  await master.pair.keepAddress();
  assert.deepEqual(addressStatus(master), { owned: false, ready: false, error: 'vip_command_failed' });
  lan.failure = 'vip_interface_missing';
  await master.pair.keepAddress();
  lan.failure = null;
  await master.pair.keepAddress();
  assert.equal(lan.acquires, 3);
  assert.deepEqual(addressStatus(master), { owned: true, ready: true, error: null });
});

test('a peer promoted during the outage keeps the address when the former master returns', async t => {
  const f = await fixture(t), former = await f.create('former', 'ubuntu'); await former.start();
  const lan = watchAddress(former); lan.assigned = false; former.owned = false;
  const promoted = await f.create('promoted', 'hassio'); await promoted.start();
  former.owned = true; former.follow(promoted);
  former.pair.vip.acquire = async () => assert.fail('the returning computer must not claim the address');
  await former.pair.keepAddress(); await former.pair.demoting;
  assert.equal(former.pair.canControl(), false);
  assert.equal(former.pair.state.value.role, 'protected');
  assert.equal(lan.releases, 1);
  assert.equal(promoted.pair.canControl(), true);
});

test('a preferred master waits for the reachable peer to confirm release before taking the address back', async t => {
  const f = await fixture(t), master = await f.create('master', 'hassio'); await master.start();
  const lan = watchAddress(master); lan.assigned = false;
  const slave = await f.create('slave', 'ubuntu', { role: 'slave' }); await slave.start(); master.follow(slave);
  slave.pair.controlReleased = false;
  await master.pair.keepAddress();
  assert.equal(lan.acquires, 0);
  assert.equal(addressStatus(master).ready, false);
  slave.pair.controlReleased = true;
  await master.pair.keepAddress();
  assert.equal(lan.acquires, 1);
  assert.equal(addressStatus(master).ready, true);
});

test('slaves and computers releasing control never take the address back', async t => {
  const f = await fixture(t), slave = await f.create('slave', 'ubuntu', { role: 'slave' }); await slave.start();
  const idle = watchAddress(slave); idle.assigned = false; slave.owned = true;
  await slave.pair.keepAddress();
  assert.equal(idle.acquires, 0);
  slave.owned = false;

  const master = await f.create('master', 'hassio'); await master.start();
  const lan = watchAddress(master); lan.assigned = false;
  master.pair.state.value.transition = { kind: 'handover', phase: 'stopping', token: randomUUID(), peerNodeId: slave.pair.state.value.nodeId };
  await master.pair.keepAddress();
  assert.equal(lan.acquires, 0, 'a handover owns the release');
  master.pair.state.value.transition = null;

  const asked = deferred(), answer = deferred();
  master.pair.peer.request = async () => { asked.resolve(); await answer.promise; throw failure('peer_unavailable'); };
  const restoring = master.pair.keepAddress(); await asked.promise;
  const demoted = master.pair.demote('competing_master'); answer.resolve();
  await Promise.all([restoring, demoted]);
  assert.equal(lan.acquires, 0, 'a demotion during the peer check wins');
  assert.equal(master.owned, false);
});
