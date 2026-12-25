import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/storage/store.js';
import { equipmentConfiguration } from '../src/acquisition/equipment-config.js';
import { createEquipmentCapture } from '../src/acquisition/equipment.js';
import { createCaravanEnergy } from '../src/acquisition/shelly-energy.js';

test('generic caravan energy cannot resume through late counter reports while explicitly offline', t => {
  const store = new Store(':memory:');
  let now = Date.parse('2026-09-21T10:00:00Z');
  const settings = equipmentConfiguration({ devices: [{ id: 'caravan', kind: 'metered_switch', area: 'garage',
    connection: 'mqtt:invented/caravan/state', mqtt: { timestamp_path: 'timestamp', availability_topic: 'invented/caravan/online' } }] });
  const capture = createEquipmentCapture({ settings, store, engine: { clock: () => now, ingest: () => {} }, publish: async () => {} });
  t.after(() => { capture.close(); store.close(); });
  capture.setConnected(true); capture.confirmSubscriptions(capture.topics);
  const report = (elapsed, energy) => {
    now += elapsed;
    capture.receive('invented/caravan/state', JSON.stringify({ value: 'on', power: 1, current: 4, energy, timestamp: now }));
  };
  capture.receive('invented/caravan/online', 'online');
  report(0, 1); report(30_000, 1.01);
  const known = capture.status().devices[0].energy.dailyKwh;
  assert(Math.abs(known - 0.01) < 1e-9);
  now += 1000; capture.receive('invented/caravan/online', 'offline');
  report(1000, 1.02); report(1000, 1.03);
  assert.equal(capture.status().devices[0].energy.dailyKwh, known);
  capture.receive('invented/caravan/online', 'online');
  report(1000, 1.04);
  assert.equal(capture.status().devices[0].energy.dailyKwh, known, 'First recovered counter only establishes a fresh baseline');
  report(30_000, 1.05);
  assert(Math.abs(capture.status().devices[0].energy.dailyKwh - 0.02) < 1e-9);
  const saved = store.db.prepare("SELECT SUM(value) AS total FROM observations WHERE signal='caravan_energy'").get();
  assert(Math.abs(saved.total - 0.02) < 1e-9);
});

test('caravan totals arriving almost together do not become a false zero or a power spike', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  const start = Date.parse('2026-09-21T10:00:00Z'), recorded = [];
  const meter = createCaravanEnergy({ store, device: 'invented-meter', maxGapMs: 120_000,
    recorder: { recordEnergy: row => recorded.push(row), energyGap: row => recorded.push(row) } });
  // The total rises by 0.1 Wh at a time. A poll reply and a push can be 0.2 s apart.
  for (const [seconds, wh] of [[0, 1000], [30, 1000.5], [30.2, 1000.5], [60, 1001], [60.2, 1001.1], [90, 1001.5]])
    meter.receive(wh / 1000, start + seconds * 1000);
  assert.deepEqual(recorded.map(row => row.end - row.start), [30_000, 30_000, 30_000]);
  for (const row of recorded) assert.ok(Math.abs(row.powers[0] - 0.06) < 1e-6, `${row.powers[0]} kW`);
  assert.ok(Math.abs(meter.status(start + 90_000).dailyKwh - 0.0015) < 1e-9, 'Every increment still counts');
  meter.receive(0, start + 91_000);
  assert.equal(meter.status(start + 91_000).counterReset, true, 'A meter reset is noticed at once');
});
