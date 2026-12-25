import test from 'node:test';
import { testCompletionLimit } from '../scripts/lib/offline-test-profile.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/storage/store.js';
import { isImmutableValue } from '../src/domain/immutable.js';
import { Recorder } from '../src/storage/recorder.js';
import { createDatabaseBackup } from '../src/storage/backup.js';
import { createBackupCatalog, listBackupCatalog } from '../src/storage/backup-catalog.js';
import { createHistoryRecovery } from '../src/app/history-recovery.js';
import { createAppServer } from '../src/app/server.js';
import { apiResponseError } from '../chart/network.js';
import { createHistoryRecoveryActions } from '../chart/history-recovery.js';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const request = (action, extra = {}) => ({ action, requestId: randomUUID(), ...extra });
async function within(promise, milliseconds = 1500) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Cancellation waited for the held SQLite lock')), milliseconds);
  })]); } finally { clearTimeout(timer); }
}
async function waitingForWrite(store) {
  const deadline = performance.now() + testCompletionLimit(1500);
  while (store.writeQueueStatus().waitingSince === null) {
    assert(performance.now() < deadline, 'The save reached SQLite admission');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
async function settledView(coordinator) {
  const deadline = performance.now() + testCompletionLimit(5000);
  for (;;) {
    const view = await coordinator.view();
    if (!view.operationsLoading && !view.sourcesLoading) return view;
    assert(performance.now() < deadline, 'Background recovery lists complete');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'stmq-history-recovery-api-'));
  const store = new Store(join(root, 'live.sqlite'));
  const engine = { config: { input: 'mqtt' }, closeFireplace: async () => {}, checkpoint: { old: true } };
  let currentEngine = engine, control = true;
  const counts = { missing: 1, conflicts: 0, alreadyPresent: 0, skipped: 0 };
  const calls = [];
  const module = options.real ? await import('../src/recovery/service.js') : {
    listRecoveries: () => [],
    recoveryPreview: async value => { calls.push(['check', value]); return { previewId: 'a'.repeat(64), counts }; },
    recoverHistory: async value => {
      calls.push(['recover', value]);
      value.onPublish({ checkpoint: { recovered: true } });
      return { report: { status: 'complete', counts, imported: 1 } };
    },
    previewRecoveryRevision: async value => ({ previewId: 'b'.repeat(64), recoveryId: value.recoveryId, active: value.active, counts }),
    reviseRecovery: async value => { calls.push(['revise', value]); value.onPublish({ checkpoint: { revised: true } }); return { report: { status: 'complete', counts } }; },
    ...options.module,
  };
  const coordinatorOptions = { store, getEngine: () => currentEngine, canControl: () => control,
    getBackupCatalog: () => listBackupCatalog({ recording: { backupDirectory: join(root, 'exports') } }), recoveryModule: async () => module, ...options.coordinator };
  let coordinator = createHistoryRecovery(coordinatorOptions);
  await coordinator.initialize();
  const server = createAppServer({ engine, store, chartService: { overview() {} }, historyRecovery: coordinator,
    controlAuthority: { canControl: () => control, status: () => ({}) }, ...options.server });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await coordinator.close(); await new Promise(resolve => server.close(resolve)); store.close(); await rm(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function post(value, extra = {}) {
    return fetch(`${base}/api/history-recovery/action`, { method: 'POST', headers: { 'content-type': 'application/json', ...extra.headers },
      body: JSON.stringify(value), ...extra });
  }
  async function upload(bytes, extra = {}) {
    return fetch(`${base}/api/history-recovery/upload`, { method: 'POST', body: bytes,
      headers: { 'content-type': 'application/vnd.sqlite3', ...extra.headers }, ...extra });
  }
  async function backup() {
    const path = join(root, `${randomUUID()}.sqlite`);
    await createDatabaseBackup({ sourcePath: store.path, destination: path });
    return readFile(path);
  }
  async function restartCoordinator() { await coordinator.close(); coordinator = createHistoryRecovery(coordinatorOptions); await coordinator.initialize(); return coordinator; }
  return { root, store, engine, calls, coordinator, backup, base, upload, post, restartCoordinator,
    loseAuthority: () => { control = false; coordinator.cancel(); }, replaceEngine: () => { currentEngine = { ...engine }; } };
}

for (const outcome of ['success', 'failure', 'cancelled']) test(`recovery flushes pending source metadata and releases immediate recording after ${outcome}`, { timeout: testCompletionLimit(15_000) }, async t => {
  const entered = deferred(), gate = deferred();
  const f = await fixture(t, { module: { recoverHistory: async value => {
    entered.resolve();
    await new Promise(resolve => {
      const stop = () => resolve();
      value.signal.addEventListener('abort', stop, { once: true });
      gate.promise.then(() => { value.signal.removeEventListener('abort', stop); resolve(); });
    });
    if (outcome === 'failure' || value.signal.aborted) throw new Error('Synthetic recovery interruption');
    value.onPublish({ checkpoint: { recovered: true } });
    return { report: { status: 'complete' } };
  } } });
  t.after(() => gate.resolve());
  const at = Date.now() - 10_000;
  f.engine.recorder = new Recorder(f.store, { clock: () => at + 10_000 });
  const recorder = f.engine.recorder;
  const put = offset => f.store.runWrite(() => recorder.record({ source: 'husdata-h66', device: 'synthetic-pump',
    signal: 'supply_temperature', value: 20, unit: 'degC', sourceTime: at + offset, receivedAt: at + offset, quality: [] }));
  await put(0); await put(1000);
  assert.equal(recorder.pendingSignals.size, 1);
  const source = await (await f.upload(await f.backup())).json();
  await f.post(request('check', { sourceId: source.sourceId, installationConfirmed: true }));
  await f.coordinator.settled();
  await f.post(request('recover', { previewId: 'a'.repeat(64), confirmed: true }));
  await within(entered.promise, testCompletionLimit(5000));
  assert.equal(recorder.pendingSignals.size, 0);
  assert.equal(f.store.db.prepare('SELECT samples FROM recorder_coverage').get().samples, 2);
  await put(2000);
  assert.equal(recorder.pendingSignals.size, 0, 'A running history mutation sees subsequent confirmed receipts immediately');
  assert.equal(f.store.db.prepare('SELECT samples FROM recorder_coverage').get().samples, 3);
  if (outcome === 'cancelled') f.loseAuthority();
  gate.resolve(); await f.coordinator.settled();
  assert.equal(recorder.metadataHolds.size, 0);
  if (outcome !== 'cancelled') {
    await put(3000);
    assert.equal(recorder.pendingSignals.size, 1, 'Ordinary batching resumes after the operation settles');
  }
});

test('full recovery verification is opt-in, required before publication and rejects invalid option types', async t => {
  const verified = [];
  const f = await fixture(t, { coordinator: { fullVerifier: async value => { verified.push(value.dbPath); } } });
  const source = await (await f.upload(await f.backup())).json();
  assert.equal((await f.post(request('check', { sourceId: source.sourceId, installationConfirmed: true }))).status, 202);
  await f.coordinator.settled(); assert.equal(verified.length, 0);
  assert.equal((await f.post(request('check', { sourceId: source.sourceId, installationConfirmed: true, verifyWithFullSnapshot: true }))).status, 202);
  await f.coordinator.settled(); assert.equal(verified.length, 2); assert.equal(verified[0], f.store.path);
  assert.equal((await f.post(request('recover', { previewId: 'a'.repeat(64), confirmed: true, verifyWithFullSnapshot: true }))).status, 202);
  await f.coordinator.settled(); assert.equal(verified.length, 4);
  for (const action of ['revert', 'restore']) {
    const before = verified.length;
    assert.equal((await f.post(request(`review-${action}`, { operationId: 'fixture', verifyWithFullSnapshot: true }))).status, 202);
    await f.coordinator.settled(); assert.equal(verified.length, before + 1);
    assert.equal((await f.post(request(action, { previewId: 'b'.repeat(64), confirmed: true, verifyWithFullSnapshot: true }))).status, 202);
    await f.coordinator.settled(); assert.equal(verified.length, before + 2);
    assert.deepEqual(verified.slice(before), [f.store.path, f.store.path]);
  }
  assert.equal((await f.post(request('check', { sourceId: source.sourceId, installationConfirmed: true, verifyWithFullSnapshot: 'yes' }))).status, 400);
  assert.equal(verified.length, 8);
});

test('a reviewed source remains unpublished while its full verification is pending or fails', async t => {
  const entered = deferred(), gate = deferred();
  let reviewed = false;
  const f = await fixture(t, { module: { recoveryPreview: async () => {
    reviewed = true;
    return { previewId: 'a'.repeat(64), status: 'checked', model: { status: 'not-assessed' } };
  } }, coordinator: { fullVerifier: async () => {
    assert(reviewed, 'The short source review precedes the independent full audit');
    entered.resolve(); await gate.promise;
    throw Object.assign(new Error('Synthetic full verification failure'), { code: 'database_integrity_failed' });
  } } });
  const done = f.coordinator.checkPath({ donorJournalPath: 'unused-synthetic-source',
    source: { id: 'peer', kind: 'peer', label: 'Paired computer' }, verifyWithFullSnapshot: true });
  const failed = assert.rejects(done, { code: 'database_integrity_failed' });
  try {
    await within(entered.promise);
    let view = await f.coordinator.view();
    assert.equal(view.job.status, 'running'); assert.equal(view.preview, null);
    gate.resolve(); await failed;
    view = await f.coordinator.view();
    assert.equal(view.job.status, 'error'); assert.equal(view.preview, null);
    assert.equal(view.job.errorCode, 'database_integrity_failed');
  } finally { gate.resolve(); await failed; }
});

test('standalone upload, explicit source review, recovery publication and retry receipts share durable coordinator state', async t => {
  const f = await fixture(t);
  const response = await f.upload(await f.backup());
  assert.equal(response.status, 201);
  const source = await response.json();
  assert.equal(source.source.kind, 'upload');
  const files = await readdir(join(f.root, 'history-recovery', 'uploads'));
  assert.equal(files.length, 1);
  assert.equal((await stat(join(f.root, 'history-recovery', 'uploads', files[0]))).mode & 0o777, 0o600);
  const abandoned = join(f.root, 'history-recovery', 'uploads', `${randomUUID()}.partial`);
  await writeFile(abandoned, 'incomplete synthetic upload');
  assert.equal((await f.upload(await f.backup())).status, 201);
  const retainedFiles = await readdir(join(f.root, 'history-recovery', 'uploads'));
  assert.equal(retainedFiles.length, 2);
  assert(retainedFiles.includes(files[0]), 'registered donor remains available after abandoned staging cleanup');
  assert.equal((await f.post(request('check', { sourceId: source.sourceId }))).status, 409);
  const check = request('check', { sourceId: source.sourceId, installationConfirmed: true });
  assert.equal((await f.post(check)).status, 202);
  await f.coordinator.settled();
  const view = await f.coordinator.view();
  assert.equal(view.preview.previewId, 'a'.repeat(64));
  assert.equal(JSON.stringify(view).includes(f.root), false, 'public state contains no private paths');
  const apply = request('recover', { previewId: view.preview.previewId, confirmed: true });
  assert.equal((await f.post(apply)).status, 202);
  await f.coordinator.settled();
  assert.deepEqual(f.engine.checkpoint, { recovered: true });
  assert(isImmutableValue(f.engine.checkpoint), 'control turns share the recovered model instead of copying it at every step');
  assert.equal(f.calls.filter(([kind]) => kind === 'recover').length, 1);
  assert.equal((await f.post(apply)).status, 202);
  assert.equal(f.calls.filter(([kind]) => kind === 'recover').length, 1);
  assert.equal((await f.post({ ...apply, previewId: 'changed' })).status, 409);
  const reopened = await f.restartCoordinator();
  assert.equal((await reopened.view()).job.status, 'complete');
  await reopened.action(apply);
  assert.equal(f.calls.filter(([kind]) => kind === 'recover').length, 1);
});

test('recovery and reversal with unchanged learning preserve a newer live model while its cache lags', async t => {
  const saved = { journalCursor: 10, model: { coefficient: 1 } };
  const live = { journalCursor: 12, model: { coefficient: 2 } };
  const unchanged = async value => {
    value.onPublish({ report: { model: { status: 'unchanged' } }, checkpoint: saved });
    return { report: { status: 'complete', model: { status: 'unchanged' } } };
  };
  const f = await fixture(t, { module: { recoverHistory: unchanged, reviseRecovery: unchanged } });
  f.store.setState('adaptive:mqtt', saved);
  f.engine.checkpoint = live;
  const acceptedPlan = { id: 'invented-accepted-cycle' };
  f.engine.pendingPlan = acceptedPlan;
  const source = await (await f.upload(await f.backup())).json();
  assert.equal((await f.post(request('check', { sourceId: source.sourceId, installationConfirmed: true }))).status, 202);
  await f.coordinator.settled();
  assert.equal((await f.post(request('recover', { previewId: 'a'.repeat(64), confirmed: true }))).status, 202);
  await f.coordinator.settled();
  assert.equal(f.engine.checkpoint, live);
  assert.deepEqual(f.engine.pendingPlan, acceptedPlan);
  for (const action of ['revert', 'restore']) {
    assert.equal((await f.post(request(`review-${action}`, { operationId: 'fixture' }))).status, 202);
    await f.coordinator.settled();
    assert.equal((await f.post(request(action, { previewId: 'b'.repeat(64), confirmed: true }))).status, 202);
    await f.coordinator.settled();
    assert.equal(f.engine.checkpoint, live, `${action} does not replace live learning with its older cache`);
    assert.deepEqual(f.engine.pendingPlan, acceptedPlan, `${action} retains accepted execution intent`);
  }
  assert.deepEqual(f.store.getState('adaptive:mqtt'), saved, 'the fixture keeps the cache delayed throughout');
});

test('upload rejects arbitrary paths, non-SQLite data, WAL files, size excess and family access', async t => {
  const f = await fixture(t, { coordinator: { maxUploadBytes: 1024 }, server: { token: 'synthetic-admin', familyToken: 'synthetic-family' } });
  const admin = { headers: { authorization: 'Bearer synthetic-admin', 'content-type': 'application/vnd.sqlite3' } };
  const invalid = await f.upload(Buffer.alloc(200), admin);
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, 'recovery_upload_not_database');
  const header = Buffer.alloc(200); header.write('SQLite format 3\0'); header[18] = 2; header[19] = 2;
  const working = await f.upload(header, admin);
  assert.equal(working.status, 400);
  assert.equal((await working.json()).code, 'recovery_upload_not_snapshot');
  const oversized = await f.upload(Buffer.alloc(1025), admin);
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).code, 'recovery_upload_too_large');
  assert.equal((await f.upload(header, { headers: { authorization: 'Bearer synthetic-family' } })).status, 403);
  assert.equal((await f.post(request('check', { sourceId: '/invented/private.sqlite', installationConfirmed: true }),
    { headers: { authorization: 'Bearer synthetic-admin', 'content-type': 'application/json' } })).status, 409);
  assert.equal((await f.post(request('check', { path: '/invented/private.sqlite' }),
    { headers: { authorization: 'Bearer synthetic-admin', 'content-type': 'application/json' } })).status, 400);
  assert.deepEqual(await readdir(join(f.root, 'history-recovery', 'uploads')), []);
  assert.equal(f.calls.length, 0);
});

test('running source recovery fences correction/configuration writes and cancellation preserves the old model', async t => {
  const entered = deferred();
  const f = await fixture(t, { module: { recoverHistory: async ({ signal }) => {
    entered.resolve();
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(Error('private /secret/path')), { once: true }));
  } } });
  const source = await (await f.upload(await f.backup())).json();
  await f.post(request('check', { sourceId: source.sourceId, installationConfirmed: true })); await f.coordinator.settled();
  await f.post(request('recover', { previewId: (await f.coordinator.view()).preview.previewId, confirmed: true }));
  await entered.promise;
  for (const path of ['/api/fireplace', '/api/sensor-changes/revert', '/api/settings/reload']) {
    const response = await fetch(`${f.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 409, path);
  }
  f.loseAuthority(); await f.coordinator.settled();
  const view = await f.coordinator.view();
  assert.equal(view.available, false); assert.equal(view.job.status, 'interrupted');
  assert.equal(view.job.error.includes('/secret'), false);
  assert.deepEqual(f.engine.checkpoint, { old: true });
});

test('recovery API does not expose private paths or rejected JSON content in unexpected errors', async t => {
  const f = await fixture(t);
  const backup = await f.backup();
  await writeFile(join(f.root, 'history-recovery'), 'synthetic storage obstruction');
  const upload = await f.upload(backup);
  assert.equal(upload.status, 503);
  assert.deepEqual(await upload.json(), { code: 'recovery_storage_not_ready', error: 'Recovery working storage is unavailable. Check this computer’s storage and access permissions before retrying.' });
  const malformed = await fetch(`${f.base}/api/history-recovery/action`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: '{"private":"/invented/private-source.sqlite", invalid}' });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { code: 'recovery_request_invalid', error: 'The recovery request must contain valid supported input.' });
});

test('actual recovery rejections retain their distinct cause through the browser action controller', async t => {
  const f = await fixture(t);
  const actions = createHistoryRecoveryActions({ request: async (_path, body) => {
    const response = await f.post(body), result = await response.json();
    if (!response.ok) throw apiResponseError(response, result, { mutation: true });
    return result;
  } });
  actions.update({ available: true });
  await actions.run('check', { sourceId: 'missing-backup' });
  assert.match(actions.snapshot().message, /Confirm.*this household/);
  assert.equal(actions.snapshot().pending, null);
  await actions.run('check', { sourceId: 'missing-backup', installationConfirmed: true });
  assert.match(actions.snapshot().message, /Choose an available.*backup/);
  assert.doesNotMatch(actions.snapshot().message, /another operation|reviewed history changed/);
  assert.equal(f.calls.length, 0, 'Rejected requests never start a source check');
});

for (const scenario of ['timeout', 'cancelled', 'permission']) {
  test(`upload ${scenario} reports its actual boundary and does not register the partial backup`, async t => {
    const f = await fixture(t, { coordinator: { uploadTimeoutMs: scenario === 'timeout' ? 30 : 60_000 } });
    const entered = deferred(), resume = deferred();
    let allowed = true;
    const header = Buffer.alloc(200); header.write('SQLite format 3\0'); header[18] = 1; header[19] = 1;
    const stream = { headers: { 'content-type': 'application/vnd.sqlite3' }, destroy() {},
      async *[Symbol.asyncIterator]() { entered.resolve(); await resume.promise; yield header; } };
    const upload = f.coordinator.upload(stream, () => allowed);
    const rejected = assert.rejects(upload, { code: { timeout: 'recovery_upload_timed_out', cancelled: 'recovery_upload_interrupted',
      permission: 'recovery_upload_authority_changed' }[scenario] });
    await entered.promise;
    if (scenario === 'timeout') await new Promise(resolve => setTimeout(resolve, 40));
    else if (scenario === 'cancelled') f.coordinator.cancel();
    else allowed = false;
    resume.resolve(); await rejected;
    assert.deepEqual(await readdir(join(f.root, 'history-recovery', 'uploads')), []);
    assert.equal((await f.coordinator.view()).sources.some(source => source.kind === 'upload'), false);
  });
}

test('reversal requires a matching reviewed action and publishes through the same coordinator', async t => {
  const f = await fixture(t), operationId = randomUUID();
  await f.post(request('review-revert', { operationId })); await f.coordinator.settled();
  const view = await f.coordinator.view();
  assert.equal(view.job.operationId, operationId);
  assert.equal((await f.post(request('restore', { previewId: view.preview.previewId, confirmed: true }))).status, 409);
  assert.equal((await f.post(request('revert', { previewId: view.preview.previewId, confirmed: true }))).status, 202);
  await f.coordinator.settled();
  assert.deepEqual(f.engine.checkpoint, { revised: true });
  assert(isImmutableValue(f.engine.checkpoint), 'control turns share the revised model instead of copying it at every step');
  assert.equal(f.calls[0][1].active, false);
  assert.equal(f.calls[0][1].recoveryId, operationId);
});

test('another input dependency reports its safe explanation and remains blocked after reopening', async t => {
  const f = await fixture(t, { module: { previewRecoveryRevision: async () => {
    throw Object.assign(new Error('/invented/private-source.sqlite'), { code: 'recovery_other_input' });
  } } });
  await f.post(request('review-revert', { operationId: randomUUID() }));
  await f.coordinator.settled();
  const reopened = await f.restartCoordinator(), view = await reopened.view();
  assert.equal(view.job.status, 'error');
  assert.equal(view.preview, null);
  assert.equal(view.job.error, 'This recovery affects saved learning in another input. Keep it active or use a separate database for that input.');
  assert.deepEqual(f.engine.checkpoint, { old: true });
});

test('a crash receipt is marked interrupted without automatically granting another recovery', async t => {
  const f = await fixture(t);
  const requestId = randomUUID();
  f.store.setState('history-recovery:coordinator', { version: 1, sources: [], receipts: [],
    job: { id: requestId, requestId, kind: 'recover', status: 'running', startedAt: Date.now(), source: null },
    review: { kind: 'recover', preview: { previewId: 'obsolete' } } });
  f.store.setState('recovery:active:mqtt', { status: 'importing' });
  const reopened = await f.restartCoordinator();
  const view = await reopened.view();
  assert.equal(view.job.status, 'interrupted'); assert.equal(view.preview, null);
  assert.equal(f.store.getState('recovery:active:mqtt').status, 'failed');
  assert.equal(f.calls.length, 0);
});

test('saved source listing accepts only application export names and issues opaque source IDs', async t => {
  const f = await fixture(t), { mkdir, symlink } = await import('node:fs/promises');
  const exports = join(f.root, 'exports'); await mkdir(exports);
  const bytes = await f.backup();
  await writeFile(join(exports, 'stmq-2026-10-03T12-00-00-000Z.sqlite'), bytes);
  await writeFile(join(exports, 'unrelated.sqlite'), bytes);
  await symlink(join(exports, 'unrelated.sqlite'), join(exports, 'stmq-2026-10-03T13-00-00-000Z.sqlite'));
  const view = await settledView(f.coordinator);
  assert.equal(view.sources.length, 1); assert.equal(view.sources[0].kind, 'backup');
  assert.match(view.sources[0].id, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(view).includes(f.root), false);
});

test('unknown saved source and job fields fail closed before private metadata can be exposed', async t => {
  const f = await fixture(t);
  const base = { version: 1, sources: [], receipts: [], job: null, review: null };
  for (const invalid of [
    { ...base, sources: [{ id: randomUUID(), kind: 'upload', label: 'Uploaded database', path: '/invented/private.sqlite' }] },
    { ...base, job: { id: randomUUID(), kind: 'recover', status: 'complete', path: '/invented/private.sqlite' } },
    { ...base, review: { kind: 'recover', preview: { previewId: 'a'.repeat(64), path: '/invented/private.sqlite' } } },
  ]) {
    f.store.setState('history-recovery:coordinator', invalid);
    assert.throws(() => createHistoryRecovery({ store: f.store, getEngine: () => f.engine }), /Saved recovery state is invalid/);
  }
});

test('shutdown cancels an unfinished upload and removes the private partial file before completing', async t => {
  const f = await fixture(t), stream = new PassThrough();
  stream.headers = { 'content-type': 'application/vnd.sqlite3' };
  const header = Buffer.alloc(100); header.write('SQLite format 3\0'); header[18] = 1; header[19] = 1;
  const outcome = f.coordinator.upload(stream).catch(error => error);
  stream.write(header);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.coordinator.busy(), true);
  await f.coordinator.close();
  assert(await outcome instanceof Error);
  assert.deepEqual(await readdir(join(f.root, 'history-recovery', 'uploads')), []);
  assert.equal(f.store.getState('history-recovery:coordinator'), null);
});

test('cancelling queued recovery admission finishes before an external writer releases SQLite', async t => {
  const f = await fixture(t), lock = new DatabaseSync(f.store.path);
  lock.exec('BEGIN IMMEDIATE');
  try {
    const outcome = f.coordinator.checkPath({ donorPath: 'unused-synthetic-path', source: { kind: 'upload', label: 'Uploaded database' } }).catch(error => error);
    await waitingForWrite(f.store);
    await within(f.coordinator.close());
    assert(await outcome instanceof Error);
    assert.equal(f.calls.length, 0, 'The cancelled initial save cannot start the worker');
    assert.equal(f.store.writeQueueStatus().pending, 0);
    assert.equal(f.store.getState('history-recovery:coordinator'), null);
  } finally { lock.exec('ROLLBACK'); lock.close(); }
});

test('transient progress stays available under a writer lock and cancellation preserves the durable running record for startup reconciliation without waiting on SQLite', async t => {
  let lock; const reported = deferred();
  const f = await fixture(t, { module: { recoveryPreview: async ({ onProgress, signal }) => {
    lock.exec('BEGIN IMMEDIATE');
    await onProgress({ phase: 'checking', processed: 1 });
    reported.resolve();
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('Cancelled synthetic worker')), { once: true }));
  } } });
  lock = new DatabaseSync(f.store.path);
  try {
    const outcome = f.coordinator.checkPath({ donorPath: 'unused-synthetic-path', source: { kind: 'upload', label: 'Uploaded database' } }).catch(error => error);
    await within(reported.promise);
    assert.equal(f.store.writeQueueStatus().pending, 0, 'Progress performs no persistent write');
    assert.equal(f.coordinator.currentJob().progress.processed, 1);
    assert.equal(f.store.getState('history-recovery:coordinator').job.progress, undefined);
    await within(f.coordinator.close());
    assert(await outcome instanceof Error);
    assert.equal(f.coordinator.currentJob().status, 'interrupted');
    assert.equal(f.store.getState('history-recovery:coordinator').job.status, 'running');
    assert.equal(f.store.writeQueueStatus().pending, 0);
  } finally { lock.exec('ROLLBACK'); lock.close(); }
  const reopened = await f.restartCoordinator();
  assert.equal(reopened.currentJob().status, 'interrupted');
  assert.deepEqual(f.engine.checkpoint, { old: true });
});

test('shutdown cancels a completed upload waiting for registration and preserves earlier donor copies', async t => {
  const f = await fixture(t), bytes = await f.backup();
  const original = await (await f.upload(bytes)).json();
  const before = f.store.getState('history-recovery:coordinator');
  const lock = new DatabaseSync(f.store.path), stream = new PassThrough();
  stream.headers = { 'content-type': 'application/vnd.sqlite3' };
  lock.exec('BEGIN IMMEDIATE');
  try {
    const outcome = f.coordinator.upload(stream).catch(error => error);
    stream.end(bytes);
    await waitingForWrite(f.store);
    await within(f.coordinator.close());
    assert(await outcome instanceof Error);
    assert.deepEqual(await readdir(join(f.root, 'history-recovery', 'uploads')), [`${original.sourceId}.sqlite`]);
    assert.deepEqual(f.store.getState('history-recovery:coordinator'), before);
    assert.deepEqual(f.store.getState('history-recovery:coordinator').sources.map(source => source.id), [original.sourceId]);
    assert.equal(f.store.writeQueueStatus().pending, 0);
  } finally { lock.exec('ROLLBACK'); lock.close(); }
});

test('real backup upload recovers, reverts and restores an old contribution while newer local history survives', async t => {
  const f = await fixture(t, { real: true });
  const donor = new Store(join(f.root, 'donor.sqlite'));
  const observation = (store, at, value) => store.observation({ source: 'synthetic', device: 'invented-house',
    signal: 'indoor_temperature', unit: 'degC', value, sourceTime: at, receivedAt: at });
  const at = Date.parse('2026-01-01T00:00:00Z');
  const permission = { version: 3, features: { home: { enabled: false, identity: 'a'.repeat(64), targetIdentity: null,
    pause: { id: 'synthetic-pause', createdAt: at, expiresAt: null }, revision: 1 } } };
  f.store.setState('automation:mqtt', permission);
  const donorBackup = join(f.root, 'portable.sqlite');
  try {
    observation(donor, at, 21);
    donor.setState('automation:mqtt', { version: 3, features: { home: { ...permission.features.home,
      enabled: true, targetIdentity: 'b'.repeat(64), pause: null } } });
    await createDatabaseBackup({ sourcePath: donor.path, destination: donorBackup });
  } finally { donor.close(); }
  const uploaded = await (await f.upload(await readFile(donorBackup))).json();
  await f.post(request('check', { sourceId: uploaded.sourceId, installationConfirmed: true }));
  await f.coordinator.settled();
  let view = await f.coordinator.view();
  assert.equal(view.job.status, 'complete', JSON.stringify(view.job));
  assert.equal(view.preview.status, 'checked');
  assert.equal(view.preview.counts, undefined);
  assert.equal(view.preview.tables.find(row => row.name === 'observations').count, 1);
  assert.equal(view.preview.coverage.categories.find(row => row.name === 'temperatures').source.count, 1);
  const reportReader = createHistoryRecovery({ store: f.store,getEngine: () => f.engine,getBackupCatalog: () => listBackupCatalog({ recording: { backupDirectory: join(f.root,'exports') } }) });
  try { assert.equal((await reportReader.view()).preview.coverage.categories.find(row => row.name === 'temperatures').source.count, 1,
    'The bounded read-only report survives coordinator reopening'); } finally { await reportReader.close(); }
  await f.post(request('recover', { previewId: view.preview.previewId, confirmed: true }));
  await f.coordinator.settled();
  view = await f.coordinator.view();
  assert.equal(view.job.status, 'complete', JSON.stringify(view.job));
  assert.equal(f.store.observations().length, 1);
  assert.deepEqual(f.store.getState('automation:mqtt'), permission, 'source confirmation grants no automatic control permission');
  view = await settledView(f.coordinator);
  const operationId = view.operations[0].id;
  assert.equal(view.operations[0].source.kind, 'upload');
  assert.deepEqual(Object.keys(view.operations[0].source).sort(), ['kind', 'label']);
  observation(f.store, at + 60_000, 22);
  for (const [action, expected] of [['revert', [22]], ['restore', [21, 22]]]) {
    await f.post(request(`review-${action}`, { operationId })); await f.coordinator.settled();
    view = await f.coordinator.view();
    assert.equal(view.job.status, 'complete', JSON.stringify(view.job));
    assert.equal(view.preview.impact.direct, 1);
    const reviewReader = createHistoryRecovery({ store: f.store,getEngine: () => f.engine,getBackupCatalog: () => listBackupCatalog({ recording: { backupDirectory: join(f.root,'exports') } }) });
    try { assert.equal((await reviewReader.view()).preview.impact.categories[0].from, at,
      'Exact bounded revision impact survives coordinator reopening'); } finally { await reviewReader.close(); }
    await f.post(request(action, { previewId: view.preview.previewId, confirmed: true })); await f.coordinator.settled();
    view = await f.coordinator.view();
    assert.equal(view.job.status, 'complete', JSON.stringify(view.job));
    assert.deepEqual(f.store.observations().map(row => row.value), expected);
    assert.deepEqual(f.store.getState('automation:mqtt'), permission);
  }
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM observations').get().n, 2, 'original rows remain immutable');
  const reopened = await f.restartCoordinator();
  assert.equal((await reopened.view()).job.status, 'complete');
});

test('routine recovery source polling uses the shared cached catalog and explicit selection refreshes missing copies', async t => {
  let catalog, now = Date.now();
  const forces = [];
  const f = await fixture(t, { coordinator: { clock: () => now, getBackupCatalog: options => {
    forces.push(options.force); return catalog.list(options);
  } } });
  const backupDirectory = join(f.root, 'exports');
  catalog = createBackupCatalog({ getConfig: () => ({ recording: { backupDirectory } }), clock: () => now });
  const first = join(backupDirectory, 'stmq-2026-10-11T00-00-00-001Z.sqlite');
  await createDatabaseBackup({ sourcePath: f.store.path, destination: first });
  const initial = await settledView(f.coordinator);
  assert.equal(initial.sources.length, 1);
  assert.deepEqual(forces, [false]);
  const second = join(backupDirectory, 'stmq-2026-10-11T00-00-00-002Z.sqlite');
  await createDatabaseBackup({ sourcePath: f.store.path, destination: second });
  now += 5001;
  await f.coordinator.view();
  await new Promise(resolve => setTimeout(resolve, 20));
  const routine = await f.coordinator.view();
  assert.deepEqual(forces, [false, false]);
  assert.equal(routine.sources.length, 1, 'Ordinary five-second polling does not rescan the shared five-minute inventory');
  await rm(first);
  await assert.rejects(f.coordinator.action(request('check', { sourceId: initial.sources[0].id, installationConfirmed: true })),
    { code: 'recovery_source_missing' });
  assert.equal(forces.at(-1), true);
  assert.equal(f.calls.length, 0, 'Fresh source discovery refuses the removed file before starting a source worker');
  assert.equal((await f.coordinator.view()).sources.length, 1);
});
