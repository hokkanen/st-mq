import test from 'node:test';
import assert from 'node:assert/strict';
import { createPairActions as pairActions, createPairPanel, isPairManagementRequest, pairActionAllowed, pairAllowsControl,
  pairConfirmation, pairDisplay, pairIssueHelp, pairActionHelp } from '../chart/pair-status.js';
import { renderRecoveryReport } from '../chart/history-recovery-report.js';
import { isReadOnlyReplica, replicaDisplay, chartObservationTime } from '../chart/replica-status.js';

const now = Date.parse('2026-09-12T12:00:00Z');
const createPairActions = options => pairActions({ now: () => now, ...options });
const id = '11111111-1111-4111-8111-111111111111';
const nodeId = '22222222-2222-4222-8222-222222222222';
const previewId = 'a'.repeat(64);
const primary = (overrides = {}) => ({ nodeId, role: 'master', canControl: true, busy: false,
  peer: { reachable: true, role: 'slave' }, vip: { owned: true, ready: true },
  mqttFrontend: { listening: true, ready: true, connections: 0, error: null },
  recovery: { state: 'idle' }, actions: { 'check-recovery': true, recover: false, handover: true, promote: false, rejoin: false }, ...overrides });
const standby = (overrides = {}) => primary({ role: 'slave', canControl: false, vip: { owned: false },
  mqttFrontend: { listening: false, ready: false, connections: 0, error: null },
  actions: { promote: true }, ...overrides });
const preview = () => ({ previewId, status: 'checked', tables: [{ name: 'observations', count: 24 }], model: { status: 'not-assessed' } });
const emptyPreview = () => {
  const checkpoint = { databaseId: id, sequence: 15, hash: 'a'.repeat(64) };
  return { ...preview(), donorDigest: checkpoint.hash, incremental: { records: 0, base: checkpoint, checkpoint },
    tables: [{ name: 'observations', count: 0 }], sourceSummary: { checkedAt: now, categories: [{ name: 'temperatures', count: 0 }] } };
};
const completedReport = () => ({ status: 'complete', counts: { missing: 12, conflicts: 3, duplicates: 4, skipped: 5 },
  period: { from: now - 2 * 86400_000, to: now - 86400_000 }, model: { status: 'rebuilt', unsupported: 2 } });
const checked = () => primary({ peer: { reachable: true, role: 'protected' }, recovery: { state: 'ready', donorRole: 'protected', preview: preview() },
  actions: { 'check-recovery': true, recover: true, handover: false, promote: false, rejoin: true } });
const operation = (view, state = 'complete', action = 'check-recovery') => ({ ...view,
  uiOperation: { id, action, state, startedAt: now - 1000, ...(state === 'complete' ? { finishedAt: now } : {}) } });

test('a pairing success receipt expires from its original completion clock after reconnection', async () => {
  let clock = now;
  const storage = memoryStorage();
  storage.setItem('stmq-pair-pending', JSON.stringify({ action: 'handover', nodeId, requestId: id, confirmed: true }));
  const actions = createPairActions({ storage, now: () => clock, request: async () => ({
    nodeId, requestId: id, action: 'handover', state: 'complete', finishedAt: now - 86400_000 + 1 }) });
  await actions.update(standby());
  assert.match(actions.snapshot().message, /Operation completed/);
  clock += 2;
  await actions.update(standby());
  assert.equal(actions.snapshot().message, '');
  assert.equal(actions.snapshot().pending, null);
});

test('snapshot presentation tolerates peer clock uncertainty without negative ages or changing authority', () => {
  for (const lead of [1, 400, 60000]) {
    const sync = { state: 'verified', sourceAt: now + lead, verifiedAt: now + lead };
    for (const view of [standby({ sync }), primary({ peer: { reachable: true, role: 'slave', sync } })]) {
      const display = pairDisplay(view, { now });
      assert.doesNotMatch(display.sync + display.syncDetail + display.syncStat, /clock ahead|-1 min/);
      assert.match(display.syncStat, /0 min old/);
      assert.equal(pairAllowsControl({ topology: 'pair', pair: view }), view.role === 'master');
    }
  }
  assert.match(pairDisplay(standby({ sync: { sourceAt: now + 60001, verifiedAt: now + 60001 } }), { now }).syncStat, /clock ahead/);
});

test('optional verification stays saved while reload confirms the original operation without resubmission', async () => {
  const storage = memoryStorage(), sent = [];
  const first = createPairActions({ storage, requestId: () => id, confirm: () => true,
    request: async (_path, body) => { sent.push(body); throw new Error('disconnected'); } });
  first.update(primary()); await first.run('handover', { verifyWithFullSnapshot: true });
  const second = createPairActions({ storage, request: async (path, body) => {
    assert.equal(path, `/api/pair/action?nodeId=${nodeId}&requestId=${id}`); assert.equal(body, undefined);
    return { nodeId, requestId: id, action: 'handover', state: 'complete', finishedAt: now };
  } });
  assert.deepEqual(second.snapshot().pending, sent[0]);
  await second.update(primary());
  assert.equal(sent.length, 1); assert.equal(sent[0].verifyWithFullSnapshot, true);
  assert.equal(second.snapshot().pending, null);
});

test('pairing verification choices belong to their action and disclose the interruption before confirmation', async () => {
  for (const action of ['handover', 'promote']) {
    const { document, $ } = fixture(), requests = [], confirmations = [];
    const panel = createPairPanel({ document, now: () => now,
      confirm: message => { confirmations.push(message); return true; },
      request: async (_path, body) => { requests.push(body); return operation(action === 'handover' ? primary() : standby(), 'complete', action); } });
    panel.update(action === 'handover' ? primary() : standby());
    const select = $(`pairing-${action}-verification`);
    assert.equal(select.disabled, false);
    assert.match($(`pairing-${action}-verification-help`).textContent, /Checks.*readiness/);
    select.value = 'full'; select.listeners.get('change')();
    assert.equal(requests.length, 0, 'choosing verification does not start an operation');
    assert.match($(`pairing-${action}-verification-help`).textContent, action === 'handover' ? /lengthen the interruption to control/ : /cannot recover missing measurements/);
    $(`pairing-${action}`).listeners.get('click')();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests[0].verifyWithFullSnapshot, true);
    assert.match(confirmations[0], action === 'handover' ? /extend the time without controller operation/ : /may delay promotion/);
    panel.unavailable();
    assert.equal(select.disabled, true, 'verification choices lock with the operation during reconnect');
  }
});

test('snapshot age uses singular minutes on both computers', () => {
  for (const minutes of [0, 1, 2]) {
    const sync = { state: 'ready', sourceAt: now - minutes * 60_000, verifiedAt: now };
    const expected = `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} old`;
    assert(pairDisplay(standby({ sync }), { now }).sync.includes(expected));
    assert(pairDisplay(primary({ peer: { reachable: true, role: 'slave', sync } }), { now }).syncDetail.includes(expected));
  }
});

test('reset elapsed time belongs only to a running operation', () => {
  for (const state of ['complete', 'error']) {
    const view = standby({ uiOperation: { action: 'reset', state, startedAt: now - 120_000 } });
    assert.equal(pairDisplay(view, { now }).phase, '');
    assert.equal(pairDisplay(view, { now: now + 60_000 }).phase, '');
  }
  const running = standby({ uiOperation: { action: 'reset', state: 'running', startedAt: now - 120_000,
    progress: { phase: 'reset-backup', processed: 0, total: 1 } } });
  assert.match(pairDisplay(running, { now }).phase, /0 \/ 1 backups completed.*120 s elapsed/);
});

test('source checkpoint failures explain a fresh review without suggesting history resets', () => {
  assert.match(pairIssueHelp({ error: 'journal_peer_conflict' }), /Preserve both histories.*check the other computer again/);
  assert.match(pairIssueHelp({ error: 'journal_peer_conflict' }), /Do not reset pairing/);
  assert.match(pairIssueHelp({ error: 'recovery_required' }), /no longer matches.*Check the other computer again/);
});

test('historical slave checks do not contradict unavailable, stale or failed current mirroring', () => {
  for (const peer of [{}, { reachable: false, role: 'slave' }, { reachable: true, role: 'slave', sync: { state: 'stale' } },
    { reachable: true, role: 'slave', sync: { state: 'error' } },
    { reachable: true, role: 'slave', sync: { state: 'ready', sourceAt: now + 60_001, verifiedAt: now } }]) {
    const view = primary({ peer, recovery: { state: 'ready', donorRole: 'slave', preview: preview() } });
    const display = pairDisplay(view, { now });
    assert.match(display.recovery, /earlier source check.*valid slave snapshot/);
    assert.doesNotMatch(display.recovery, /No recovery needed/);
    assert.equal(display.recoveryTone, 'attention');
    assert.doesNotMatch(display.attention, /No recovery needed/);
    const { document, $ } = fixture();
    createPairPanel({ document, request: async () => {}, now: () => now }).update(view);
    assert.equal($('pairing-history-result-title').textContent, 'Earlier source check');
    assert.equal($('pairing-history-result').hidden, false);
    assert.equal($('pairing-history-result').dataset.tone, 'attention');
  }
});

test('shared-checkpoint rejoin discloses retained journal changes without claiming a full database copy', () => {
  for (const discardUnrecovered of [true, false]) {
    const message = pairConfirmation('rejoin', { incremental: true, discardUnrecovered });
    assert.match(pairConfirmation('rejoin', { incremental: true, discardUnrecovered, verifyWithFullSnapshot: true }),
      /A full database check is selected.*matching checkpoint.*may take longer/);
    assert.match(message, /inactive journal branch/); assert.match(message, /no automatic expiry/);
    assert.doesNotMatch(message, /full database-sized copy|previous database is retained/);
  }
});

test('handover mismatch remains visible in the collapsed alert and operation message after refresh', () => {
  const { document, $ } = fixture();
  const panel = createPairPanel({ document, request: async () => {}, now: () => now });
  const view = primary({ error: 'mqtt_source_contract_mismatch' });
  panel.update(view);
  assert.match($('pairing-attention').textContent, /different equipment or integration definitions/);
  assert.match($('pairing-message').textContent, /same current build/);
  assert.match(pairActionHelp(view).handover, /same current build/);
  assert.equal(view.canControl, true);
  assert.match(pairIssueHelp({ uiOperation: { nodeId, action: 'handover', state: 'error', errorCode: view.error } }), /same current build/);
  panel.update(view);
  assert.match($('pairing-message').textContent, /same current build/);
  panel.update(primary({ uiOperation: { nodeId, action: 'handover', state: 'error', errorCode: view.error } }));
  assert.match($('pairing-message').textContent, /same current build/);
});

test('schema failures explain deliberate recovery without suggesting broker fixes', () => {
  const mismatch = pairIssueHelp({ role: 'protected', error: 'database_schema_mismatch' });
  assert.match(mismatch, /database schema does not match/);
  assert.match(mismatch, /Reset pairing → Start fresh/);
  assert.match(mismatch, /Preserve the existing files.*compatible backup/);
  assert.equal(pairIssueHelp({ role: 'slave', sync: { state: 'error', error: 'database_schema_mismatch' } }), mismatch);
  const malformed = pairIssueHelp({ role: 'protected', error: 'database_schema_invalid' });
  assert.match(malformed, /database structure/);
  assert.match(malformed, /intact current-schema backup/);
  for (const error of ['database_schema_mismatch', 'database_schema_invalid']) {
    const summary = pairDisplay({ role: 'protected', reason: 'activation_failed', error }).summary;
    assert.match(summary, /database/);
    assert.doesNotMatch(summary, /retry promotion|recover gaps/i, 'an incompatible schema needs an explicit fresh setup or current backup');
  }
  for (const text of [mismatch, malformed, pairIssueHelp({ error: 'runtime_failed' })])
    assert.doesNotMatch(text, /MQTT|credentials/);
});

test('incompatible algorithms, state and integrity errors remain distinct and block generic recovery advice', () => {
  for (const [error, explanation] of [['database_algorithm_mismatch', /different learning algorithm/],
    ['database_state_incompatible', /Saved application state is incompatible/], ['database_integrity_failed', /integrity check/]]) {
    const view = standby({ role: 'protected', reason: 'activation_failed', error });
    assert.match(pairDisplay(view).summary, explanation);
    assert.doesNotMatch(pairDisplay(view).summary, /retry promotion|recover gaps/);
    const { document, $ } = fixture();
    createPairPanel({ document, request: async () => {} }).update(view);
    assert.match($('pairing-standby-help').textContent, /does not convert or repair/);
    const failed = primary({ peer: { reachable: true, role: 'protected' },
      recovery: { state: 'error', donorRole: 'protected', error } });
    assert.match(pairActionHelp(failed).rejoin, /Mirroring stays blocked.*failed/);
    assert.match(pairActionHelp(failed).rejoin, explanation);
  }
});

test('unsupported pending delivery guidance preserves files and requires its matching application', () => {
  const view = primary({ sync: { state: 'error', error: 'journal_peer_format_incompatible' } });
  const help = pairIssueHelp(view);
  assert.match(help, /Preserve the database and staging files/);
  assert.match(help, /acknowledge.*matching application/);
  assert.match(help, /Do not reset history/);
});

test('the master displays a connected slave synchronization failure without mislabeling it local history', () => {
  const peer = { reachable: true, role: 'slave', sync: { state: 'error', error: 'database_algorithm_mismatch' } };
  assert.match(pairIssueHelp(primary({ peer })), /different learning algorithm/);
  assert.equal(pairIssueHelp(primary({ peer: { ...peer, reachable: false } })), '');
  assert.doesNotMatch(pairIssueHelp({ error: 'snapshot_failed' }), /Local history/);
  assert.match(pairIssueHelp({ error: 'snapshot_failed' }), /source computer/);
  assert.doesNotMatch(pairIssueHelp(primary({ peer: { ...peer, sync: { state: 'error', error: '/private/path' } } })), /private/);
});

test('remote database failures keep the active master summary while their source and error remain visible', () => {
  const error = 'database_algorithm_mismatch';
  for (const view of [
    primary({ peer: { reachable: true, role: 'slave', sync: { state: 'error', error } } }),
    primary({ peer: { reachable: true, role: 'protected' }, recovery: { state: 'error', donorRole: 'protected', error } }),
    primary({ error, peer: { reachable: true, role: 'protected' },
      uiOperation: { nodeId, action: 'check-recovery', state: 'error', errorCode: error },
      recovery: { state: 'error', donorRole: 'protected', error } }),
  ]) {
    const { document, $ } = fixture();
    createPairPanel({ document, request: async () => {} }).update(view);
    assert.match($('pairing-summary').textContent, /This computer is the master.*Equipment control follows its current permissions/);
    assert.doesNotMatch($('pairing-summary').textContent, /different learning algorithm|database|incompatible/i);
    assert.match($('pairing-sync').textContent, /other computer/i);
    assert.match($('pairing-message').textContent, /different learning algorithm/);
    assert.equal($('pairing-panel').dataset.tone, 'attention');
  }
});

test('MQTT listener status distinguishes socket connections from fresh device readiness', () => {
  const waiting = pairDisplay(primary({ mqttFrontend: { listening: false, ready: false, connections: 0, error: null } }));
  assert.match(waiting.broker, /listener is not ready/);
  assert.equal(waiting.brokerTone, 'attention');
  assert.equal(waiting.tone, 'attention');
  const listening = pairDisplay(primary({ mqttFrontend: { listening: true, ready: true, connections: 3, error: null } }));
  assert.match(listening.broker, /3 connections/);
  assert.match(listening.broker, /requires fresh reports/);
  assert.match(pairIssueHelp({ error: 'mqtt_frontend_unavailable' }), /port 1883/);
  assert.match(pairIssueHelp({ error: 'mqtt_upstream_unavailable' }), /local MQTT broker/);
  assert.match(pairIssueHelp({ error: 'mqtt_handover_not_ready' }), /matching MQTT transport/);
});

test('MQTT address ownership cannot substitute for current listener evidence or invent connection counts', () => {
  const unconfirmed = pairDisplay(primary({ mqttFrontend: undefined }), { now });
  assert.match(unconfirmed.broker, /listener readiness is unconfirmed/);
  assert.equal(unconfirmed.brokerTone, 'attention');
  assert.doesNotMatch(unconfirmed.broker, /listener active|0 connections/);
  for (const connections of [undefined, null, -1]) {
    const display = pairDisplay(primary({ mqttFrontend: { listening: true, ready: true, connections } }), { now });
    assert.match(display.broker, /listener active/);
    assert.doesNotMatch(display.broker, /\d+ connections/);
  }
  assert.match(pairDisplay(primary()).broker, /0 connections/);
  assert.match(pairDisplay(primary({ mqttFrontend: { listening: true, ready: true, connections: 1 } })).broker, /1 connection\./);
  const failed = pairDisplay(primary({ mqttFrontend: { listening: false, ready: false, connections: 0, error: 'mqtt_upstream_unavailable' } }));
  assert.match(failed.broker, /local MQTT broker could not be reached/);
  assert.match(failed.attention, /MQTT listener needs attention/);
  assert.equal(failed.brokerTone, 'attention');
  assert.equal(failed.error, true);
  assert.doesNotMatch(pairDisplay(primary({ mqttFrontend: { error: 'private transport error' } })).broker, /private/);
});

test('peer outages describe mirroring and local role without suggesting a slave controls equipment', () => {
  for (const peer of [{ reachable: false, role: 'slave' }, { reachable: false }]) {
    const display = pairDisplay(primary({ peer }), { now });
    assert.equal(display.attention, 'Other computer unavailable · mirroring cannot be confirmed.');
    assert.match(display.summary, /does not stop control/);
    assert.doesNotMatch(display.attention, /controlling|stopped/);
  }
  const slave = pairDisplay(standby({ peer: { reachable: false, role: 'master' } }), { now });
  assert.match(slave.attention, /this slave remains read-only/);
  assert.match(pairConfirmation('promote'), /unreachable computer may still be controlling equipment/i,
    'The old master must still be fenced before explicit promotion');
});

function memoryStorage() {
  const values = new Map();
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
}

test('sign-out clears uncertain pairing work and a late reply cannot change the next login', async () => {
  for (const outcome of ['resolve', 'reject']) {
    const storage = memoryStorage();
    let settle;
    const actions = createPairActions({ storage, requestId: () => id, confirm: () => true,
      request: () => new Promise((resolve, reject) => { settle = outcome === 'resolve'
        ? () => resolve(operation(primary(), 'running', 'handover')) : () => reject(new Error('late transport failure')); }) });
    await actions.update(primary());
    const sending = actions.run('handover');
    await new Promise(resolve => setImmediate(resolve));
    assert.notEqual(storage.getItem('stmq-pair-pending'), null);
    actions.clear();
    assert.equal(storage.getItem('stmq-pair-pending'), null);
    assert.equal(actions.snapshot().view, null);
    await actions.update(standby());
    const nextLogin = actions.snapshot();
    settle();
    assert.equal(await sending, false);
    assert.deepEqual(actions.snapshot(), nextLogin);
  }
});

test('sign-out cancels open pairing consent and does not submit it after a replacement login', async () => {
  let consent, writes = 0;
  const actions = createPairActions({ requestId: () => id,
    confirm: () => new Promise(resolve => { consent = resolve; }), request: async () => { writes++; } });
  await actions.update(primary());
  const sending = actions.run('handover');
  actions.clear();
  await actions.update(primary());
  consent(true);
  assert.equal(await sending, false);
  assert.equal(writes, 0);
  assert.equal(actions.snapshot().busy, false);
  assert.equal(actions.snapshot().pending, null);
});

test('paired controls require confirmed primary authority while recovery keeps normal control available', () => {
  assert.equal(pairAllowsControl({ role: 'master' }), true);
  for (const pair of [{}, standby(), standby({ role: 'protected' }), primary({ canControl: false }), primary({ transition: { kind: 'handover' } })]) {
    const status = { role: 'master', topology: 'pair', pair };
    assert.equal(pairAllowsControl(status), false);
    assert.equal(isReadOnlyReplica(status), true, 'a stale primary dashboard cannot enable controls after authority loss');
  }
  assert.equal(pairAllowsControl({ topology: 'pair', pair: primary({ busy: true, recovery: { state: 'recovering' } }) }), true);
  assert.equal(isReadOnlyReplica({ role: 'slave', topology: 'pair', pair: primary() }), true, 'a promoted viewer waits for fresh primary runtime status');
});

test('a standalone authority loser remains readable and its chart stops at authority loss rather than an older outgoing backup', () => {
  const stoppedAt = now - 60000;
  const status = { role: 'master', now, controlAuthority: { state: 'protected', stoppedAt },
    sync: { sourceAt: now - 86400_000, verifiedAt: now - 86000_000 }, observations: {} };
  assert.equal(isReadOnlyReplica(status), true);
  assert.equal(chartObservationTime(status, now), stoppedAt);
  const display = replicaDisplay(status);
  assert.equal(display.available, true);
  assert.equal(display.snapshotAt, stoppedAt);
  assert.match(display.summary, /control is stopped/);
  assert.doesNotMatch(display.summary, /first verified|automatically/);
  assert.equal(display.verifiedAt, null, 'an earlier outgoing backup cannot verify the local stopped controller database');
});

test('the read-only POST exception is limited to known pair operations in pair topology', () => {
  const status = { role: 'slave', topology: 'pair', pair: standby() }, body = { nodeId, action: 'promote', requestId: id };
  assert.equal(isPairManagementRequest('/api/pair/action', body, status), true);
  for (const path of ['/api/temporary', '/api/settings/reload', '/api/pair/action/other', '/api/pair'])
    assert.equal(isPairManagementRequest(path, body, status), false);
  assert.equal(isPairManagementRequest('/api/pair/action', { ...body, action: 'control' }, status), false);
  assert.equal(isPairManagementRequest('/api/pair/action', { ...body, requestId: 'invalid' }, status), false);
  assert.equal(isPairManagementRequest('/api/pair/action', body, { topology: 'standalone', pair: null }), false);
  assert.equal(isPairManagementRequest('/api/pair/action', body, { topology: 'mirror', role: 'slave' }), false);
  assert.equal(isPairManagementRequest('/api/pairing/action', body, status), false, 'retired API path never grants management access');
  assert.equal(isPairManagementRequest('/api/pair/action', body, undefined), false);
});

test('pair display distinguishes protected history, peer outages, broker readiness and sync progress without exposing errors', () => {
  assert.equal(pairDisplay(null), null);
  const protectedView = standby({ role: 'protected', reason: 'private diagnostic', error: 'private error',
    peer: { reachable: false, lastSeenAt: now - 120000, url: 'private peer URL' }, vip: { error: 'private broker diagnostic' } });
  const display = pairDisplay(protectedView, { now });
  assert.equal(display.state, 'protected');
  assert.match(display.summary, /history is preserved/);
  assert.match(display.sync, /blocked/);
  assert.match(display.peer, /Last seen/);
  assert.match(display.broker, /needs attention/);
  assert.doesNotMatch(JSON.stringify(display), /private/);
  const copied = replicaDisplay({ role: 'slave', now, topology: 'pair', pair: protectedView,
    sync: { sourceAt: now - 86400_000, verifiedAt: now - 86000_000 } });
  assert.match(copied.summary, /explicitly resolves recovery/);
  assert.doesNotMatch(copied.summary, /automatically/);
  assert.match(pairDisplay(primary({ peer: { reachable: false } })).summary, /does not stop control/);
  assert.match(pairDisplay(standby({ sync: { state: 'syncing', phase: 'verifying' } })).sync, /Verifying/);
  assert.match(pairDisplay(standby({ sync: { sourceAt: now - 180000, verifiedAt: now - 120000, bytes: 1e6 } }), { now }).sync, /3 minutes old/);
  assert.match(pairDisplay(primary({ transition: { kind: 'handover', phase: 'quiescing' } })).phase, /Finishing control/);
});

test('OCPP handover refusal explains local readiness without displaying diagnostics', () => {
  const view = primary({ error: 'ocpp_handover_not_ready',
    uiOperation: { state: 'error', error: 'private charger password' } });
  const display = pairDisplay(view, { now });
  assert.match(display.attention, /same charger endpoint, credentials and authorization tags/);
  assert.match(display.attention, /OCPP port is available/);
  assert.match(display.summary, /This computer is the master/);
  assert.match(pairActionHelp(view).handover, /not ready to accept the local charger connection/);
  assert.doesNotMatch(JSON.stringify(display), /private charger password/);
});

test('management capability flags are restricted by role, transition, operation and checked donor identity', () => {
  assert.equal(pairActionAllowed(primary(), 'handover'), true);
  assert.equal(pairActionAllowed(standby(), 'promote'), true);
  assert.equal(pairActionAllowed(standby({ role: 'protected' }), 'promote'), true);
  assert.equal(pairActionAllowed(primary({ actions: { promote: true } }), 'promote'), false);
  assert.equal(pairActionAllowed(standby({ actions: { recover: true } }), 'recover'), false);
  assert.equal(pairActionAllowed(primary({ actions: { recover: true } }), 'recover'), false);
  assert.equal(pairActionAllowed(checked(), 'recover'), true);
  const retired = { ...checked(), recovery: { state: 'ready', donorRole: 'protected',
    preview: { previewId, counts: { missing: 12 }, model: { status: 'rebuild-required' } } } };
  assert.equal(pairActionAllowed(retired, 'recover'), false, 'A retired full-merge preview cannot authorize recovery');
  assert.equal(pairActionAllowed(retired, 'rejoin'), false, 'A retired preview cannot authorize discarding history');
  for (const invalid of ['invalid', id, 'A'.repeat(64)]) {
    const view = { ...checked(), recovery: { state: 'ready', donorRole: 'protected', preview: { previewId: invalid } } };
    assert.equal(pairActionAllowed(view, 'recover'), false, 'Only the current checked content hash permits recovery');
    assert.equal(pairActionAllowed(view, 'rejoin'), false, 'An unsupported preview cannot permit replacement');
  }
  assert.equal(pairActionAllowed(primary({ recovery: { state: 'complete', donorRole: 'protected' }, actions: { rejoin: true } }), 'rejoin'), true);
  for (const change of [{ busy: true }, { transition: { kind: 'handover' } }, { uiOperation: { state: 'running' } }, { role: 'unknown' }])
    assert.equal(pairActionAllowed(primary(change), 'handover'), false);
});

test('force promotion requires explicit confirmation and never becomes an automatic retry', async () => {
  const requests = [], confirmations = [];
  const actions = createPairActions({ requestId: () => id, request: async (...args) => { requests.push(args); return operation(primary()); },
    confirm: text => { confirmations.push(text); return false; } });
  actions.update(standby({ role: 'protected' }));
  assert.equal(await actions.run('promote'), false);
  assert.equal(requests.length, 0);
  assert.match(confirmations[0], /unreachable computer may still be controlling/i);
  assert.equal(actions.snapshot().pending, null);
  assert.match(pairConfirmation('rejoin'), /previous database is retained inactive/);
  for (const discardUnrecovered of [false, true]) {
    const warning = pairConfirmation('rejoin', { discardUnrecovered, donorBytes: 128 * 1024 ** 2 });
    assert.match(warning, /additional full database-sized copy/);
    assert.match(warning, /128 MiB/);
    assert.match(warning, /no automatic expiry/);
    assert.match(warning, /accumulate copies/);
  }
});

test('first setup explains explicit master selection while both fresh computers remain read-only slaves', async () => {
  const fresh = standby({ bootstrapPending: true, sync: { state: 'waiting' } });
  const display = pairDisplay(fresh, { now });
  assert.equal(display.state, 'slave');
  assert.match(display.summary, /Both computers start as read-only slaves/);
  assert.match(display.summary, /explicitly promote one computer to master/);
  assert.match(pairActionHelp(fresh).promote, /other computer is not already master/);
  const confirmations = [], requests = [];
  const controller = createPairActions({ requestId: () => id,
    confirm: message => { confirmations.push(message); return false; },
    request: async (...args) => requests.push(args) });
  controller.update(fresh);
  assert.equal(await controller.run('promote'), false);
  assert.match(confirmations[0], /first master.*other computer is not already master.*Only one computer may be master/);
  assert.equal(requests.length, 0);
  const { document, $ } = fixture();
  const panel = createPairPanel({ document, request: async () => {}, now: () => now });
  panel.update(fresh);
  assert.match($('pairing-standby-help').textContent, /No master is selected automatically/);
  assert.equal($('pairing-promote').disabled, false);
});

test('an asynchronous accepted operation stays pending until its matching completion and blocks duplicate clicks', async () => {
  let resolve;
  const bodies = [];
  const actions = createPairActions({ requestId: () => id, request: (path, body) => { bodies.push(body); return new Promise(done => { resolve = done; }); } });
  actions.update(primary());
  const first = actions.run('check-recovery');
  assert.equal(await actions.run('check-recovery'), false);
  assert.equal(bodies.length, 1);
  resolve(operation(primary(), 'running'));
  assert.equal(await first, true);
  assert.equal(actions.snapshot().pending.requestId, id, 'HTTP 202 is not a completion');
  assert.match(actions.snapshot().message, /Waiting for its completion/);
  actions.update({ ...checked(), uiOperation: { id: previewId, state: 'complete' } });
  assert.notEqual(actions.snapshot().pending, null, 'a different operation cannot acknowledge this request');
  actions.update(operation(checked()));
  assert.equal(actions.snapshot().pending, null);
  assert.match(actions.snapshot().message, /Source check complete/);
});

test('confirmed recovery sends the exact checked preview identity and server confirmation field', async () => {
  let body, confirmation;
  const actions = createPairActions({ requestId: () => id, confirm: text => { confirmation = text; return true; },
    request: async (path, payload) => { assert.equal(path, '/api/pair/action'); body = payload; return operation(primary(), 'running', 'recover'); } });
  actions.update(checked());
  assert.equal(await actions.run('recover'), true);
  assert.deepEqual(body, { nodeId, action: 'recover', requestId: id, confirmed: true, previewId });
  assert.match(confirmation, /Existing master data wins/);
});

test('an uncertain promotion automatically reads its original result after reload without promoting again', async () => {
  const storage = memoryStorage(), requests = [];
  const first = createPairActions({ storage, requestId: () => id, confirm: () => true, request: async (path, body) => {
    requests.push(body); throw new TypeError('synthetic private transport details');
  } });
  first.update(standby()); assert.equal(await first.run('promote'), false);
  const restored = createPairActions({ storage, confirm: () => { throw new Error('No new action'); }, request: async (path, body) => {
    assert.equal(body, undefined); assert.equal(path, `/api/pair/action?nodeId=${nodeId}&requestId=${id}`);
    return { nodeId, requestId: id, action: 'promote', state: 'complete', finishedAt: now };
  } });
  assert.equal(requests.length, 1);
  await restored.update(primary());
  assert.equal(requests.length, 1); assert.equal(restored.snapshot().pending, null);
  assert.match(restored.snapshot().message, /Operation completed/);
});

test('a durable completion resolves an uncertain operation after the server has restarted', async () => {
  const storage = memoryStorage();
  const first = createPairActions({ storage, requestId: () => id, request: async () => { throw new TypeError('response lost'); } });
  first.update(primary()); await first.run('check-recovery');
  const restored = createPairActions({ storage, request: async () => { throw new Error('should not send another request'); } });
  restored.update({ ...checked(), recentActions: [{ requestId: id, name: 'check-recovery', state: 'complete', finishedAt: now }] });
  assert.equal(restored.snapshot().pending, null);
  assert.match(restored.snapshot().message, /Source check complete/);
});

test('a disconnected panel and a role change during confirmation both prevent new actions', async () => {
  let resolveConfirmation;
  let requests = 0;
  const actions = createPairActions({ requestId: () => id, confirm: () => new Promise(resolve => { resolveConfirmation = resolve; }),
    request: async () => { requests++; } });
  actions.update(standby()); actions.unavailable();
  assert.equal(await actions.run('promote'), false);
  actions.update(standby());
  const promotion = actions.run('promote');
  actions.update(primary()); resolveConfirmation(true);
  assert.equal(await promotion, false);
  assert.equal(requests, 0);
});

test('rejected actions clear pending IDs, and asynchronous failures expose only fixed messages', async () => {
  const actions = createPairActions({ requestId: () => id, request: async () => {
    throw Object.assign(new Error('synthetic private server details'), { status: 409 });
  } });
  actions.update(primary());
  await actions.run('check-recovery');
  assert.equal(actions.snapshot().pending, null);
  assert.match(actions.snapshot().message, /readiness changed/);
  assert.doesNotMatch(actions.snapshot().message, /private/);
  const accepted = createPairActions({ requestId: () => id, request: async () => (operation(primary(), 'running')) });
  accepted.update(primary()); await accepted.run('check-recovery');
  accepted.update({ ...operation(primary(), 'error'), error: 'private error' });
  assert.equal(accepted.snapshot().pending, null);
  assert.equal(accepted.snapshot().error, true);
  assert.doesNotMatch(accepted.snapshot().message, /private/);
});

test('pair action refusals show only marked authored messages and retain uncertain request identities', async () => {
  for (const reason of ['A paired operation is already running.',
    'Confirm that temporary equipment changes have been resolved before starting fresh.']) {
    const storage = memoryStorage();
    const actions = createPairActions({ storage, requestId: () => id, request: async () => {
      throw Object.assign(new Error(reason), { status: 409, code: 'pair_action_rejected' });
    } });
    actions.update(primary());
    assert.equal(await actions.run('check-recovery'), false);
    assert.equal(actions.snapshot().message, reason);
    assert.equal(actions.snapshot().pending, null);
    assert.equal(storage.getItem('stmq-pair-pending'), null);
  }
  for (const status of [408, 429, 503]) {
    const storage = memoryStorage();
    const actions = createPairActions({ storage, requestId: () => id, request: async () => {
      throw Object.assign(new Error('Synthetic private uncertain outcome'), { status, code: 'pair_action_rejected' });
    } });
    actions.update(primary());
    assert.equal(await actions.run('check-recovery'), false);
    assert.equal(actions.snapshot().pending.requestId, id);
    assert.equal(JSON.parse(storage.getItem('stmq-pair-pending')).requestId, id);
    assert.match(actions.snapshot().message, /checked automatically/i);
    assert.doesNotMatch(actions.snapshot().message, /private/);
  }
});

test('matching durable pair receipts outrank delayed rejection, transport failure and acceptance replies', async () => {
  for (const state of ['complete', 'error']) for (const reply of ['rejected', 'unconfirmed', 'accepted']) {
    let resolve, reject, refreshed = 0;
    const storage = memoryStorage();
    const actions = createPairActions({ storage, requestId: () => id,
      request: () => new Promise((done, fail) => { resolve = done; reject = fail; }),
      afterMutation: () => { refreshed++; } });
    actions.update(primary());
    const request = actions.run('check-recovery');
    const receipt = { ...checked(), ...(state === 'error' ? { error: 'vip_release_failed' } : {}),
      recentActions: [{ requestId: id, name: 'check-recovery', state }] };
    actions.update(receipt);
    const confirmed = actions.snapshot();
    assert.equal(confirmed.pending, null);
    if (reply === 'accepted') resolve(operation(primary(), 'running'));
    else reject(Object.assign(new Error('A delayed refusal must not replace the durable result'), {
      status: reply === 'rejected' ? 409 : 503, code: 'pair_action_rejected',
    }));
    assert.equal(await request, true);
    assert.equal(actions.snapshot().message, confirmed.message);
    assert.equal(actions.snapshot().error, state === 'error');
    assert.equal(actions.snapshot().view, receipt, 'A delayed reply cannot replace newer roles or recovery evidence');
    assert.equal(actions.snapshot().pending, null);
    assert.equal(storage.getItem('stmq-pair-pending'), null);
    assert.equal(refreshed, 1);
  }
});

function fixture() {
  class Element {
    constructor(tag = 'div') { this.tagName = tag; this.dataset = {}; this.hidden = false; this.disabled = false; this.children = []; this.attributes = {}; this.textContent = ''; this.listeners = new Map();
      this.classes = new Set(); this.classList = { toggle: (name, on) => on ? this.classes.add(name) : this.classes.delete(name) }; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    setAttribute(name, value) { this.attributes[name] = value; }
    focus() { if (!this.disabled) document.activeElement = this; }
    showModal() { this.open = true; }
    close() { this.open = false; this.listeners.get('close')?.(); }
  }
  const nodes = new Map();
  const document = { createElement: tag => new Element(tag), getElementById: id => {
    if (!nodes.has(id)) nodes.set(id, new Element()); return nodes.get(id);
  } };
  return { document, $: document.getElementById };
}
const allText = root => [root.textContent, ...root.children.map(allText)].join(' ');

test('the compact status separates master connectivity from slave snapshot verification and exposes important progress', () => {
  const sync = { sourceAt: now - 180000, verifiedAt: now - 120000, bytes: 1e6 };
  const master = pairDisplay(primary({ sync }), { now });
  assert.equal(master.peerStat, 'Other computer connected');
  assert.match(master.syncStat, /waiting|unconfirmed|unknown/i);
  assert.doesNotMatch(master.syncStat, /MQTT|3 min old/);
  assert.doesNotMatch(master.sync, /Last snapshot/);
  assert.match(master.syncDetail, /connection alone does not confirm/);
  const slave = pairDisplay(standby({ sync }), { now });
  assert.equal(slave.syncStat, 'Snapshot 3 min old');
  assert.match(slave.syncDetail, /Last snapshot identity verified/);
  assert.match(pairDisplay(checked()).attention, /Source checked/);
  assert.match(pairDisplay(primary({ uiOperation: { state: 'running', progress: { phase: 'rebuilding' } } })).attention, /Rebuilding the model/);
  const complete = pairDisplay(primary({ peer: { reachable: true, role: 'protected' }, recovery: { state: 'complete', donorRole: 'protected' }, uiOperation: { state: 'complete', progress: { phase: 'publishing', processed: 12 } } }));
  assert.equal(complete.phase, '', 'a completed operation must not keep showing its old progress');
  assert.match(complete.attention, /Recovery complete/);
  assert.match(pairDisplay(standby({ role: 'protected' })).syncStat, /blocked/);
  assert.match(pairDisplay(standby({ peer: { reachable: true, role: 'master' }, sync: { state: 'error' } })).attention, /no verified snapshot is available yet/);
});

test('normal pairing and informational comparisons stay neutral while current operations show progress', () => {
  const sync = { state: 'ready', sourceAt: now - 60_000, verifiedAt: now - 30_000 };
  const peer = { reachable: true, role: 'slave', sync, lastSeenAt: now, syncReceivedAt: now };
  for (const view of [primary({ peer }),
    standby({ peer: { reachable: true, role: 'master', lastSeenAt: now }, sync }),
    primary({ peer, recovery: { state: 'ready', donorRole: 'slave', preview: preview() } }),
    primary({ peer, recovery: { state: 'resolved', report: {} } })]) {
    const display = pairDisplay(view, { now });
    assert.equal(display.tone, 'neutral');
    assert.equal(display.roleTone, 'neutral');
    assert.equal(display.peerTone, 'neutral');
    assert.equal(display.syncTone, 'neutral');
    assert.equal(display.recoveryTone, 'neutral');
    assert.equal(display.error, false);
  }
  for (const view of [primary({ peer, recovery: { state: 'checking' },
    uiOperation: { state: 'running', action: 'check-recovery', progress: { phase: 'checking' } } }),
    primary({ peer, recovery: { state: 'recovering' },
      uiOperation: { state: 'running', action: 'recover', progress: { phase: 'rebuilding' } } }),
    primary({ peer: { ...peer, sync: { ...sync, state: 'syncing' } } }),
    standby({ peer: { reachable: true, role: 'master' }, sync: { ...sync, state: 'syncing', phase: 'verifying' } }),
    primary({ peer, transition: { kind: 'handover', phase: 'quiescing' } })]) {
    const display = pairDisplay(view, { now });
    assert.equal(display.tone, 'progress');
    assert.equal(display.error, false);
  }
});

test('protected decisions and uncertain completion need attention without being operation failures', () => {
  for (const view of [standby({ role: 'protected' }), checked(),
    primary({ peer: { reachable: true, role: 'protected' }, recovery: { state: 'complete', donorRole: 'protected' } }),
    primary({ recovery: { state: 'complete', donorRole: 'protected',
      pendingRelease: { requestId: id, previewId, discardUnrecovered: false } } })]) {
    const display = pairDisplay(view, { now });
    assert.equal(display.tone, 'attention');
    assert.equal(display.error, false, 'A decision awaiting review is distinct from a failed operation');
  }
  const protectedDisplay = pairDisplay(standby({ role: 'protected' }), { now });
  assert.equal(protectedDisplay.roleTone, 'attention');
  assert.equal(protectedDisplay.syncTone, 'attention');
  assert.equal(pairDisplay(checked(), { now }).recoveryTone, 'attention');
});

test('running protected recovery shows progress while the blocked mirror remains visible', () => {
  const view = primary({ peer: { reachable: true, role: 'protected' },
    recovery: { state: 'recovering', donorRole: 'protected' },
    uiOperation: { state: 'running', action: 'recover', progress: { phase: 'rebuilding' } } });
  const display = pairDisplay(view, { now });
  assert.equal(display.tone, 'attention');
  assert.equal(display.syncTone, 'attention');
  assert.equal(display.recoveryTone, 'progress');
  assert.equal(display.attentionTone, 'progress');
  assert.match(display.attention, /Rebuilding the model/);
  const failed = pairDisplay({ ...view, vip: { error: 'vip_failed' } }, { now });
  assert.equal(failed.attentionTone, 'attention');
  assert.doesNotMatch(failed.attention, /Rebuilding the model/);
});

test('reported stale snapshots and competing master roles require review without inventing failures', () => {
  const sync = { state: 'stale', sourceAt: now - 60_000, verifiedAt: now - 30_000 };
  const stale = pairDisplay(standby({ peer: { reachable: true, role: 'master' }, sync }), { now });
  assert.equal(stale.tone, 'attention');
  assert.equal(stale.syncTone, 'attention');
  assert.equal(stale.error, false);
  assert.match(stale.attention, /stale|old|age/i);
  const competing = pairDisplay(primary({ peer: { reachable: true, role: 'master',
    sync: { state: 'error', sourceAt: now - 60_000, verifiedAt: now - 30_000 } } }), { now });
  assert.equal(competing.tone, 'attention');
  assert.equal(competing.peerTone, 'attention');
  assert.equal(competing.syncTone, 'attention');
  assert.equal(competing.error, false, 'A master’s old replica error is not a current slave synchronization failure');
  assert.match(competing.attention, /both.*master|also.*master|two.*master/i);
  assert.doesNotMatch(competing.syncStat, /snapshot.*min old|Sync needs attention/i);
});

test('compact master status reports mirroring evidence independently of the active MQTT address', () => {
  const sync = { state: 'ready', sourceAt: now - 60_000, verifiedAt: now - 30_000 };
  const peer = { reachable: true, role: 'slave', sync, lastSeenAt: now, syncReceivedAt: now };
  const healthy = pairDisplay(primary({ peer }), { now });
  assert.match(healthy.syncStat, /snapshot.*1 min old/i);
  assert.doesNotMatch(healthy.syncStat, /MQTT|up.to.date|synchronized/i);
  for (const [change, expected] of [
    [{ sync: { ...sync, state: 'error' } }, /sync.*attention|sync.*problem/i],
    [{ role: 'protected' }, /blocked|protected/i],
    [{ reachable: false }, /unknown|unavailable|unconfirmed/i],
  ]) {
    const display = pairDisplay(primary({ peer: { ...peer, ...change } }), { now });
    assert.match(display.syncStat, expected);
    assert.equal(display.syncTone, 'attention');
    assert.equal(display.tone, 'attention');
    assert.match(display.broker, /Device MQTT listener active/);
    assert.equal(display.brokerTone, 'neutral');
  }
});

test('current synchronization failures and lost contact take precedence over historical recovery results', () => {
  const sync = { state: 'ready', sourceAt: now - 60_000, verifiedAt: now - 30_000 };
  for (const recovery of [{ state: 'resolved', report: {} },
    { state: 'ready', donorRole: 'slave', preview: preview() }]) {
    const failed = pairDisplay(primary({ recovery, peer: { reachable: true, role: 'slave', sync: { ...sync, state: 'error' } } }), { now });
    assert.equal(failed.tone, 'attention');
    assert.match(failed.attention, /sync.*problem|sync.*attention/i);
    assert.doesNotMatch(failed.attention, /comparison complete|recovery complete/i);
    const unavailable = pairDisplay(primary({ recovery, peer: { reachable: false, role: 'slave', sync } }), { now });
    assert.equal(unavailable.peerTone, 'attention');
    assert.equal(unavailable.tone, 'attention');
    assert.match(unavailable.attention, /unavailable|lost contact|not reachable/i);
    assert.doesNotMatch(unavailable.attention, /comparison complete|recovery complete/i);
  }
});

test('unknown contact and incomplete snapshot evidence never appear verified or offline', () => {
  const unknown = pairDisplay(primary({ peer: {} }), { now });
  assert.match(unknown.peerStat, /checking|unknown|unconfirmed/i);
  assert.doesNotMatch(unknown.peerStat, /connected|offline|unavailable/i);
  const unavailable = pairDisplay(primary({ peer: { reachable: false } }), { now });
  assert.match(unavailable.peerStat, /unavailable/i);
  assert.doesNotMatch(unavailable.peerStat, /offline/i);
  for (const sync of [{ sourceAt: now - 60_000 }, { verifiedAt: now - 30_000 }]) {
    for (const view of [standby({ sync }), primary({ peer: { reachable: true, role: 'slave', sync } })]) {
      const display = pairDisplay(view, { now });
      assert.doesNotMatch(display.syncStat, /min old|verified snapshot/i);
      assert.match(display.syncStat, /waiting|unknown|unconfirmed/i);
    }
  }
});

test('reconnecting pairing panel replaces current connectivity claims and restores them only after a status update', () => {
  const { document, $ } = fixture();
  const panel = createPairPanel({ document, request: async () => {}, now: () => now });
  const view = primary({ peer: { reachable: true, role: 'slave', lastSeenAt: now, syncReceivedAt: now,
    sync: { state: 'ready', sourceAt: now - 60_000, verifiedAt: now - 30_000 } } });
  panel.update(view);
  assert.match($('pairing-peerStat').textContent, /connected/i);
  assert.match($('pairing-syncStat').textContent, /snapshot.*1 min old/i);
  panel.unavailable();
  assert.equal($('pairing-panel').dataset.attention, 'true');
  assert.equal($('pairing-attention').dataset.tone, 'attention');
  assert.match($('pairing-attention').textContent, /connection.*lost/i);
  assert.doesNotMatch($('pairing-peerStat').textContent, /connected/i);
  assert.doesNotMatch($('pairing-syncStat').textContent, /snapshot.*min old|MQTT active/i);
  assert.equal($('pairing-handover').disabled, true);
  panel.update(view);
  assert.equal($('pairing-panel').dataset.attention, 'false');
  assert.match($('pairing-peerStat').textContent, /connected/i);
  assert.match($('pairing-syncStat').textContent, /snapshot.*1 min old/i);
  assert.equal($('pairing-handover').disabled, false);
  panel.update({ ...view, peer: { reachable: true, role: 'protected' },
    recovery: { state: 'recovering', donorRole: 'protected' },
    uiOperation: { state: 'running', action: 'recover', progress: { phase: 'rebuilding' } } });
  panel.unavailable();
  assert.match($('pairing-recovery').textContent, /^Last reported:.*Recovering/i);
});

test('recovery and skipping it both require a successful checked preview, including after a failed recheck', async () => {
  const controller = createPairActions({ request: async () => { throw new Error('must not send an unchecked operation'); }, confirm: () => true });
  for (const recovery of [{ state: 'idle' }, { state: 'checking', preview: preview() }, { state: 'error', preview: preview() }, { state: 'ready' }]) {
    const view = primary({ recovery, actions: { recover: true, rejoin: true } });
    controller.update(view);
    assert.equal(await controller.run('recover'), false);
    assert.equal(await controller.run('rejoin'), false);
  }
  assert.match(pairActionHelp(primary()).recover, /Check the other computer’s history first/);
  assert.match(pairActionHelp(primary({ recovery: { state: 'error' } })).recover, /new check/);
  assert.equal(pairActionAllowed(checked(), 'rejoin'), true);
});

test('skip recovery requires its own warning and sends the exact checked preview with explicit discard consent', async () => {
  const sent = [], warnings = [];
  let accept = false;
  const controller = createPairActions({ requestId: () => id, confirm: message => { warnings.push(message); return accept; },
    request: async (path, body) => { sent.push(body); return operation(primary(), 'running', 'rejoin'); } });
  controller.update(checked());
  assert.equal(await controller.run('rejoin'), false);
  assert.equal(sent.length, 0);
  assert.match(warnings[0], /does not determine how much history is missing/);
  assert.match(warnings[0], /previous database is retained inactive/);
  assert.match(warnings[0], /never reused automatically/);
  accept = true;
  assert.equal(await controller.run('rejoin'), true);
  assert.deepEqual(sent[0], { nodeId, action: 'rejoin', requestId: id, confirmed: true, discardUnrecovered: true, previewId });
});

test('checked empty protected history offers plain resume, preserves verification failure, and sends no discard consent', async () => {
  const source = emptyPreview(), view = { ...checked(), peer: { reachable: true, role: 'protected', reason: 'snapshot_verification_failed' },
    recovery: { state: 'ready', donorRole: 'protected', preview: source } };
  const sent = [], warnings = [];
  const actions = createPairActions({ requestId: () => id, confirm: message => { warnings.push(message); return true; },
    request: async (_path, body) => { sent.push(body); return operation(primary(), 'running', 'rejoin'); } });
  actions.update(view);
  assert.equal(pairActionAllowed(view, 'recover'), false, 'even a stale positive server capability cannot show empty recovery');
  assert.equal(await actions.run('recover'), false);
  assert.equal(await actions.run('rejoin', { verifyWithFullSnapshot: true }), true);
  assert.deepEqual(sent, [{ nodeId, action: 'rejoin', requestId: id, confirmed: true, previewId, verifyWithFullSnapshot: true }]);
  assert.match(warnings[0], /No additional history needs recovery.*Verify the other computer.*transaction checkpoint is confirmed/);
  assert.match(warnings[0], /A full database check is selected/);
  assert.doesNotMatch(warnings[0], /skip|discard|unmatched|divergent|retained|must be complete/i);
  const { document, $ } = fixture(); createPairPanel({ document, request: async () => {}, now: () => now }).update(view);
  assert.equal($('pairing-history-recovery').textContent, 'Review history');
  assert.equal($('pairing-rejoin').textContent, 'Resume mirroring');
  assert.equal($('pairing-rejoin').disabled, false);
  assert.equal($('pairing-rejoin').dataset.tone, 'neutral');
  assert.equal($('pairing-rejoin-help').textContent, 'Verify the other computer and bring it up to date with this master.');
  assert.match($('pairing-sync').textContent, /paused after a failed database check/);
  assert.match($('pairing-recovery').textContent, /No additional history to recover/);
  assert.doesNotMatch($('pairing-recovery').textContent, /not yet been assessed/);
});

test('an empty resume cancelled by a changed source cannot turn into an unconfirmed discard', async () => {
  let answer, sent = 0;
  const actions = createPairActions({ confirm: () => new Promise(resolve => { answer = resolve; }), request: async () => { sent++; } });
  actions.update({ ...checked(), recovery: { state: 'ready', donorRole: 'protected', preview: emptyPreview() } });
  const request = actions.run('rejoin');
  actions.update(checked()); answer(true);
  assert.equal(await request, false); assert.equal(sent, 0);
  assert.match(actions.snapshot().message, /preview changed/);
});

test('empty resume retains consent across reload and only explicitly retries an acknowledged saved release', async () => {
  const storage = memoryStorage(), sent = [];
  const view = { ...checked(), recovery: { state: 'ready', donorRole: 'protected', preview: emptyPreview() } };
  const first = createPairActions({ storage, requestId: () => id, confirm: () => true,
    request: async (_path, body) => { sent.push(body); throw new TypeError('response lost'); } });
  first.update(view); await first.run('rejoin', { verifyWithFullSnapshot: true });
  const second = createPairActions({ storage, request: async (_path, body) => {
    assert.equal(body, undefined); return { nodeId, requestId: id, action: 'rejoin', state: 'error' };
  } });
  assert.deepEqual(second.snapshot().pending, sent[0]); await second.update(primary());
  assert.equal(sent.length, 1); assert.equal(second.snapshot().pending, null);
  const third = createPairActions({ requestId: () => { throw Error('Use original request'); }, confirm: () => { throw Error('Already confirmed'); },
    request: async (_path, body) => { sent.push(body); return operation(primary(), 'complete', 'rejoin'); } });
  third.update(primary({ recovery: { state: 'ready', donorRole: 'protected', preview: { ...preview(), previewId: 'b'.repeat(64) },
    pendingRelease: { requestId: id, previewId, discardUnrecovered: false, verifyWithFullSnapshot: true } }, actions: { rejoin: true } }));
  assert.equal(await third.run('rejoin'), true); assert.deepEqual(sent[1], sent[0]);
});

test('malformed saved empty-resume consent cannot be translated into an authorized request', () => {
  for (const fields of [{ previewId: 'invalid' }, { previewId, discardUnrecovered: false }, { previewId, discardUnrecovered: 'false' }]) {
    const storage = memoryStorage(); storage.setItem('stmq-pair-pending', JSON.stringify({ nodeId, action: 'rejoin', requestId: id, confirmed: true, ...fields }));
    assert.equal(createPairActions({ storage, request: async () => {} }).snapshot().pending, null);
  }
});

test('uncertain or unsupported-only inventories cannot silently resume without recovery consent', async () => {
  for (const source of [{ ...emptyPreview(), unsupported: [{ name: 'charging_reports', count: 1 }] },
    { ...emptyPreview(), sourceSummary: { checkedAt: now, categories: [] } }, { ...emptyPreview(), incremental: { records: 0 } }]) {
    const view = { ...checked(), recovery: { state: 'ready', donorRole: 'protected', preview: source } };
    const sent = [];
    const actions = createPairActions({ confirm: () => true, request: async (_path, body) => { sent.push(body); return operation(primary(), 'complete', 'rejoin'); } });
    actions.update(view); await actions.run('rejoin');
    assert.equal(sent[0].discardUnrecovered, true);
    assert.doesNotMatch(pairActionHelp(view).rejoin, /No additional history|Verify the other computer and bring it/);
  }
});

test('a replaced preview cancels recovery or discard confirmation before sending a request', async () => {
  for (const action of ['recover', 'rejoin']) {
    let resolve;
    const controller = createPairActions({ confirm: () => new Promise(done => { resolve = done; }),
      request: async () => { throw new Error('must not send a stale confirmation'); } });
    controller.update(checked());
    const result = controller.run(action);
    controller.update({ ...checked(), recovery: { state: 'ready', donorRole: 'protected', preview: { ...preview(), previewId: 'b'.repeat(64) } } });
    resolve(true);
    assert.equal(await result, false);
    assert.equal(controller.snapshot().pending, null);
    assert.match(controller.snapshot().message, /preview changed/);
  }
});

test('an uncertain skip keeps its consent for confirmation without automatically resending it', async () => {
  const storage = memoryStorage(), sent = [];
  const first = createPairActions({ storage, requestId: () => id, confirm: () => true,
    request: async (path, body) => { sent.push(body); throw new TypeError('response lost'); } });
  first.update(checked()); await first.run('rejoin');
  const restored = createPairActions({ storage, request: async (_path, body) => {
    assert.equal(body, undefined); return { nodeId, requestId: id, action: 'rejoin', state: 'complete', finishedAt: now };
  } });
  assert.equal(restored.snapshot().pending.discardUnrecovered, true);
  assert.equal(restored.snapshot().pending.previewId, previewId);
  await restored.update(primary()); assert.equal(sent.length, 1); assert.equal(restored.snapshot().pending, null);
  const normal = createPairActions({ requestId: () => id, confirm: () => true,
    request: async (path, body) => { sent.push(body); return operation(primary(), 'complete', 'rejoin'); } });
  normal.update(primary({ recovery: { state: 'complete', donorRole: 'protected' }, actions: { rejoin: true } }));
  await normal.run('rejoin'); assert.deepEqual(sent[1], { nodeId, action: 'rejoin', requestId: id, confirmed: true });
});

test('skipped recovery reports describe inactive retained history without claiming a rebuild', () => {
  const { document, $ } = fixture();
  const report = { ...preview(), status: 'skipped', recoverySkipped: true, imported: 0, model: { status: 'unchanged' } };
  renderRecoveryReport(document, $('report'), report, { report: true });
  const text = allText($('report'));
  assert.match(text, /Mirroring resumed without recovery/);
  assert.doesNotMatch(text, /Missing entries not recovered:/);
  assert.match(text, /unmatched history remains inactive/);
  assert.doesNotMatch(text, /previous database is retained/);
  assert.doesNotMatch(text, /rebuild|rebuilt/);
  assert.match(pairDisplay(primary({ recovery: { state: 'resolved', report } })).recovery, /without recovering gaps/);
});

test('the pair panel hides outside pair mode, shows promotion only on a slave, and locks actions during reconnect', () => {
  const { document, $ } = fixture();
  const panel = createPairPanel({ document, request: async () => {}, now: () => now });
  assert.equal($('pairing-panel').hidden, true);
  panel.update(standby({ role: 'protected' }));
  assert.equal($('pairing-panel').hidden, false);
  assert.equal($('pairing-panel').dataset.state, 'protected');
  assert.equal($('pairing-promote').hidden, false);
  assert.equal($('pairing-promote').disabled, false);
  assert.equal($('pairing-handover').hidden, true);
  assert.equal($('pairing-master-controls').hidden, true);
  assert.equal($('pairing-slave-controls').hidden, false);
  panel.unavailable();
  assert.equal($('pairing-promote').disabled, true);
  assert.match($('pairing-message').textContent, /reconnecting/);
  assert.match($('pairing-attention').textContent, /actions are paused/);
  $('pairing-details').open = true;
  panel.update(checked());
  assert.equal($('pairing-details').open, true, 'status updates do not collapse the controls being reviewed');
  assert.equal($('pairing-master-controls').hidden, false);
  assert.equal($('pairing-slave-controls').hidden, true);
  assert.equal($('pairing-promote').hidden, true);
  assert.equal($('pairing-history-recovery').disabled, false);
  assert.equal($('pairing-history-recovery').textContent, 'Recover history');
  assert.equal($('pairing-rejoin').textContent, 'Resume without recovery');
  assert.equal($('pairing-rejoin').disabled, false);
  panel.update(primary());
  assert.equal($('pairing-rejoin').disabled, true);
  assert.equal($('pairing-history-recovery').textContent, 'Review history');
  panel.update(null);
  assert.equal($('pairing-panel').hidden, true, 'leaving pair topology removes controls from a previous pair status');
});

test('recovery reports render aggregate counts and periods while omitting donor rows and unknown fields', () => {
  const { document, $ } = fixture();
  const root = $('report');
  renderRecoveryReport(document, root, { ...completedReport(), imported: 12, raw: 'private household row',
    tables: [{ name: 'private field', missing: 1 }], error: 'private error' }, { report: true });
  const text = allText(root);
  for (const phrase of ['Recovery result', 'Recovered entries: 12', 'Conflicting entries: 3', 'Already present: 4', 'Skipped entries: 5', 'Recovered entries span:', 'Unsupported learning entries skipped: 2']) assert(text.includes(phrase));
  assert.doesNotMatch(text, /private/);
  assert.match(text, /unmatched history remains inactive/);
  renderRecoveryReport(document, root, { counts: { missing: 0 }, from: now - 60000, to: now });
  assert.match(allText(root), /Missing entries: 0/);
  assert.doesNotMatch(allText(root), /entries span:/, 'Retired flattened bounds cannot supply current report provenance');
  renderRecoveryReport(document, root, null);
  assert.equal(root.hidden, true);
  assert.equal(root.children.length, 0);
});


test('source checks show inventory without claiming that missing history or model impact is known', () => {
  const { document, $ } = fixture();
  for (const records of [0, 24000]) {
    renderRecoveryReport(document, $('report'), { ...preview(), tables: [{ name: 'observations', count: records }] });
    const value = allText($('report'));
    assert.match(value, /History source checked/);
    assert.match(value, new RegExp(`Observations: ${records}`));
    assert.match(value, /Missing entries, conflicts and model changes have not yet been assessed/);
    assert.doesNotMatch(value, /Missing entries:|No missing|Already present:|Conflicting entries:|includes rebuilding/);
  }
});

test('startup failures explain the local fix without implying divergent or lost history', () => {
  for (const [error, expected] of [
    ['vip_policy_mismatch', /same address, network interface and prefix/],
    ['vip_interface_missing', /ip route show default/],
    ['vip_helper_unavailable', /socket service/],
    ['vip_helper_permission', /group membership/],
    ['vip_policy_invalid', /root ownership and permissions/],
    ['vip_command_failed', /interface is up/],
    ['vip_announce_failed', /announcement tool/],
    ['vip_release_failed', /other controller stopped/],
    ['mqtt_local_required', /mqtt:\/\/127.0.0.1/],
    ['mqtt_resolution_failed', /could not be resolved/],
    ['runtime_failed', /terminal or service log/],
  ]) {
    const view = standby({ role: 'protected', reason: 'activation_failed', error });
    const display = pairDisplay(view, { now });
    assert.match(display.summary, expected, error);
    assert.match(display.summary, /history is preserved/);
    assert.match(display.summary, /other computer can stay offline/);
    assert.doesNotMatch(display.summary, /discard|Garage|garage/);
    assert.match(pairActionHelp(view).promote, /No online slave is required/);
  }
  assert.equal(pairIssueHelp({ error: 'private exception with invented credentials' }), '');
});

test('missing interface recovery uses the local platform configuration workflow', () => {
  const failure = standby({ role: 'protected', reason: 'activation_failed', error: 'vip_interface_missing' });
  const addon = pairDisplay({ ...failure, platform: 'hassio' }, { now }).summary;
  assert.match(addon, /pair\.vip_interface.*Home Assistant.*app’s Configuration/);
  assert.match(addon, /restart the app.*helper policy is regenerated at startup/);
  assert.match(addon, /history is preserved/);
  assert.doesNotMatch(addon, /both pair settings and the helper policy/);
  const standalone = pairDisplay({ ...failure, platform: 'ubuntu' }, { now }).summary;
  assert.match(standalone, /ip route show default.*both pair settings and the helper policy/);
  assert.doesNotMatch(standalone, /policy is regenerated/);
});


test('a running master explains a lost LAN connection instead of suggesting new interface settings', () => {
  for (const platform of ['hassio', 'ubuntu']) {
    const help = pairIssueHelp(primary({ platform, vip: { owned: false, ready: false, error: 'vip_interface_missing' } }));
    assert.match(help, /LAN connection is down.*restored automatically/);
    assert.doesNotMatch(help, /pair\.vip_interface|ip route show default/);
  }
});

test('a failed protected VIP release explains uncertain ownership before retrying promotion', () => {
  const view = standby({ role: 'protected', reason: 'vip_release_failed', error: 'vip_release_failed' });
  const display = pairDisplay(view, { now });
  assert.match(display.summary, /virtual IP could not be released/);
  assert.match(display.summary, /Keep the other controller stopped/);
  assert.match(display.summary, /history is preserved/);
  assert.match(pairActionHelp(view).promote, /Correct the setup/);
  assert.doesNotMatch(display.syncDetail, /Identity verified/);
});

test('normal slave comparisons never claim that differences require recovery or resuming mirroring', () => {
  const { document, $ } = fixture();
  const panel = createPairPanel({ document, request: async () => {}, now: () => now });
  for (const records of [0, 12]) {
    const view = primary({ recovery: { state: 'ready', donorRole: 'slave', preview: { ...preview(), tables: [{ name: 'observations', count: records }] } },
      actions: { 'check-recovery': true, recover: false, rejoin: false } });
    panel.update(view);
    assert.match($('pairing-recovery').textContent, /No recovery needed.*normal mirroring applies master changes automatically/);
    assert.match($('pairing-rejoin-help').textContent, /does not require resuming mirroring/);
      assert.equal($('pairing-rejoin').disabled, true);
    renderRecoveryReport(document, $('shared-preview'), view.recovery.preview, { comparison: true });
    assert.match(allText($('shared-preview')), /No recovery needed/);
    assert.match(allText($('shared-preview')), new RegExp(`Observations: ${records}`));
    assert.doesNotMatch(allText($('shared-preview')), /Recovery preview|Missing entries:|Recovery includes rebuilding/);
    assert.equal(pairActionAllowed({ ...view, actions: { recover: true, rejoin: true } }, 'recover'), false);
    assert.equal(pairActionAllowed({ ...view, actions: { recover: true, rejoin: true } }, 'rejoin'), false);
  }
});

test('unassessed checks require recovery or discard consent while completed recovery can resume mirroring', () => {
  const { document, $ } = fixture();
  const panel = createPairPanel({ document, request: async () => {}, now: () => now });
  const view = checked();
  panel.update(view);
  assert.equal($('pairing-rejoin').textContent, 'Resume without recovery');
  assert.match($('pairing-recovery').textContent, /Gaps, conflicts and model changes have not yet been assessed/);
  assert.match(pairConfirmation('rejoin', { discardUnrecovered: true }), /does not determine how much history is missing/);
  panel.update({ ...view, recovery: { ...view.recovery, state: 'complete', report: { imported: 12, counts: {}, model: { status: 'rebuilt' } } } });
  assert.equal($('pairing-rejoin').textContent, 'Resume mirroring');
  assert.match($('pairing-check-help').textContent, /Open history.*resume mirroring/);
  assert.equal($('pairing-history-recovery').textContent, 'Recover history');
});

test('master and slave show the same reported snapshot while unreachable or protected peers never look synchronized', () => {
  const sync = { state: 'ready', sourceAt: now - 180000, verifiedAt: now - 120000, bytes: 1e6 };
  const formatTime = at => new Date(at).toISOString();
  const slave = pairDisplay(standby({ sync }), { now, formatTime });
  const peer = { reachable: true, role: 'slave', sync, syncReceivedAt: now - 1000 };
  const master = pairDisplay(primary({ peer }), { now, formatTime });
  for (const display of [slave.sync + slave.syncDetail, master.sync + master.syncDetail]) {
    assert.match(display, /2026-09-12T11:57:00.000Z/);
    assert.match(display, /2026-09-12T11:58:00.000Z/);
    assert.match(display, /3 minutes old/);
  }
  assert.match(master.syncDetail, /Status received 2026-09-12T11:59:59.000Z/);
  assert.match(master.syncDetail, /Newer master data can still be waiting/);
  const offline = pairDisplay(primary({ peer: { ...peer, reachable: false } }), { now });
  assert.doesNotMatch(offline.sync + offline.syncDetail, /reports a verified|Normal one-way mirroring is enabled/);
  const protectedPeer = pairDisplay(primary({ peer: { ...peer, role: 'protected' } }), { now });
  assert.match(protectedPeer.sync, /protected.*Mirroring is blocked/);
  assert.doesNotMatch(protectedPeer.syncDetail, /Identity verified/);
  const failed = pairDisplay(primary({ peer: { ...peer, sync: { ...sync, state: 'error' } } }), { now });
  assert.match(failed.sync, /synchronization problem.*last verified snapshot is kept/);
  assert.equal(failed.error, true);
  assert.match(pairDisplay(primary({ peer: { ...peer, sync: { ...sync, sourceAt: now + 60001 } } }), { now }).syncDetail, /snapshot clock ahead/);
});

test('an uncertain release remains verifiable after peer became slave and browser operation storage cleared', async () => {
  for (const discardUnrecovered of [false, true]) {
    const requests = [], storage = memoryStorage();
    const recovery = { state: discardUnrecovered ? 'ready' : 'complete', donorRole: 'protected',
      preview: { previewId, counts: { missing: 12 }, model: { status: 'rebuild-required' } },
      pendingRelease: { requestId: id, discardUnrecovered, ...(discardUnrecovered ? { previewId } : {}) } };
    const saved = { nodeId, action: 'rejoin', requestId: id, confirmed: true,
      ...(discardUnrecovered ? { discardUnrecovered: true, previewId } : {}) };
    storage.setItem('stmq-pair-pending', JSON.stringify(saved));
    const view = primary({ recovery, actions: { rejoin: true, handover: false, 'check-recovery': false },
      recentActions: [{ requestId: id, name: 'rejoin', state: 'error' }] });
    const controller = createPairActions({ storage, requestId: () => { throw Error('Must reuse saved release identity'); },
      confirm: () => { throw Error('Saved release already has confirmation'); },
      request: async (path, body) => { requests.push(body); return operation(primary(), 'complete', 'rejoin'); } });
    controller.update(view);
    assert.equal(controller.snapshot().pending, null, 'durable error clears the browser request receipt');
    assert.match(controller.snapshot().message, /completion is unconfirmed.*Verify the saved request/);
    assert.doesNotMatch(controller.snapshot().message, /remains protected/);
    assert.match(pairDisplay(view).recovery, /completion is uncertain/);
    assert.match(pairActionHelp(view).rejoin, /Verify the previous mirroring request/);
    assert.equal(await controller.run('handover'), false);
    assert.equal(await controller.run('check-recovery'), false);
    assert.equal(await controller.run('rejoin'), true);
    assert.deepEqual(requests, [saved]);
    const { document, $ } = fixture();
    const panel = createPairPanel({ document, request: async () => {}, now: () => now });
    panel.update(view);
    assert.equal($('pairing-rejoin').disabled, false);
    assert.equal($('pairing-rejoin').textContent, 'Verify mirroring completion');
  }
});

test('failed informational checks do not claim the slave has protected history and offline recovery explains reconnection', () => {
  const view = primary({ recovery: { state: 'error', error: 'snapshot_unavailable' } });
  const display = pairDisplay(view);
  assert.match(display.recovery, /could not finish.*current computer roles/);
  assert.doesNotMatch(display.recovery, /remains protected/);
  const offline = { ...checked(), peer: { reachable: false, role: 'protected' }, actions: { recover: false } };
  assert.equal(pairActionAllowed(offline, 'recover'), false);
  assert.match(pairActionHelp(offline).recover, /Reconnect the other computer/);
});

test('remote replica status belongs only to a master observing its currently reported slave', () => {
  const previousReplica = { state: 'error', sourceAt: now - 180000, verifiedAt: now - 120000, bytes: 1e6 };
  const peer = { reachable: true, role: 'master', sync: previousReplica, syncReceivedAt: now };
  const slave = pairDisplay(standby({ peer, sync: { state: 'ready', sourceAt: now - 60000, verifiedAt: now - 1000 } }), { now });
  assert.equal(slave.error, false, 'a master’s old replica error is not a current slave error');
  assert.doesNotMatch(slave.sync + slave.syncDetail, /reports a synchronization problem|slave reports/);
  const master = pairDisplay(primary({ peer }), { now });
  assert.equal(master.error, false);
  assert.doesNotMatch(master.sync + master.syncDetail, /slave reports a verified|reports a synchronization problem/i);
});

test('failed first synchronization never claims that a verified snapshot has been retained', () => {
  const failed = { state: 'error', sourceAt: null, verifiedAt: null };
  const slave = pairDisplay(standby({ sync: failed }), { now });
  const master = pairDisplay(primary({ peer: { reachable: true, role: 'slave', sync: failed } }), { now });
  assert.match(slave.sync, /No verified snapshot is available yet/);
  assert.match(master.sync, /not reported a verified snapshot yet/);
  for (const display of [slave, master]) assert.doesNotMatch(display.sync + display.attention, /last verified snapshot is kept/);
  const previous = pairDisplay(standby({ sync: { ...failed, sourceAt: now - 60000, verifiedAt: now - 1000 } }), { now });
  assert.match(previous.sync, /last verified snapshot is kept/);
});

test('retired pairing snapshotAt input cannot supply current snapshot evidence', () => {
  const display = pairDisplay(standby({ sync: { state: 'waiting', snapshotAt: now - 60000 } }), { now });
  assert.equal(display.syncStat, 'Waiting for first snapshot');
  assert.match(display.sync, /No verified snapshot has been reported yet/);
  assert.doesNotMatch(display.sync, /minutes old/);
});

test('past recovery receipts stay distinct from current protection or an unavailable peer', () => {
  for (const peer of [{ reachable: true, role: 'protected' }, { reachable: false, role: 'slave' }]) {
    const view = primary({ peer, recovery: { state: 'resolved', report: {} } });
    const display = pairDisplay(view, { now });
    assert.match(display.recovery, /previous recovery.*completed.*current mirroring status/);
    assert.doesNotMatch(display.recovery, /Normal one-way synchronization has resumed/);
    assert.doesNotMatch(pairActionHelp(view).recover, /No further action is needed/);
    if (peer.role === 'protected') assert.match(display.sync, /Mirroring is blocked/);
  }
});

test('peer roles are timestamped reports and a fresh slave waits when a master is already reported', async () => {
  const peer = { reachable: true, role: 'master', lastSeenAt: now - 1000 };
  const view = standby({ bootstrapPending: true, peer, sync: { state: 'waiting' } });
  const display = pairDisplay(view, { now });
  assert.match(display.peer, /last reported master.*connected.*Status received 2026-09-12T11:59:59.000Z/i);
  assert.match(display.summary, /Waiting for the first verified snapshot/);
  assert.doesNotMatch(display.summary, /Both computers start|explicitly promote one/);
  assert.match(pairActionHelp(view).promote, /Keep this computer as a slave/);
  let confirmation;
  const actions = createPairActions({ confirm: message => { confirmation = message; return false; }, request: async () => { throw Error('Cancelled action'); } });
  actions.update(view);
  await actions.run('promote');
  assert.doesNotMatch(confirmation, /first master/);
  assert.match(confirmation, /previous master has failed or has been stopped or isolated/);
  const syncing = pairDisplay(standby({ sync: { state: 'syncing', sourceAt: now - 60000, verifiedAt: now - 1000 } }), { now });
  assert.match(syncing.syncDetail, /Last snapshot identity verified/);
});


const resetToken = 'b'.repeat(64);
const resettable = (overrides = {}) => standby({ webAccess: { role: 'admin' }, role: 'protected', reason: 'activation_failed', error: 'database_schema_mismatch',
  reset: { token: resetToken, blockedReason: null }, actions: { reset: true, promote: true }, ...overrides });

test('reset remains a management action on each role but requires current server capability and token', () => {
  for (const role of ['master', 'slave', 'protected']) assert.equal(pairActionAllowed(resettable({ role }), 'reset'), true);
  for (const overrides of [{ actions: { reset: false } }, { reset: {} }, { reset: { token: 'synthetic invalid review' } },
    { busy: true }, { uiOperation: { state: 'running' } }])
    assert.equal(pairActionAllowed(resettable(overrides), 'reset'), false);
  assert.equal(isPairManagementRequest('/api/pair/action', { nodeId, action: 'reset', requestId: id }, { topology: 'pair' }), true);
  assert.equal(pairConfirmation('reset'), null, 'reset uses its structured review instead of generic confirmation text');
});

test('fresh reset requires explicit restoration acknowledgement and carries the reviewed token', async () => {
  const sent = [], confirmations = [];
  const controller = createPairActions({ requestId: () => id, confirm: (message, details) => { confirmations.push(details); return true; },
    request: async (path, body) => { sent.push(body); return operation(standby(), 'complete', 'reset'); } });
  controller.update(resettable());
  assert.equal(await controller.run('reset', { mode: 'fresh' }), false);
  assert.equal(await controller.run('reset', { mode: 'unrecognized', restorationConfirmed: true }), false);
  assert.equal(sent.length, 0);
  assert.equal(confirmations.length, 0);
  assert.equal(await controller.run('reset', { mode: 'fresh', restorationConfirmed: true, backup: true }), true);
  assert.deepEqual(sent, [{ nodeId, action: 'reset', requestId: id, confirmed: true, mode: 'fresh', resetToken, restorationConfirmed: true, backup: true }]);
  assert.equal(confirmations[0].action, 'reset'); assert.equal(confirmations[0].mode, 'fresh'); assert.equal(confirmations[0].backup, true);
});

test('keep reset preserves the database without claiming authority or requiring fresh-start consent', async () => {
  let body, review;
  const controller = createPairActions({ requestId: () => id, confirm: (_text, details) => { review = details; return true; },
    request: async (path, data) => { body = data; return operation(resettable(), 'complete', 'reset'); } });
  controller.update(resettable());
  assert.equal(await controller.run('reset', { mode: 'keep' }), true);
  assert.deepEqual(body, { nodeId, action: 'reset', requestId: id, confirmed: true, mode: 'keep', resetToken });
  assert.equal(review.action, 'reset'); assert.equal(review.mode, 'keep'); assert.equal(review.resetToken, resetToken);
});

test('reset confirmation is cancelled when the authority token changes or the connection is lost', async () => {
  for (const disconnect of [false, true]) {
    let answer, sent = 0;
    const controller = createPairActions({ confirm: () => new Promise(resolve => { answer = resolve; }),
      request: async () => { sent++; } });
    controller.update(resettable());
    const task = controller.run('reset', { mode: 'keep' });
    if (disconnect) controller.unavailable(); else controller.update(resettable({ reset: { token: 'c'.repeat(64) } }));
    answer(true);
    assert.equal(await task, false);
    assert.equal(sent, 0);
  }
});

test('an uncertain fresh reset reads its receipt without repeating the archive operation', async () => {
  const storage = memoryStorage(), sent = [];
  const first = createPairActions({ storage, requestId: () => id, confirm: () => true,
    request: async (path, body) => { sent.push(body); throw new TypeError('response lost'); } });
  first.update(resettable()); await first.run('reset', { mode: 'fresh', restorationConfirmed: true, backup: true });
  const restored = createPairActions({ storage, request: async (path, body) => {
    assert.equal(body, undefined); return { nodeId, requestId: id, action: 'reset', state: 'complete', finishedAt: now };
  } });
  await restored.update(standby({ reset: { token: 'c'.repeat(64) } }));
  assert.equal(sent.length, 1); assert.equal(restored.snapshot().pending, null);
});

test('incomplete saved reset consent is rejected, and an interrupted reset can only resume the same mode', async () => {
  for (const fields of [{ mode: 'fresh', resetToken }, { mode: 'old', resetToken, restorationConfirmed: true }, { mode: 'keep', resetToken: 'bad' }]) {
    const storage = memoryStorage();
    storage.setItem('stmq-pair-pending', JSON.stringify({ nodeId, action: 'reset', requestId: id, confirmed: true, ...fields }));
    assert.equal(createPairActions({ storage, request: async () => {} }).snapshot().pending, null);
  }
  const controller = createPairActions({ confirm: () => true, request: async () => { throw Error('Wrong reset mode'); } });
  controller.update(resettable({ reset: { token: resetToken, pendingMode: 'keep' } }));
  assert.equal(await controller.run('reset', { mode: 'fresh', restorationConfirmed: true, backup: true }), false);
});

test('reset panel displays completed archive receipts for one day and stays available on protected schema errors', () => {
  const { document, $ } = fixture();
  const panel = createPairPanel({ document, request: async () => {}, now: () => now });
  const lastResult = { mode: 'fresh', completedAt: now - 1000, archiveDirectory: '/config/st-mq/reset-archives/synthetic-reset',
    backupCount: 1, unavailableCount: 0, unavailableReasons: [] };
  panel.update(resettable({ reset: { token: resetToken, lastResult } }));
  assert.equal($('pairing-reset').hidden, false);
  assert.equal($('pairing-reset').disabled, false);
  assert.equal($('pairing-reset-receipt').hidden, false);
  assert.equal($('pairing-reset-web-access').hidden, false);
  assert.match($('pairing-reset-receipt').textContent, /synthetic-reset/);
  assert.match($('pairing-reset-receipt').textContent, /manually delete/);
  assert.match($('pairing-reset-receipt').textContent, /1 verified backup was created.*Recording details → History recovery/);
  assert.equal($('pairing-reset-receipt').dataset.tone, 'neutral');
  panel.update(resettable({ reset: { token: resetToken, lastResult: { ...lastResult, completedAt: now - 86400_001 } } }));
  assert.equal($('pairing-reset-receipt').hidden, true);
  assert.equal($('pairing-reset-receipt').textContent, '');
  panel.unavailable();
  assert.equal($('pairing-reset').disabled, true);
});


test('reset receipt distinguishes portable recovery backups from preserved unusable originals', () => {
  const { document, $ } = fixture();
  const panel = createPairPanel({ document, request: async () => {}, now: () => now });
  const receipt = { mode: 'fresh', completedAt: now - 1000, archiveDirectory: '/config/st-mq/reset-archives/synthetic-reset',
    backupCount: 1, unavailableCount: 2, unavailableReasons: ['incompatible-database', 'invalid-database', 'private error'] };
  panel.update(resettable({ reset: { token: resetToken, lastResult: receipt } }));
  const text = $('pairing-reset-receipt').textContent;
  assert.match(text, /1 verified backup was created/);
  assert.match(text, /2 history sources could not produce a recovery backup/);
  assert.match(text, /incompatible database; damaged or malformed database/);
  assert.match(text, /Original files were preserved/);
  assert.doesNotMatch(text, /private error/);
  assert.equal($('pairing-reset-receipt').dataset.tone, 'attention');
  panel.update(resettable({ reset: { token: resetToken, lastResult: { ...receipt, backupCount: 0,
    unavailableCount: 1, unavailableReasons: ['history-unavailable'] } } }));
  assert.match($('pairing-reset-receipt').textContent, /No usable recovery backup was created/);
  assert.match($('pairing-reset-receipt').textContent, /local history could not be identified/);
});

test('reset failures explain known recovery steps without displaying arbitrary error text', () => {
  for (const [errorCode, message] of [['pair_reset_storage_failed', /disk space and storage permissions/],
    ['pair_reset_unsafe_storage', /storage locations cannot be safely archived/],
    ['pair_reset_history_unavailable', /database could not be identified/],
    ['pair_reset_restoration_required', /outstanding temporary equipment changes/],
    ['pair_reset_failed', /Remaining storage stays protected/]]) {
    const view = resettable({ uiOperation: { nodeId, action: 'reset', state: 'error', errorCode, error: 'secret unrelated detail' } });
    assert.match(pairIssueHelp(view), message);
    assert.match(pairDisplay(view).summary, message);
    assert.equal(pairDisplay(view).error, true);
    assert.doesNotMatch(JSON.stringify(pairDisplay(view)), /secret unrelated detail/);
  }
  assert.doesNotMatch(pairIssueHelp(resettable({ uiOperation: { nodeId, action: 'reset', state: 'error', errorCode: 'private unknown detail' } })), /private unknown detail/);
});


test('a restarted interrupted reset remains visible instead of suggesting ordinary promotion', () => {
  const view = resettable({ reason: 'pairing_reset_pending', error: null,
    reset: { token: resetToken, pendingMode: 'fresh' }, actions: { reset: true, promote: false } });
  assert.match(pairDisplay(view).summary, /previous pairing reset did not finish/);
  assert.match(pairDisplay(view).attention, /Pairing reset needs attention/);
  assert.equal(pairDisplay(view).error, true);
  assert.match(pairActionHelp(view).reset, /Retry the same choice/);
  const { document, $ } = fixture();
  const panel = createPairPanel({ document, request: async () => {} }); panel.update(view);
  assert.match($('pairing-standby-help').textContent, /Complete the interrupted reset/);
  assert.equal($('pairing-reset-keep').disabled, true);
  assert.equal($('pairing-promote').disabled, true);
});


test('unreadable old pairing state blocks keep-history but still permits explicitly confirmed fresh archival', async () => {
  const view = resettable({ reset: { token: resetToken, keepBlockedReason: 'invalid_pair_state' } });
  const sent = [];
  const controller = createPairActions({ confirm: () => true, request: async (path, body) => { sent.push(body); return operation(standby(), 'complete', 'reset'); } });
  controller.update(view);
  assert.equal(await controller.run('reset', { mode: 'keep' }), false);
  assert.equal(sent.length, 0);
  assert.equal(await controller.run('reset', { mode: 'fresh', restorationConfirmed: true, backup: true }), true);
  assert.equal(sent[0].mode, 'fresh');
  const { document, $ } = fixture();
  const panel = createPairPanel({ document, request: async () => {} }); panel.update(view);
  assert.equal($('pairing-reset').disabled, false);
  assert.equal($('pairing-reset-keep').disabled, true);
  assert.match($('pairing-reset-keep-help').textContent, /Saved pairing state cannot identify/);
  assert.match($('pairing-reset-keep-help').textContent, /Keep local history is unavailable/);
  $('pairing-reset-restoration').checked = true; panel.update(view);
  assert.equal($('pairing-reset-fresh').disabled, false);
});


test('stale interrupted transitions permit an explicitly offered reset while ordinary promotion stays fenced', () => {
  const view = resettable({ transition: { kind: 'handover', phase: 'quiescing' } });
  assert.equal(pairActionAllowed(view, 'reset'), true);
  assert.equal(pairActionAllowed(view, 'promote'), false);
  assert.equal(pairActionAllowed({ ...view, busy: true }, 'reset'), false);
  assert.equal(pairActionAllowed({ ...view, uiOperation: { state: 'running' } }, 'reset'), false);
  const { document, $ } = fixture();
  const panel = createPairPanel({ document, request: async () => {} }); panel.update(view);
  assert.equal($('pairing-reset').disabled, false);
  assert.match($('pairing-standby-help').textContent, /Reset pairing → Start fresh/);
  assert.doesNotMatch($('pairing-standby-help').textContent, /retry promotion/);
  panel.update(resettable({ error: null, reset: { token: resetToken, keepBlockedReason: 'invalid_pair_state' } }));
  assert.match($('pairing-standby-help').textContent, /Saved pairing state is unreadable/);
});


test('durable reset receipt resolves a pending browser request after server restart without retrying it', async () => {
  const storage = memoryStorage();
  const first = createPairActions({ storage, requestId: () => id, confirm: () => true,
    request: async () => { throw new TypeError('response lost'); } });
  first.update(resettable()); await first.run('reset', { mode: 'keep' });
  const restored = createPairActions({ storage, request: async () => { throw Error('Must not repeat completed reset'); } });
  const lastResult = { requestId: id, mode: 'fresh', completedAt: now, archiveDirectory: '/config/st-mq/reset-archives/synthetic-reset',
    backupCount: 1, unavailableCount: 0, unavailableReasons: [] };
  restored.update(resettable({ reset: { token: resetToken, lastResult } }));
  assert.notEqual(restored.snapshot().pending, null, 'A different reset mode cannot acknowledge this request');
  restored.update(resettable({ reset: { token: resetToken, lastResult: { ...lastResult, mode: 'keep' } } }));
  assert.equal(restored.snapshot().pending, null);
  assert.equal(restored.snapshot().error, false);
  assert.match(restored.snapshot().message, /Operation completed/);
  assert.equal(storage.getItem('stmq-pair-pending'), null);
});

test('a dashboard reconnect to the new master confirms the origin without a reverse handover', async () => {
  const storage = memoryStorage(), writes = [], reads = [];
  const otherNode = '33333333-3333-4333-8333-333333333333';
  const original = createPairActions({ storage, requestId: () => id, confirm: () => true,
    request: async (path, body) => { writes.push(body); throw Error('lost handover response'); } });
  original.update(primary()); await original.run('handover');
  let reconnects = 0;
  const restored = createPairActions({ storage, confirm: () => { throw Error('No new authority'); },
    request: async (path, body) => {
      reads.push(path); assert.equal(body, undefined);
      assert.equal(path, `/api/pair/action?nodeId=${nodeId}&requestId=${id}`);
      if (++reconnects === 1) throw Error('origin offline');
      return { nodeId, requestId: id, action: 'handover', state: 'complete', finishedAt: now };
    } });
  // Even a colliding receipt on the newly serving node cannot confirm the
  // original request. Only a read routed to the original node may do that.
  const newMaster = operation(primary({ nodeId: otherNode }), 'complete', 'handover');
  await restored.update(newMaster);
  assert.equal(restored.snapshot().pending.nodeId, nodeId);
  assert.match(restored.snapshot().message, /unconfirmed.*automatically/);
  assert.equal(await restored.run('handover'), false);
  await restored.update(newMaster);
  assert.equal(restored.snapshot().pending, null);
  assert.equal(restored.snapshot().view.nodeId, otherNode);
  assert.equal(restored.snapshot().view.role, 'master');
  assert.equal(writes.length, 1); assert.equal(reads.length, 2);
});

test('confirmation joins overlapping polls and keeps unknown or mismatched results honest', async () => {
  for (const result of [
    { nodeId, requestId: id, state: 'unknown' },
    { nodeId: '33333333-3333-4333-8333-333333333333', requestId: id, action: 'handover', state: 'complete', finishedAt: now },
    { nodeId, requestId: id, action: 'promote', state: 'complete', finishedAt: now },
  ]) {
    const storage = memoryStorage();
    storage.setItem('stmq-pair-pending', JSON.stringify({ nodeId, action: 'handover', requestId: id, confirmed: true }));
    let release, requests = 0;
    const actions = createPairActions({ storage, request: async (_path, body) => {
      assert.equal(body, undefined); requests++; return new Promise(resolve => { release = () => resolve(result); });
    } });
    const first = actions.update(primary()), second = actions.update(primary());
    await Promise.resolve();
    assert.equal(requests, 1); release(); await Promise.all([first, second]);
    assert.match(actions.snapshot().message, /unconfirmed/);
    assert.notEqual(actions.snapshot().pending, null, 'Missing or mismatched evidence cannot release an uncertain request');
    assert.equal(await actions.run('handover'), false);
  }
});

test('a computer change during confirmation cancels the operation and retired saved requests cannot be restored', async () => {
  let answer, writes = 0;
  const actions = createPairActions({ confirm: () => new Promise(resolve => { answer = resolve; }),
    request: async () => { writes++; } });
  actions.update(primary()); const sending = actions.run('handover');
  actions.update(primary({ nodeId: '33333333-3333-4333-8333-333333333333' })); answer(true);
  assert.equal(await sending, false); assert.equal(writes, 0);
  for (const saved of [{ action: 'handover', requestId: id, confirmed: true },
    { nodeId, action: 'handover', requestId: id, confirmed: true, retiredOwner: true }]) {
    const storage = memoryStorage(); storage.setItem('stmq-pair-pending', JSON.stringify(saved));
    assert.equal(createPairActions({ storage }).snapshot().pending, null);
  }
});

test('a delayed acceptance cannot replace roles observed after reconnecting to the new master', async () => {
  let accept;
  const otherNode = '33333333-3333-4333-8333-333333333333';
  const actions = createPairActions({ requestId: () => id, confirm: () => true,
    request: async (_path, body) => body ? new Promise(resolve => { accept = resolve; })
      : { nodeId, requestId: id, action: 'handover', state: 'complete', finishedAt: now } });
  actions.update(primary()); const sending = actions.run('handover');
  await Promise.resolve();
  const newMaster = primary({ nodeId: otherNode }); await actions.update(newMaster);
  accept(operation(primary(), 'running', 'handover')); await sending;
  assert.equal(actions.snapshot().view, newMaster);
  await actions.update(newMaster); assert.equal(actions.snapshot().pending, null);
});

test('a synchronous receipt transport failure cannot prevent later automatic confirmation', async () => {
  const storage = memoryStorage();
  storage.setItem('stmq-pair-pending', JSON.stringify({ nodeId, action: 'handover', requestId: id, confirmed: true }));
  let reads = 0;
  const actions = createPairActions({ storage, request: (_path, body) => {
    assert.equal(body, undefined);
    if (++reads === 1) throw Error('offline');
    return { nodeId, requestId: id, action: 'handover', state: 'complete', finishedAt: now };
  } });
  await actions.update(primary()); assert(actions.snapshot().pending);
  await actions.update(primary()); assert.equal(actions.snapshot().pending, null); assert.equal(reads, 2);
});

test('an interrupted handover says that nothing controls the home and which computer to promote', () => {
  const marker = phase => ({ kind: 'handover', phase });
  const failed = standby({ role: 'protected', reason: 'interrupted_handover', transition: marker('stopping'),
    peer: { reachable: true, role: 'slave', transition: marker('prepared') } });
  const display = pairDisplay(failed);
  assert.equal(display.state, 'protected');
  assert.match(display.summary, /No|no computer is controlling the home/);
  assert.match(display.summary, /This computer has the latest history\. Promote it to master below/);
  assert.match(display.attention, /No computer is controlling the home/);
  const receiver = pairDisplay(standby({ transition: marker('staged'),
    peer: { reachable: true, role: 'protected', reason: 'interrupted_handover', transition: marker('stopping') } }));
  assert.equal(receiver.state, 'slave'); assert.equal(receiver.tone, 'attention');
  assert.match(receiver.summary, /The other computer has the latest history/);
  assert.match(pairDisplay({ ...failed, peer: { reachable: true, role: 'master' } }).summary, /finished on the other computer.*resume mirroring/);
  assert.match(pairDisplay({ ...failed, peer: { reachable: false } }).summary, /cannot be reached.*promote this computer/);
  assert.match(pairDisplay(standby({ role: 'protected', reason: 'startup_authority_unconfirmed', peer: { reachable: false } })).summary, /did not confirm at startup/);
  assert.match(pairDisplay(standby({ peer: { reachable: true, role: 'slave' } })).summary, /^No computer is controlling the home/);
  // Running role changes, a normal pair and first setup make no such claim.
  for (const view of [{ ...failed, busy: true }, { ...failed, uiOperation: { state: 'running' } },
    standby({ transition: marker('prepared'), peer: { reachable: true, role: 'master', transition: marker('stopping') } })])
    assert.equal(pairDisplay(view).state, 'transition');
  for (const view of [standby({ peer: { reachable: true, role: 'master' } }), standby({ peer: { reachable: false } }),
    standby({ bootstrapPending: true, peer: { reachable: true, role: 'slave' } }), primary({ peer: { reachable: true, role: 'slave' } })])
    assert.doesNotMatch(`${pairDisplay(view).summary} ${pairDisplay(view).attention}`, /[Nn]o computer is controlling/);
});

test('a retained handover marker permits explicitly admitted recovery promotion but never bypasses an active operation', async () => {
  for (const [role, phase] of [['slave', 'prepared'], ['slave', 'staged'], ['protected', 'stopping'], ['protected', 'released']]) {
    const view = standby({ role, peer: { reachable: false }, transition: { kind: 'handover', phase } });
    assert.equal(pairActionAllowed(view, 'promote'), true, `${role}/${phase}`);
    assert.match(pairActionHelp(view).promote, /previous master must be stopped or isolated/);
    assert.doesNotMatch(pairActionHelp(view).promote, /Wait for the current operation/);
    const { document, $ } = fixture(); let confirmations = 0, writes = 0;
    const panel = createPairPanel({ document, requestId: () => id, now: () => now,
      confirm: message => { confirmations++; assert.match(message, /stopped or isolated/); return false; },
      request: async () => { writes++; } });
    await panel.update(view);
    assert.equal($('pairing-promote').disabled, false);
    assert.equal($('pairing-promote-verification').disabled, false);
    assert.equal(await panel.run('promote'), false, 'Cancellation cannot acquire authority');
    assert.equal(confirmations, 1); assert.equal(writes, 0);
    for (const blocked of [{ busy: true }, { uiOperation: { state: 'running' } }, { actions: { promote: false } }]) {
      await panel.update({ ...view, ...blocked });
      assert.equal($('pairing-promote').disabled, true);
      assert.equal(pairActionAllowed({ ...view, ...blocked }, 'promote'), false);
    }
  }
});

const flushReset = () => new Promise(resolve => setImmediate(resolve));
function resetWindowFixture({ access = { role: 'admin' }, webRequest } = {}) {
  const { document, $ } = fixture(), sent = [], storage = memoryStorage();
  const view = resettable({ platform: 'ubuntu' });
  const panel = createPairPanel({ document, storage, getAccess: () => access, now: () => now,
    request: async (path, body) => {
      if (path === '/api/web-access') return webRequest ? webRequest() : { version: 1, phase: 'disabled', enabled: false, recovery: { kind: 'fresh' } };
      sent.push(body); return { ...view, uiOperation: { id: body.requestId, action: 'reset', state: 'complete', finishedAt: now } };
    } });
  panel.update(view);
  const click = (name, event) => $(`pairing-reset${name ? '-'+name : ''}`).listeners.get('click')(event);
  const change = name => $(`pairing-reset-${name}`).listeners.get('change')();
  const fresh = () => { $('pairing-reset-keep').checked = false; $('pairing-reset-fresh').checked = true; change('fresh'); };
  return { document, $, panel, sent, storage, view, click, change, fresh, setAccess: value => { access = value; panel.update(view); } };
}

function webAccessDestination(f) {
  const target = f.$('secure-web-access-details'), summary = f.document.createElement('summary');
  const outer = { open: false }, visits = [];
  target.parentElement = { closest: () => outer };
  target.querySelector = () => summary;
  target.scrollIntoView = options => visits.push({ targetOpen: target.open, outerOpen: outer.open,
    focused: f.document.activeElement === summary, options });
  f.document.defaultView = { location: { hash: '#secure-web-access-details' } };
  target.open = false;
  return { target, summary, outer, visits };
}

test('Review web access cancels either reset stage then opens, focuses and scrolls the closed destination', async () => {
  for (const review of [false, true]) {
    const f = resetWindowFixture(), destination = webAccessDestination(f);
    for (let attempt = 0; attempt < 2; attempt++) {
      destination.target.open = false; destination.outer.open = false;
      f.click(''); await flushReset();
      if (review) { f.click('continue'); await flushReset(); }
      let prevented = false;
      f.click('https-link', { preventDefault: () => { prevented = true; } }); await flushReset();
      assert.equal(prevented, true, 'The native fragment jump cannot undo destination focus');
      assert.equal(f.$('pairing-reset-dialog').open, false);
      assert.equal(f.document.activeElement, destination.summary, 'Reset focus restoration cannot steal navigation focus');
      assert.deepEqual(destination.visits.at(-1), { targetOpen: true, outerOpen: true, focused: true,
        options: { block: 'start', behavior: 'auto' } });
      assert.equal(f.panel.snapshot().busy, false);
      assert.equal(f.panel.snapshot().pending, null);
      assert.equal(f.sent.length, 0, 'Navigation submits no reset');
    }
    assert.equal(destination.visits.length, 2, 'The same fragment still navigates again');
  }
});

test('the completed-reset Review web access control shares destination navigation without a reset', () => {
  const f = resetWindowFixture(), destination = webAccessDestination(f);
  let prevented = false;
  f.$('pairing-reset-web-access').listeners.get('click')({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(f.document.activeElement, destination.summary);
  assert.deepEqual(destination.visits, [{ targetOpen: true, outerOpen: true, focused: true,
    options: { block: 'start', behavior: 'auto' } }]);
  assert.equal(f.sent.length, 0);
});

test('reset window presents balanced choices then confirms Keep in the same dialog without another modal', async () => {
  const f = resetWindowFixture(); f.click(''); await flushReset();
  assert.equal(f.$('pairing-reset-dialog').open, true);
  assert.equal(f.$('pairing-reset-keep').checked, true);
  assert.equal(f.$('pairing-reset-backup').checked, true);
  assert.equal(f.$('pairing-reset-backup-options').hidden, true);
  assert.equal(f.$('pairing-reset-review').hidden, true);
  assert.equal(f.$('pairing-reset-continue').disabled, false);
  f.click('continue'); await flushReset();
  assert.equal(f.$('pairing-reset-dialog').dataset.stage, 'review');
  assert.equal(f.$('pairing-reset-equipment').hidden, true);
  assert.equal(f.$('pairing-reset-confirm').disabled, false);
  assert.equal(f.document.activeElement, f.$('pairing-reset-title'));
  assert.equal(f.sent.length, 0, 'review never submits the action');
  f.click('confirm'); await flushReset();
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0].mode, 'keep');
  assert.equal(f.sent[0].backup, undefined); assert.equal(f.sent[0].restorationConfirmed, undefined);
  assert.equal(f.$('pairing-reset-dialog').open, false);
});

test('an older reset close cannot cancel the reopened review or invalidate its HTTPS read', async () => {
  let reply;
  const f = resetWindowFixture({ webRequest: () => new Promise(resolve => { reply = resolve; }) });
  f.click(''); await flushReset();
  f.click('continue'); await flushReset();
  assert.equal(f.$('pairing-reset-dialog').dataset.stage, 'review');
  f.$('pairing-reset-dialog').listeners.get('close')();
  reply({ version: 1, phase: 'disabled', enabled: false, recovery: { kind: 'fresh' } });
  await flushReset();
  assert.equal(f.$('pairing-reset').attributes['aria-expanded'], 'true');
  assert.equal(f.$('pairing-reset-dialog').dataset.stage, 'review');
  assert.doesNotMatch(f.$('pairing-reset-https-help').textContent, /Checking current/);
  assert.equal(f.sent.length, 0);
  f.click('confirm'); await flushReset();
  assert.equal(f.sent.length, 1, 'Only explicit confirmation submits the preserved review');
});

test('Fresh review collects restoration consent only at confirmation and never submits an unchecked acknowledgement', async () => {
  const f = resetWindowFixture(); f.click(''); f.fresh();
  assert.equal(f.$('pairing-reset-backup-options').hidden, false);
  assert.equal(f.$('pairing-reset-restoration').checked, false);
  f.click('continue'); await flushReset();
  assert.equal(f.$('pairing-reset-equipment').hidden, false);
  assert.equal(f.$('pairing-reset-confirm').disabled, true);
  f.click('confirm'); await flushReset(); assert.equal(f.sent.length, 0);
  assert.equal(f.storage.getItem('stmq-pair-pending'), null, 'unconfirmed consent is not persisted');
  f.$('pairing-reset-restoration').checked = true; f.change('restoration');
  assert.equal(f.$('pairing-reset-confirm').disabled, false);
  f.click('confirm'); await flushReset();
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0].backup, true);
  assert.equal(f.sent[0].restorationConfirmed, true); assert.equal(f.sent[0].discardConfirmed, undefined);
});

test('discard is an explicit warning review; Back preserves the choice but clears consent; Cancel sends nothing', async () => {
  const f = resetWindowFixture(); f.click(''); f.fresh();
  f.$('pairing-reset-backup').checked = false; f.change('backup');
  assert.equal(f.$('pairing-reset-no-backup').hidden, false);
  f.click('continue'); await flushReset();
  assert.equal(f.$('pairing-reset-discard-warning').hidden, false);
  assert.equal(f.$('pairing-reset-title').textContent, 'Discard local history?');
  assert.equal(f.$('pairing-reset-confirm').textContent, 'Discard history');
  f.$('pairing-reset-restoration').checked = true; f.change('restoration');
  f.click('back'); await flushReset();
  assert.equal(f.$('pairing-reset-dialog').dataset.stage, 'choose');
  assert.equal(f.$('pairing-reset-backup').checked, false); assert.equal(f.$('pairing-reset-restoration').checked, false);
  f.click('continue'); await flushReset(); assert.equal(f.$('pairing-reset-confirm').disabled, true);
  f.click('cancel'); await flushReset(); assert.equal(f.sent.length, 0);
  assert.equal(f.document.activeElement, f.$('pairing-reset'), 'cancelled Review releases busy before restoring focus');
  f.click(''); assert.equal(f.$('pairing-reset-backup').checked, true, 'new openings restore the checked default');
  f.fresh(); f.$('pairing-reset-backup').checked = false; f.change('backup'); f.click('continue'); await flushReset();
  f.$('pairing-reset-restoration').checked = true; f.change('restoration'); f.click('confirm'); await flushReset();
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0].backup, false); assert.equal(f.sent[0].discardConfirmed, true);
});

test('node/token changes and lost connection disable an open review without silently refreshing its consent', async () => {
  for (const patch of [{ nodeId: id }, { reset: { token: 'c'.repeat(64) } }, null]) {
    const f = resetWindowFixture(); f.click(''); f.click('continue'); await flushReset();
    if (patch) f.panel.update(resettable(patch)); else f.panel.unavailable();
    assert.equal(f.$('pairing-reset-confirm').disabled, true);
    f.click('confirm'); await flushReset(); assert.equal(f.sent.length, 0);
    assert.match(f.$('pairing-reset-dialog-help').textContent, /changed during review|Connection lost/);
    f.click('cancel'); await flushReset();
    assert.equal(f.panel.snapshot().busy, false);
  }
});

test('family access cannot open reset, and losing admin access cancels an open confirmation', async () => {
  const f = resetWindowFixture({ access: { role: 'family' } });
  assert.equal(f.$('pairing-reset').disabled, true); f.click('');
  assert.notEqual(f.$('pairing-reset-dialog').open, true); assert.equal(f.sent.length, 0);
  f.setAccess({ role: 'admin' }); f.click(''); f.click('continue'); await flushReset();
  f.setAccess({ role: 'family' }); await flushReset();
  assert.equal(f.$('pairing-reset-dialog').open, false); assert.equal(f.sent.length, 0);
  assert.equal(f.panel.snapshot().busy, false);
});

test('an interrupted reset locks the original mode and backup choice while still requiring fresh consent', async () => {
  const f = resetWindowFixture(); f.panel.update(resettable({ reset: { token: resetToken, pendingMode: 'fresh', pendingBackup: false, pendingRequestId: id } }));
  f.click(''); assert.equal(f.$('pairing-reset-fresh').checked, true); assert.equal(f.$('pairing-reset-keep').disabled, true);
  assert.equal(f.$('pairing-reset-backup').checked, false); assert.equal(f.$('pairing-reset-backup').disabled, true);
  f.click('continue'); await flushReset(); assert.equal(f.$('pairing-reset-confirm').disabled, true);
  f.$('pairing-reset-restoration').checked = true; f.change('restoration'); f.click('confirm'); await flushReset();
  assert.equal(f.sent[0].requestId, id); assert.equal(f.sent[0].backup, false);
});

test('reset HTTPS keeps one title while pending, refreshed and failed reads update only its guidance', async () => {
  const pending = [], titleWrites = [];
  const owner = { version: 1, phase: 'ready', enabled: true, pair: { paired: true, ownerId: nodeId, localOwner: true } };
  const recipient = { ...owner, pair: { paired: true, ownerId: id, localOwner: false } };
  const f = resetWindowFixture({ webRequest: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) });
  let title = 'Web access after reset';
  Object.defineProperty(f.$('pairing-reset-https-title'), 'textContent', {
    get: () => title, set: value => { titleWrites.push(value); title = value; },
  });
  f.click(''); await flushReset();
  assert.match(f.$('pairing-reset-https-help').textContent, /^Checking current HTTPS setup/);
  assert.doesNotMatch(f.$('pairing-reset-https-help').textContent, /could not be confirmed|receiving computer first|Authorize current pair/);
  pending.shift().resolve(owner); await flushReset();
  assert.match(f.$('pairing-reset-https-help').textContent, /receiving computer first/);
  f.click('continue'); await flushReset();
  assert.equal(f.$('pairing-reset-https').open, true);
  assert.match(f.$('pairing-reset-https-help').textContent, /^Checking current HTTPS setup/);
  pending.shift().resolve(recipient); await flushReset();
  assert.match(f.$('pairing-reset-https-help').textContent, /Authorize current pair/);
  f.click('back'); await flushReset(); f.click('continue'); await flushReset();
  assert.match(f.$('pairing-reset-https-help').textContent, /^Checking current HTTPS setup/);
  pending.shift().reject(new Error('unavailable')); await flushReset();
  assert.match(f.$('pairing-reset-https-help').textContent, /could not be confirmed/);
  assert.equal(title, 'Web access after reset');
  assert.deepEqual(titleWrites, [], 'Neither a loading frame nor a completed read rewrites the summary');
  assert.equal(f.sent.length, 0); f.click('cancel'); await flushReset();
});

test('late HTTPS replies cannot end the current loading state after reopening reset', async () => {
  const pending = [];
  const owner = { version: 1, phase: 'ready', enabled: true, pair: { paired: true, ownerId: nodeId, localOwner: true } };
  const f = resetWindowFixture({ webRequest: () => new Promise(resolve => pending.push(resolve)) });
  f.click(''); await flushReset(); f.click('cancel'); f.click(''); await flushReset();
  pending.shift()(owner); await flushReset();
  assert.match(f.$('pairing-reset-https-help').textContent, /^Checking current HTTPS setup/);
  pending.shift()(owner); await flushReset();
  assert.match(f.$('pairing-reset-https-help').textContent, /receiving computer first/);
  assert.equal(f.$('pairing-reset-https-title').textContent, 'Web access after reset');
  assert.equal(f.sent.length, 0); f.click('cancel'); await flushReset();
});

test('history synchronization keeps fresh HTTPS guidance while separately invalidating reset consent', async () => {
  let finish;
  const owner = { version: 1, phase: 'ready', enabled: true, pair: { paired: true, ownerId: nodeId, localOwner: true } };
  const f = resetWindowFixture({ webRequest: () => new Promise(resolve => { finish = resolve; }) });
  f.click(''); await flushReset(); finish(owner); await flushReset();
  f.click('continue'); await flushReset();
  const changed = { ...f.view, reset: { ...f.view.reset, token: 'c'.repeat(64) } };
  await f.panel.update(changed);
  assert.match(f.$('pairing-reset-https-help').textContent, /^Checking current HTTPS setup/);
  finish(owner); await flushReset();
  assert.match(f.$('pairing-reset-https-help').textContent, /receiving computer first/);
  assert.equal(f.$('pairing-reset-confirm').disabled, true, 'The changed history still requires a new reset review');
  assert.match(f.$('pairing-reset-dialog-help').textContent, /Pairing changed during review/);
  f.click('confirm'); await flushReset(); assert.equal(f.sent.length, 0);
  f.click('cancel'); await flushReset();
});

test('changed local, pair or peer identity rejects a pending HTTPS read', async () => {
  const owner = { version: 1, phase: 'ready', enabled: true, pair: { paired: true, ownerId: nodeId, localOwner: true } };
  for (const change of ['local', 'pair', 'peer']) {
    let finish;
    const f = resetWindowFixture({ webRequest: () => new Promise(resolve => { finish = resolve; }) });
    const view = { ...f.view, pairId: id, peer: { ...f.view.peer, nodeId: '33333333-3333-4333-8333-333333333333' } };
    await f.panel.update(view); f.click(''); await flushReset();
    await f.panel.update({ ...view, ...(change === 'local' ? { nodeId: '44444444-4444-4444-8444-444444444444' }
      : change === 'pair' ? { pairId: '44444444-4444-4444-8444-444444444444' }
      : { peer: { ...view.peer, nodeId: '44444444-4444-4444-8444-444444444444' } }) });
    finish(owner); await flushReset();
    assert.match(f.$('pairing-reset-https-help').textContent, /could not be confirmed/, change);
    assert.doesNotMatch(f.$('pairing-reset-https-help').textContent, /receiving computer first/);
    assert.equal(f.sent.length, 0); f.click('cancel'); await flushReset();
  }
});

test('late HTTPS replies cannot overwrite a reopened window and review uses the shared owner/recipient rules', async () => {
  let resolveOld, reads = 0;
  const owner = { version: 1, phase: 'ready', enabled: true, pair: { paired: true, ownerId: nodeId, localOwner: true } };
  const recipient = { ...owner, pair: { paired: true, ownerId: id, localOwner: false } };
  const f = resetWindowFixture({ webRequest: () => ++reads === 1 ? new Promise(resolve => { resolveOld = resolve; }) : recipient });
  f.click(''); await flushReset(); f.click('cancel'); f.click(''); await flushReset();
  assert.match(f.$('pairing-reset-https-help').textContent, /Authorize current pair.*both computers/);
  resolveOld(owner); await flushReset();
  assert.match(f.$('pairing-reset-https-help').textContent, /Authorize current pair.*both computers/);
  assert.doesNotMatch(f.$('pairing-reset-https-help').textContent, /receiving computer first/);
  f.click('cancel'); await flushReset();
});

test('an interrupted reset arriving while choices are open cannot silently change the chosen backup consent', async () => {
  const f = resetWindowFixture(); f.click('');
  f.panel.update(resettable({ reset: { token: resetToken, pendingMode: 'fresh', pendingBackup: false, pendingRequestId: id } }));
  assert.equal(f.$('pairing-reset-continue').disabled, true);
  assert.match(f.$('pairing-reset-dialog-help').textContent, /saved reset choice changed/);
  f.click('continue'); await flushReset(); assert.equal(f.sent.length, 0);
  f.click('cancel'); f.click('');
  assert.equal(f.$('pairing-reset-fresh').checked, true); assert.equal(f.$('pairing-reset-backup').checked, false);
});
