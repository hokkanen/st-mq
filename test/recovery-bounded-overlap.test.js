import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/storage/store.js';
import { HistoryMerge } from '../src/recovery/merge.js';

const BASE = Date.UTC(2031, 0, 5), MINUTE = 60_000, HOUR = 60 * MINUTE;
const usable = row => Number.isFinite(row.value) && !JSON.parse(row.quality).some(flag => /missing|invalid|stale|unavailable|failed/.test(flag));
// Deterministic invented geometry; no household evidence.
function random(seed) {
  return () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
}
function setup(t) {
  const target = new Store(':memory:'), donor = new Store(':memory:');
  t.after(() => { target.close(); donor.close(); });
  return { target, merge: new HistoryMerge({ target, donor, donorDigest: 'a'.repeat(64), input: 'providers', now: BASE + 30 * 24 * HOUR }) };
}
// The unbounded predicates used before the geometry bound, as the oracle.
function referenceInterval(db, row, raw) {
  const hourly = raw.timeBasis === 'completed-hour', physical = !hourly && /^(property|ev1|ev2)_energy_l[123]$|^caravan_energy$/.test(row.signal);
  const namespace = physical ? `source${row.source === 'simulation' ? '=' : '<>'}'simulation'` : 'device=?';
  for (const candidate of db.prepare(`SELECT * FROM active_observations AS observations WHERE ${namespace} AND signal=? AND value IS NOT NULL
    AND json_valid(raw) AND json_extract(raw,'$.intervalStart')<?
    AND (CASE WHEN json_valid(raw) THEN json_extract(raw,'$.intervalEnd') END)>?
    AND COALESCE(json_extract(raw,'$.timeBasis')='completed-hour',0)=? ORDER BY id DESC`)
    .iterate(...(physical ? [] : [row.device]), row.signal, raw.intervalEnd, raw.intervalStart, Number(hourly)))
    if (usable(candidate)) return candidate.id;
  return null;
}
function referencePoint(db, row) {
  for (const candidate of db.prepare(`SELECT o.* FROM active_recorder_coverage c JOIN active_observations o ON o.id=c.observation_id
    WHERE c.source=? AND c.device=? AND c.signal=? AND c.start_at<=? AND c.end_at>? AND c.status='fresh'
    AND o.value IS NOT NULL ORDER BY c.id DESC`).iterate(row.source, row.device, row.signal, row.source_time, row.source_time))
    if (usable(candidate)) return candidate.id;
  return null;
}
const donorInterval = (signal, start, end, extra = {}) => {
  const raw = { intervalStart: start, intervalEnd: end, ...extra };
  return { row: { id: 9_000_000, source: 'invented-meter', device: 'meter-a', signal, value: 1, unit: 'kWh', source_time: end,
    received_at: end, quality: '[]', raw: JSON.stringify(raw), import_id: null, row_number: null }, raw };
};

test('recovery interval overlap reads a bounded window yet finds long, irregular and later intervals', async t => {
  const { target, merge } = setup(t), next = random(7);
  const add = (signal, start, end, { sourceTime = end, device = 'meter-a', source = 'invented-meter', quality = [], value = 1, raw = {} } = {}) =>
    target.observation({ source, device, signal, value, unit: 'kWh', sourceTime, receivedAt: Math.max(end, sourceTime ?? end), quality,
      raw: { intervalStart: start, intervalEnd: end, ...raw } });
  // Regular short intervals for two signals, other devices and simulation.
  for (let i = 0; i < 400; i++) {
    const start = BASE + i * 10 * MINUTE, end = start + (1 + Math.floor(next() * 9)) * MINUTE;
    add('property_energy_l1', start, end, { quality: next() < 0.1 ? ['stale'] : [] });
    add('invented_counter', start, end, { device: next() < 0.5 ? 'meter-a' : 'meter-b' });
    if (next() < 0.2) add('property_energy_l1', start, end, { source: 'simulation' });
    if (next() < 0.1) add('invented_counter', start, start + HOUR, { raw: { timeBasis: 'completed-hour' } });
  }
  // One very long early interval and irregular shapes the source-time window cannot see.
  add('property_energy_l1', BASE - 3 * 24 * HOUR, BASE + 20 * HOUR);
  add('invented_counter', BASE + HOUR, BASE + 50 * HOUR, { sourceTime: BASE + HOUR });
  add('invented_counter', BASE + 2 * HOUR, BASE + 3 * HOUR, { sourceTime: null });
  target.observation({ source: 'invented-meter', device: 'meter-a', signal: 'invented_counter', value: 1, unit: 'kWh',
    sourceTime: BASE + 4 * HOUR, receivedAt: BASE + 4 * HOUR, quality: [], raw: { intervalStart: BASE + 3 * HOUR, intervalEnd: 'open' } });
  const compare = label => {
    for (let i = 0; i < 300; i++) {
      const signal = next() < 0.5 ? 'property_energy_l1' : 'invented_counter';
      const start = BASE - 4 * 24 * HOUR + Math.floor(next() * 6 * 24 * 60) * MINUTE;
      const end = start + (1 + Math.floor(next() * 600)) * MINUTE;
      const { row, raw } = donorInterval(signal, start, end, next() < 0.1 ? { timeBasis: 'completed-hour' } : {});
      if (next() < 0.2) row.source = 'simulation';
      if (next() < 0.3) row.device = 'meter-b';
      assert.equal(merge.observationOverlap(row, raw, { pendingAt: BASE })?.id ?? null,
        referenceInterval(target.db, row, raw), `${label} ${signal} ${start}-${end}`);
    }
  };
  compare('initial');
  assert.equal(merge.intervalBound('invented_counter').irregular.length, 3);
  // Rows saved after the summary are included without a rebuild, including a
  // regular interval longer than any seen before.
  add('property_energy_l1', BASE - 9 * 24 * HOUR, BASE + 25 * HOUR);
  add('invented_counter', BASE + 5 * HOUR, BASE + 70 * HOUR, { sourceTime: BASE + 6 * HOUR });
  compare('extended');
  assert.equal(merge.intervalBound('property_energy_l1').duration, (9 * 24 + 25) * HOUR);
});

test('a failed recovery transaction discards interval geometry read inside it', async t => {
  const { target, merge } = setup(t);
  assert.throws(() => merge.transact(() => {
    target.observation({ source: 'invented-meter', device: 'meter-a', signal: 'invented_counter', value: 1, unit: 'kWh',
      sourceTime: BASE, receivedAt: BASE, quality: [], raw: { intervalStart: BASE - 40 * 24 * HOUR, intervalEnd: BASE } });
    assert.equal(merge.intervalBound('invented_counter').duration, 40 * 24 * HOUR);
    throw new Error('invented rollback');
  }), /invented rollback/);
  assert.equal(merge.intervalBounds.size, 0);
  assert.equal(merge.intervalBound('invented_counter').duration, 0);
});

test('recovery point coverage reads later spans through their end clock and keeps the stream query for many', async t => {
  const { target, merge } = setup(t), next = random(11);
  const insert = target.db.prepare(`INSERT INTO recorder_coverage(source,device,signal,status,start_at,end_at,source_time,observation_id,samples,evidence)
    VALUES('invented-sensor','sensor-a','invented_temperature',?,?,?,?,?,1,NULL)`);
  const observation = at => target.observation({ source: 'invented-sensor', device: 'sensor-a', signal: 'invented_temperature',
    value: 20, unit: 'C', sourceTime: at, receivedAt: at, quality: next() < 0.1 ? ['stale'] : [] });
  target.transaction(() => {
    // Spans of varying length, including long spans that started early.
    for (let i = 0; i < 1500; i++) {
      const start = BASE + i * 5 * MINUTE, end = start + (next() < 0.02 ? 30 * 24 * HOUR : Math.floor(next() * 20) * MINUTE);
      insert.run(next() < 0.1 ? 'stale' : 'fresh', start, end, start, observation(start));
    }
  });
  let suffix = 0, stream = 0;
  for (let i = 0; i < 400; i++) {
    const at = BASE - HOUR + Math.floor(next() * 40 * 24 * 12) * 5 * MINUTE + 1 + Math.floor(next() * 4) * MINUTE;
    const row = { source: 'invented-sensor', device: 'sensor-a', signal: 'invented_temperature', value: 21, unit: 'C',
      source_time: at, received_at: at, quality: '[]', raw: null };
    if (merge.coverageSource('c', row.signal, at).where) suffix++; else stream++;
    assert.equal(merge.observationOverlap(row, null)?.id ?? null, referencePoint(target.db, row), `point ${at}`);
  }
  assert.ok(suffix > 0 && stream > 0, `both coverage sources exercised: ${suffix}/${stream}`);
});
