import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/storage/store.js';
import { Engine } from '../src/app/engine.js';
import { validateSettings } from '../src/app/config.js';

async function decide(t, { control = {}, automation = true, pause = false, start = '2026-09-07T12:00Z' } = {}) {
  const store = new Store(':memory:'); t.after(() => store.close());
  let now = Date.parse(start);
  const engine = new Engine({ store, config: { input: 'simulated', settings: validateSettings(), control }, clock: () => now });
  t.after(() => { clearTimeout(engine.executor.timer); engine.executor.closed = true; });
  engine.automation.set('home', automation);
  if (pause) engine.setTemporary({ pauseUntilLocal: '2026-09-08T12:00' });
  for (let i = 0; i < 3; i++) { await engine.tick(); now += 900_000; }
  return engine.status().decision;
}

test('automatic Normal requests the price-timed DHW hold from published prices', async t => {
  const decision = await decide(t);
  assert.equal(decision.phase, 'normal');
  assert.equal(decision.dhwPriceHold.active, true);
  assert.equal(decision.dhwPriceHold.reason, 'cheaper-period-ahead');
  assert.ok(decision.dhwPriceHold.spreadCents >= 3);
});

test('Pause, disabled automatic control and the disabled setting keep native DHW service', async t => {
  for (const options of [{ pause: true }, { automation: false }, { control: { dhwPriceHold: false } }]) {
    const decision = await decide(t, options);
    assert.deepEqual(decision.dhwPriceHold, { active: false, reason: 'not-applicable' }, JSON.stringify(options));
  }
});

test('the reduced settings apply at night whatever the prices, and only under automatic control', async t => {
  const night = '2026-09-07T20:00Z';
  assert.deepEqual((await decide(t, { start: night })).dhwPriceHold, { active: true, reason: 'outside-service-hours' });
  assert.equal((await decide(t, { start: night, automation: false })).dhwPriceHold.active, false);
});
