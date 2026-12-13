import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/storage/store.js';
import { energyIntervalBound } from '../src/storage/energy-interval-bound.js';
import { recordedEnergyGroups } from '../src/storage/energy-history.js';

const BASE = Date.UTC(2031, 2, 1), MINUTE = 60_000, DAY = 86_400_000;
function memory(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  return store;
}
// Invented meter intervals; every phase shares one cohort.
function energy(store, start, end, { device = 'invented-meter', source = 'invented-provider', phases = [1, 2, 3], prefix = 'property' } = {}) {
  return phases.map(phase => store.observation({ source, device, signal: prefix === 'caravan' ? 'caravan_energy' : `${prefix}_energy_l${phase}`,
    value: 0.01 * phase, unit: 'kWh', sourceTime: end, receivedAt: end, quality: [],
    raw: { intervalStart: start, intervalEnd: end, basis: 'integrated-power-phase-allocation' } }));
}

test('the energy interval bound extends by appended rows and rebuilds after any other history change', t => {
  const store = memory(t), longest = bound => bound.duration;
  for (let i = 0; i < 20; i++) energy(store, BASE + i * MINUTE, BASE + (i + 1) * MINUTE);
  // A non-numeric start cannot satisfy any energy reader and is not counted.
  store.observation({ source: 'invented-provider', device: 'invented-meter', signal: 'property_energy_l2', value: 1, unit: 'kWh',
    sourceTime: BASE + DAY, receivedAt: BASE + DAY, quality: [], raw: { intervalStart: 'open', intervalEnd: BASE + DAY } });
  const first = energyIntervalBound(store.db);
  assert.equal(longest(first), MINUTE);
  assert.equal(energyIntervalBound(store.db, first), first, 'unchanged history reuses the value');

  energy(store, BASE + 30 * MINUTE, BASE + 40 * MINUTE);
  const appended = energyIntervalBound(store.db, first);
  assert.equal(longest(appended), 10 * MINUTE);
  assert.ok(appended.after > first.after);
  assert.equal(appended.duration, energyIntervalBound(store.db).duration, 'an extension equals a rebuild');
  energy(store, BASE, BASE + 3 * DAY, { prefix: 'ev1' });
  assert.equal(longest(energyIntervalBound(store.db, appended)), 3 * DAY, 'every energy group bounds the same reads');

  // A value read inside a rolled-back write may count IDs that later rows
  // reuse. The journal no longer matches it, so a longer reused row counts.
  let inside;
  assert.throws(() => store.transaction(() => {
    energy(store, BASE + 50 * MINUTE, BASE + 51 * MINUTE);
    inside = energyIntervalBound(store.db, appended);
    throw new Error('invented rollback');
  }), /invented rollback/);
  energy(store, BASE - 5 * DAY, BASE + 60 * MINUTE);
  assert.equal(longest(energyIntervalBound(store.db, inside)), 5 * DAY + 60 * MINUTE);

  // A changed earlier row is not an append, even when it lengthens an interval.
  const settled = energyIntervalBound(store.db);
  const [earliest] = store.db.prepare("SELECT id FROM observations WHERE signal='property_energy_l1' ORDER BY id LIMIT 1").all();
  store.transaction(() => store.db.prepare('UPDATE observations SET raw=? WHERE id=?')
    .run(JSON.stringify({ intervalStart: BASE - 9 * DAY, intervalEnd: BASE + MINUTE, basis: 'integrated-power-phase-allocation' }), earliest.id));
  assert.equal(longest(energyIntervalBound(store.db, settled)), 9 * DAY + MINUTE);
  assert.equal(energyIntervalBound({ prepare: store.db.prepare.bind(store.db) }), null,
    'a source without a journal is read unbounded');
});

test('older energy reads bounded by the recorded interval keep every crossing interval', t => {
  const store = memory(t);
  // Short intervals across sixty days, a long interval that starts far before
  // the selection and crosses it, and other groups and devices.
  for (let i = 0; i < 60 * 24; i++) {
    const start = BASE + i * 60 * MINUTE;
    energy(store, start, start + 50 * MINUTE, { device: i % 7 ? 'invented-meter' : 'other-meter' });
    if (i % 24 === 0) energy(store, start, start + 20 * MINUTE, { prefix: 'caravan', phases: [1] });
  }
  energy(store, BASE + 10 * DAY, BASE + 45 * DAY + 30 * MINUTE);
  const unbounded = new Proxy(store, { get: (target, key) => key === 'journalSource' ? true : Reflect.get(target, key) });
  const now = BASE + 90 * DAY;
  for (const [from, to] of [[BASE + 40 * DAY, BASE + 41 * DAY], [BASE + 45 * DAY, BASE + 46 * DAY], [BASE + 5 * DAY, BASE + 50 * DAY]])
    for (const prefix of ['property', 'caravan', undefined]) {
      const options = { from, to, now, input: 'providers', prefix };
      const bounded = [...recordedEnergyGroups(store, options)];
      assert.deepEqual(bounded, [...recordedEnergyGroups(unbounded, options)], `${prefix} ${from}-${to}`);
      if (prefix === 'property' && from === BASE + 40 * DAY) assert.ok(bounded.length > 0);
    }
});
