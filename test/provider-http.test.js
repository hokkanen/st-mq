import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getEventListeners } from 'node:events';
import { createHttp } from '../src/acquisition/http.js';
import { fileTokenStore } from '../src/acquisition/token-store.js';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test('provider transport permits observations and auth only, refuses redirects and arbitrary origins', async () => {
  const calls = [];
  const http = createHttp({ fetchImpl: async (url, options) => { calls.push({ url, options }); return new Response('{"ok":true}'); } });
  assert.deepEqual(await http.json('https://api.easee.com/state/example/observations'), { ok: true });
  assert.equal(calls[0].options.redirect, 'error');
  await http.json('https://api.easee.com/api/accounts/login', { method: 'POST', body: '{}' });
  for (const [url, options] of [
    ['https://attacker.invalid/?token=secret', {}], ['http://api.easee.com/', {}],
    ['https://api.easee.com/api/chargers/example/commands/start_charging', { method: 'POST' }],
    ['https://user:secret@api.easee.com/', {}], ['https://api.easee.com:444/', {}],
  ]) await assert.rejects(http.json(url, options));
  assert.equal(calls.length, 2);
});

test('provider errors preserve status but never URL, credentials or provider-echoed bodies', async () => {
  const http = createHttp({ fetchImpl: async () => new Response('secret-response-body', { status: 429 }) });
  await assert.rejects(http.json('https://api.easee.com/?token=secret'), error => error.status === 429 && !JSON.stringify(error).includes('secret'));
  const failed = createHttp({ fetchImpl: async () => { throw new Error('https://api.easee.com/?secret=token'); } });
  await assert.rejects(failed.json('https://api.easee.com'), /provider-network-error/);
});

test('explicit charger takeover allows only enabling and non-authorizing resume under control authority', async () => {
  const calls = []; let authority = true;
  const http = createHttp({ allowChargerTakeover: true, canControl: () => authority,
    fetchImpl: async (url, options) => { calls.push({ url, options }); return new Response(null, { status: 204 }); } });
  const base = 'https://api.easee.com/api/chargers/fixture-charger';
  const resume = `${base}/commands/resume_charging`, settings = `${base}/settings`;
  const post = value => ({ method: 'POST', ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
  await http.text(resume, post());
  await http.text(settings, post({ enabled: true }));
  for (const [url, value] of [[resume, {}], [settings, { enabled: false }], [settings, { enabled: true, maxChargerCurrent: 32 }],
    [settings, {}], [`${base}/commands/start_charging`, undefined], [`${resume}?other=true`, undefined]])
    await assert.rejects(http.text(url, post(value)), /device-writes-not-allowed/);
  authority = false;
  await assert.rejects(http.text(resume, post()), /controller-authority-revoked/);
  assert.equal(calls.length, 2);
  const readOnly = createHttp({ fetchImpl: async () => { throw new Error('must not dispatch'); } });
  await assert.rejects(readOnly.text(resume, post()), /device-writes-not-allowed/);
  http.close(); readOnly.close();
});

test('native OCPP setup permits only bounded connection settings and version apply under authority', async () => {
  const calls = []; let authority = true;
  const http = createHttp({ allowOcppSetup: true, canControl: () => authority,
    fetchImpl: async (url, options) => { calls.push({ url, body: JSON.parse(options.body) }); return new Response(null, { status: 204 }); } });
  const store = 'https://api.easee.com/local-ocpp/v1/connection-details/fixture-charger';
  const apply = 'https://api.easee.com/local-ocpp/v1/connections/chargers/fixture-charger';
  const body = { connectivityMode: 'DualProtocol', chargePointId: 'fixture-charger', basicAuthPassword: 'fixture-setup-pass',
    websocketConnectionArgs: { url: 'ws://192.0.2.10:9001/ocpp', caCertificate: null, caCertificateDomain: null } };
  const post = value => ({ method: 'POST', body: JSON.stringify(value) });
  await http.text(store, post(body)); await http.text(apply, post({ version: 'fixture-config-version' }));
  await http.text(store, post({ ...body, connectivityMode: 'OcppOff' }));
  for (const [url, value] of [[store, { ...body, connectivityMode: 'OcppOnly' }], [store, { ...body, extra: true }],
    [store, { ...body, basicAuthPassword: 'short' }], [apply, { version: 'fixture-version', body }],
    [store+'?unexpected=true', body], ['https://api.easee.com/api/chargers/fixture-charger/commands/start_charging', {}]])
    await assert.rejects(http.text(url, post(value)), /device-writes-not-allowed/);
  authority = false;
  await assert.rejects(http.text(apply, post({ version: 'fixture-config-version' })), /controller-authority-revoked/);
  assert.equal(calls.length, 3);
  const readOnly = createHttp({ fetchImpl: async () => { throw new Error('must not dispatch'); } });
  await assert.rejects(readOnly.text(store, post(body)), /device-writes-not-allowed/);
});

test('body and lifetime bounds apply without Content-Length; pending requests stop on close', async () => {
  const oversized = createHttp({ maxBytes: 5, fetchImpl: async () => new Response('abcdef') });
  await assert.rejects(oversized.text('https://api.easee.com'), /too-large/);
  const broken = createHttp({ fetchImpl: async () => new Response('not JSON; secret=example') });
  await assert.rejects(broken.json('https://api.easee.com'), /invalid-provider-json/);
  const aborted = createHttp({ fetchImpl: (url, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))) });
  const request = aborted.json('https://api.easee.com');
  aborted.close();
  await assert.rejects(request, /aborted/);
  await assert.rejects(aborted.json('https://api.easee.com'), /closed/);
});

test('a request may extend its own deadline within the client bound without changing other requests', async () => {
  const pending = [];
  const http = createHttp({ timeoutMs: 20, fetchImpl: (url, { signal, timeoutMs }) => new Promise((resolve, reject) => {
    assert.equal(timeoutMs, undefined, 'the deadline is not forwarded to fetch');
    pending.push({ resolve, signal });
    signal.addEventListener('abort', () => reject(new Error('aborted')));
  }) });
  try {
    const slow = http.text('https://web-api.tp.entsoe.eu/api', { timeoutMs: 200 });
    const ordinary = http.text('https://dashboard.elering.ee/api/nps/price');
    await assert.rejects(ordinary, error => error.code === 'provider-request-timeout');
    assert.equal(pending[0].signal.aborted, false, 'the extended request outlives the client default');
    pending[0].resolve(new Response('synthetic-slow-body'));
    assert.equal(await slow, 'synthetic-slow-body');
    await assert.rejects(http.text('https://web-api.tp.entsoe.eu/api', { timeoutMs: 20 }),
      error => error.code === 'provider-request-timeout');
    for (const timeoutMs of [0, 1.5, 60_001, '60000', null])
      await assert.rejects(http.text('https://web-api.tp.entsoe.eu/api', { timeoutMs }),
        error => error.code === 'invalid-provider-timeout');
  } finally { http.close(); }
});

test('a provider deadline is distinguished from caller cancellation without exposing transport details', async () => {
  const http = createHttp({ timeoutMs: 10, fetchImpl: (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('synthetic-private-transport-detail')));
  }) });
  try {
    await assert.rejects(http.json('https://api.easee.com'), error =>
      error.code === 'provider-request-timeout' && !JSON.stringify(error).includes('synthetic-private'));
    const cancellation = new AbortController();
    const pending = http.json('https://api.easee.com', { signal: cancellation.signal });
    cancellation.abort();
    await assert.rejects(pending, error => error.code === 'provider-request-aborted');
  } finally { http.close(); }
});

for (const cancellation of ['caller', 'close', 'deadline']) {
  test(`a held response body is cancelled by ${cancellation} without accepting its partial JSON`, async () => {
    const reading = deferred(), external = new AbortController();
    let cancelled = 0;
    const http = createHttp({ timeoutMs: cancellation === 'deadline' ? 30 : 1000,
      // A valid JSON prefix is still incomplete until this source closes. The
      // transport must reject even when reader.cancel() resolves read as EOF.
      fetchImpl: async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"ok":true}')); },
        pull() { reading.resolve(); },
        cancel() { cancelled++; },
      })) });
    const response = http.json('https://api.easee.com/state/example/observations', { signal: external.signal });
    const rejected = assert.rejects(response, { code: cancellation === 'deadline'
      ? 'provider-request-timeout' : 'provider-request-aborted' });
    try {
      await reading.promise;
      if (cancellation === 'caller') external.abort();
      if (cancellation === 'close') http.close();
      await rejected;
      assert.equal(cancelled, 1);
    } finally { http.close(); }
  });
}

test('an aborted empty scheduling reply is not an acknowledged command', async () => {
  const entered = deferred(), reply = deferred(), external = new AbortController();
  const http = createHttp({ allowChargerTakeover: true, fetchImpl: async () => {
    entered.resolve(); await reply.promise; return new Response(null, { status: 204 });
  } });
  const response = http.text('https://api.easee.com/api/chargers/fixture-charger/commands/resume_charging',
    { method: 'POST', signal: external.signal });
  const rejected = assert.rejects(response, { code: 'provider-request-aborted' });
  try { await entered.promise; external.abort(); reply.resolve(); await rejected; }
  finally { reply.resolve(); http.close(); }
});

test('successful response removes its body cancellation listener from the caller signal', async () => {
  const external = new AbortController();
  let cancelled = 0, requestSignal;
  const http = createHttp({ fetchImpl: async (_url, { signal }) => {
    requestSignal = signal;
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"ok":true}')); controller.close(); },
      cancel() { cancelled++; },
    }));
  } });
  try {
    assert.deepEqual(await http.json('https://api.easee.com', { signal: external.signal }), { ok: true });
    assert.equal(getEventListeners(requestSignal, 'abort').length, 0);
    external.abort();
    assert.equal(cancelled, 0);
    assert.deepEqual(await http.json('https://api.easee.com'), { ok: true });
  } finally { http.close(); }
});

test('rate-limit delays are bounded and preserved without response secrets', async () => {
  for (const [header, expected] of [['120', 120_000], ['9999999', 86400_000], ['invalid', null]]) {
    const http = createHttp({ fetchImpl: async () => new Response('secret', { status: 429, headers: { 'Retry-After': header } }) });
    await assert.rejects(http.text('https://api.open-meteo.com/data/2.5/weather?appid=secret'), error =>
      error.status === 429 && error.retryAfterMs === expected && !JSON.stringify(error).includes('secret'));
    http.close();
  }
});

test('rotating tokens persist privately without copying username/password or modifying other settings', t => {
  const dir = mkdtempSync(join(tmpdir(), 'stmq-tokens-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'tokens.json');
  const tokens = fileTokenStore(path);
  assert.equal(tokens.load(), null);
  tokens.save({ accessToken: 'access-one', refreshToken: 'refresh-one', password: 'never-store' });
  assert.deepEqual(tokens.load(), { accessToken: 'access-one', refreshToken: 'refresh-one' });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readFileSync(path, 'utf8').includes('never-store'), false);
  tokens.save({ accessToken: 'access-two', refreshToken: 'refresh-two' });
  assert.equal(tokens.load().refreshToken, 'refresh-two');
});

test('rejected status and declared size cancel unread bodies', async () => {
  for (const options of [{ status: 503 }, { headers: { 'content-length': '900' } }]) {
    let cancelled = false;
    const http = createHttp({ maxBytes: 20, fetchImpl: async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    }), options) });
    await assert.rejects(http.text('https://api.easee.com'));
    assert.equal(cancelled, true);
    http.close();
  }
});


test('Easee cached tokens are bound to configured credentials and legacy caches require a new login', t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-account-token-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'tokens.json');
  const pair = { accessToken: 'synthetic-access-token', refreshToken: 'synthetic-refresh-token' };
  fileTokenStore(path).save(pair);
  const credentials = { user: 'synthetic-account', pw: 'synthetic-password' };
  const bound = fileTokenStore(path, credentials);
  assert.equal(bound.load(), null);
  bound.save(pair);
  assert.deepEqual(fileTokenStore(path, credentials).load(), pair);
  assert.equal(fileTokenStore(path, { ...credentials, user: 'synthetic-other' }).load(), null);
  assert.equal(fileTokenStore(path, { ...credentials, pw: 'synthetic-rotated-password' }).load(), null);
  assert.equal(readFileSync(path, 'utf8').includes(credentials.pw), false);
});
