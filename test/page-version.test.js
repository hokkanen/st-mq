import test from 'node:test';
import assert from 'node:assert/strict';
import { createPageVersionWatch } from '../chart/page-version.js';

function fixture(reply) {
  let now = 0, reloads = 0;
  const notice = { hidden: true }, requests = [];
  const button = { addEventListener: (_type, listener) => { button.click = listener; } };
  const document = { hidden: false, defaultView: { location: { reload: () => { reloads++; } } },
    getElementById: id => ({ 'page-version-notice': notice, 'page-version-reload': button })[id],
    querySelector: () => ({ src: 'http://fixture.invalid/index-synthetic.js' }) };
  const watch = createPageVersionWatch({ document, clock: () => now, intervalMs: 1000,
    fetchImpl: async (url, options) => { requests.push([url, options]); return reply(); } });
  return { watch, document, notice, button, requests, advance: ms => { now += ms; }, reloads: () => reloads };
}

test('an open page asks for a reload once its own build has been replaced', async () => {
  let status = 200;
  const f = fixture(() => ({ status }));
  await f.watch.check();
  assert.equal(f.requests.length, 0, 'A page just opened does not check itself');
  f.advance(1000); await f.watch.check(); await f.watch.check();
  assert.deepEqual(f.requests, [['http://fixture.invalid/index-synthetic.js', { method: 'HEAD', cache: 'no-store' }]]);
  assert.equal(f.notice.hidden, true);
  status = 404;
  f.document.hidden = true; await f.watch.check({ force: true });
  assert.equal(f.requests.length, 1, 'A hidden page waits');
  f.document.hidden = false; await f.watch.check({ force: true });
  assert.equal(f.notice.hidden, false);
  assert.equal(f.reloads(), 0, 'Unsaved choices are never discarded without a request');
  f.button.click(); assert.equal(f.reloads(), 1);
  status = 200; await f.watch.check({ force: true });
  assert.equal(f.requests.length, 2, 'The notice stays until the page is reloaded');
});

test('an unavailable server or proxy does not claim that the page is outdated', async () => {
  for (const reply of [() => { throw new TypeError('offline'); }, () => ({ status: 401 }), () => ({ status: 502 }), () => ({ status: 503 })]) {
    const f = fixture(reply);
    await f.watch.check({ force: true });
    assert.equal(f.requests.length, 1); assert.equal(f.notice.hidden, true);
  }
});
