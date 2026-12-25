import test from 'node:test';
import assert from 'node:assert/strict';
import { readChartResponse } from '../chart/chart-stream.js';
import { fetchChartResponse } from '../chart/chart-request.js';
import { applicationUrl, usesHomeAssistantLogin, authenticationMessage, createPollingRequest,
  fetchJsonResponse, apiResponseError, withReadDeadline, createCommunicationWatch, responseReadError,
  connectionFailure, connectionLossMessage } from '../chart/network.js';
import { getEventListeners } from 'node:events';
import { chartQuery } from '../chart/history-model.js';

test('dashboard requests retain the Home Assistant ingress prefix for reads and mutations', () => {
  const base = 'https://home.example/api/hassio_ingress/example-session/';
  for (const path of ['/api/status', '/api/events?view=important&area=all&limit=40', '/api/settings/reload',
    '/api/fireplace', '/api/fireplace/remove', '/api/temporary', '/api/heating-test',
    '/api/test/h66', '/api/recording-overview', '/api/energy-audits',
    chartQuery({ startDate: '2026-09-08', endDate: '2026-09-08', left: 'power' }),
    'share/st-mq/easee.csv', './share/st-mq/st-mq.csv']) {
    const url = new URL(applicationUrl(path, base));
    assert.equal(url.origin, 'https://home.example');
    assert.ok(url.pathname.startsWith('/api/hassio_ingress/example-session/'));
    assert.equal(url.search, new URL(path, 'https://example.invalid').search);
  }
});

test('standalone API paths remain local with root and index document URLs', () => {
  for (const base of ['http://127.0.0.1:1234/', 'http://127.0.0.1:1234/index.html']) {
    assert.equal(applicationUrl('/api/status', base), 'http://127.0.0.1:1234/api/status');
  }
});

test('ingress login errors direct users back to Home Assistant without requesting an application token', () => {
  assert.equal(usesHomeAssistantLogin('/api/hassio_ingress/example-session/'), true);
  assert.equal(usesHomeAssistantLogin('/api/hassio_ingress/example-session/index.html'), true);
  for (const path of ['/', '/index.html', '/api/status', '/api/hassio_ingress/']) assert.equal(usesHomeAssistantLogin(path), false);
  assert.match(authenticationMessage(true), /Reopen this application from the host dashboard/);
  assert.doesNotMatch(authenticationMessage(true), /access token/);
  assert.match(authenticationMessage(false), /password/);
});

test('HA ingress plaintext 401 and unfinished error bodies reach authentication handling immediately', async () => {
  for (const response of [new Response('401: Unauthorized', { status: 401 }),
    new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('401:')); } }), { status: 401 })]) {
    const result = await fetchJsonResponse('/api/status', {}, { fetchImpl: async () => response });
    assert.equal(result.response.status, 401);
    assert.deepEqual(result.result, {});
    assert.equal(response.bodyUsed, true);
  }
});

test('non-JSON proxy failures preserve their HTTP status while successful malformed JSON still fails', async () => {
  const failed = await fetchJsonResponse('/api/status', {}, {
    fetchImpl: async () => new Response('<html>Gateway unavailable</html>', { status: 502 }),
  });
  assert.equal(failed.response.status, 502);
  assert.deepEqual(failed.result, {});
  const readError = apiResponseError(failed.response, failed.result);
  assert.match(readError.message, /requested information.*HTTP 502/);
  assert.doesNotMatch(readError.message, /<html>|will retry|network.*down/i);
  assert.match(apiResponseError(failed.response, failed.result, { mutation: true }).message, /could not confirm.*Check the current result/);
  await assert.rejects(fetchJsonResponse('/api/status', {}, {
    fetchImpl: async () => new Response('malformed successful response containing private fixture data'),
  }), error => {
    assert(error instanceof SyntaxError);
    assert.match(error.message, /unreadable response/);
    assert.doesNotMatch(error.message, /private fixture/);
    return true;
  });
});

test('authored error codes reach feature-specific recovery without exposing arbitrary metadata', () => {
  const error = apiResponseError({ status: 409 }, { error: 'Review this backup first.', code: 'recovery_review_required',
    path: '/private/fixture.sqlite', cause: 'private transport body' });
  assert.equal(error.code, 'recovery_review_required');
  assert.equal(error.status, 409);
  assert.equal(error.message, 'Review this backup first.');
  assert.doesNotMatch(JSON.stringify(error), /private/);
  assert.equal(apiResponseError({ status: 503 }, { code: '/private/raw-error' }).code, undefined);
});

test('response parsing distinguishes malformed content, interrupted bodies and deliberate cancellation', async () => {
  for (const method of ['GET', 'POST']) {
    const read = error => fetchJsonResponse('/fixture', { method }, { fetchImpl: async () => ({ ok: true,
      json: async () => { throw error; } }) });
    await assert.rejects(read(new TypeError('private synthetic body failure')), error => {
      assert.match(error.message, /response ended.*check the current result/);
      assert.doesNotMatch(error.message, /private|unreadable|JSON/);
      return true;
    });
    const cancellation = new DOMException('Read cancelled', 'AbortError');
    await assert.rejects(read(cancellation), error => error === cancellation);
  }
});

test('ordinary and chart reads explain malformed and interrupted responses consistently without echoing content', async () => {
  for (const type of ['application/json', 'application/x-ndjson']) {
    for (const cause of [null, new TypeError('private synthetic body failure'), new DOMException('Read cancelled', 'AbortError')]) {
      const response = () => new Response(cause ? new ReadableStream({ pull() { throw cause; } })
        : 'private synthetic malformed content', { headers: { 'content-type': type } });
      let ordinary;
      await assert.rejects(fetchJsonResponse('/fixture', {}, { fetchImpl: async () => response() }), error => {
        ordinary = error; return true;
      });
      await assert.rejects(readChartResponse(response()), error => {
        assert.equal(error.name, ordinary.name);
        assert.equal(error.message, ordinary.message);
        assert.doesNotMatch(error.message, /private synthetic/);
        if (cause?.name === 'AbortError') assert(error === cause, 'Cancellation keeps its original identity');
        return true;
      });
    }
  }
});

test('slow status reads survive repeated timer polls without accumulating requests', async () => {
  const requests = [];
  const poll = createPollingRequest(() => new Promise(resolve => requests.push(resolve)));
  const first = poll();
  await Promise.resolve();
  for (let interval = 0; interval < 10; interval++) assert.equal(poll({ background: true }), null);
  assert.equal(requests.length, 1);
  requests[0]({ ready: true });
  assert.deepEqual(await first, { ready: true });
  const next = poll({ background: true });
  await Promise.resolve();
  assert.equal(requests.length, 2, 'Polling resumes as soon as the status fetch settles');
  requests[1]({ ready: true });
  await next;
});

test('explicit login refresh can supersede a pending status read and failures release polling', async () => {
  const requests = [];
  const poll = createPollingRequest(() => new Promise((resolve, reject) => requests.push({ resolve, reject })));
  const beforeLogin = poll({ background: true });
  const afterLogin = poll();
  await Promise.resolve();
  assert.equal(requests.length, 2);
  requests[0].resolve({ authenticated: false });
  await beforeLogin;
  assert.equal(poll({ background: true }), null, 'An obsolete response cannot release a newer pending read');
  const failed = assert.rejects(afterLogin, /temporarily unavailable/);
  requests[1].reject(new Error('temporarily unavailable'));
  await failed;
  const retried = poll({ background: true });
  await Promise.resolve();
  assert.equal(requests.length, 3);
  requests[2].resolve({ authenticated: true });
  assert.deepEqual(await retried, { authenticated: true });
});

test('GET deadlines cover an unsettled fetch or body and release polling for recovery', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  for (const body of [false,true]) {
    let calls=0, blocked=true, requestSignal;
    const fetchImpl=async (_url,{signal}) => {
      calls++;requestSignal=signal;
      if(blocked&&!body)return new Promise(()=>{});
      return {json:()=>blocked?new Promise(()=>{}):Promise.resolve({ok:true})};
    };
    const poll=createPollingRequest(({signal})=>fetchJsonResponse('/fixture',{signal},{fetchImpl,timeoutMs:20}),{timeoutMs:30});
    const first=poll(), rejected=assert.rejects(first, error => {
      assert.equal(error.name, 'TimeoutError');
      assert.match(error.message, /complete response/);
      assert.doesNotMatch(error.message, /will retry/);
      return true;
    });
    await Promise.resolve();await Promise.resolve();
    assert.equal(poll({background:true}),null);
    t.mock.timers.tick(20);await rejected;
    assert.equal(requestSignal.aborted,true);blocked=false;
    assert.deepEqual((await poll({background:true})).result,{ok:true});assert.equal(calls,2);
  }
});

test('caller cancellation composes with deadlines and removes abort listeners on every settlement', async () => {
  const caller=new AbortController();let underlying;
  const pending=withReadDeadline(signal=>{underlying=signal;return new Promise(()=>{});},{signal:caller.signal});
  await Promise.resolve();const rejected=assert.rejects(pending,{name:'AbortError'});caller.abort();await rejected;
  assert.equal(underlying.aborted,true);assert.equal(getEventListeners(caller.signal,'abort').length,0);
  const success=new AbortController();assert.equal(await withReadDeadline(()=>12,{signal:success.signal}),12);
  assert.equal(getEventListeners(success.signal,'abort').length,0);
  const failure=new AbortController();await assert.rejects(withReadDeadline(()=>{throw Error('fixture');},{signal:failure.signal}),/fixture/);
  assert.equal(getEventListeners(failure.signal,'abort').length,0);
});

test('the shared GET deadline neither retries nor declares a pending mutation failed', async t => {
  t.mock.timers.enable({apis:['setTimeout']});let finish,calls=0,settled=false;
  const pending=fetchJsonResponse('/fixture',{method:'POST',body:'{}'},{timeoutMs:10,fetchImpl:()=>{calls++;return new Promise(resolve=>{finish=resolve;});}});
  pending.then(()=>{settled=true;});t.mock.timers.tick(100000);await Promise.resolve();
  assert.equal(calls,1);assert.equal(settled,false);finish({json:async()=>({accepted:true})});
  assert.equal((await pending).result.accepted,true);
});

test('communication freshness uses local monotonic receipt time, independent of source dates', () => {
  let now=0;const watch=createCommunicationWatch({clock:()=>now,staleAfterMs:45});
  assert.equal(watch.status().available,false);now=10;watch.received();now=54;assert.equal(watch.status().stale,false);
  now=55;assert.equal(watch.status().stale,true);watch.received();assert.deepEqual(watch.status(),{available:true,ageMs:0,stale:false});
});

test('a brief lost connection stays quiet and a lasting one does not blame the master', () => {
  for (const error of [new TypeError('Failed to fetch'), new DOMException('late', 'TimeoutError'), responseReadError(new Error('socket'))])
    assert.equal(connectionFailure(error), true);
  // A replying server, a cancelled read and an unreadable reply keep their own explanations.
  for (const error of [apiResponseError({ status: 503 }), new DOMException('replaced', 'AbortError'), responseReadError(new SyntaxError('html')), undefined])
    assert.equal(connectionFailure(error), false);
  assert.equal(connectionLossMessage({ available: true, stale: false }, { paired: true }), null);
  const paired = connectionLossMessage({ available: true, stale: true }, { paired: true });
  assert.match(paired, /last received.*Reconnecting continues automatically.*does not mean that the master has stopped/);
  assert.doesNotMatch(connectionLossMessage({ available: true, stale: true }), /master|Tailscale/);
  assert.match(connectionLossMessage({ available: false, stale: false }), /^This page could not reach/);
});

test('a lost connection is explained instead of showing the browser’s own wording', async () => {
  for (const native of ['Failed to fetch', 'NetworkError when attempting to fetch resource.', 'Load failed']) {
    const send = method => fetchJsonResponse('/fixture', { method }, { fetchImpl: async () => { throw new TypeError(native); } });
    await assert.rejects(send('POST'), error => {
      assert.equal(error.message, 'The connection was lost before a reply arrived. Check the current state before trying again.');
      assert.equal(connectionFailure(error), true);
      return true;
    });
    const read = error => {
      assert.equal(error.message, 'The computer could not be reached.');
      assert.equal(connectionFailure(error), true);
      return true;
    };
    await assert.rejects(send('GET'), read);
    await assert.rejects(fetchChartResponse('/fixture', {}, { workerFactory: null, fetchImpl: async () => { throw new TypeError(native); } }), read);
  }
});
