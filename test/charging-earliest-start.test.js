import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/storage/store.js';
import { earliestSavedStart } from '../src/charging/history.js';

const BASE = Date.UTC(2031, 4, 1), MINUTE = 60_000, DAY = 86_400_000;
const NATIVE = input => `${input === 'simulated' ? "source='simulation'" : "source<>'simulation' AND NOT(source='controller-estimate' AND device='simulated')"}
  AND COALESCE(json_extract(CASE WHEN json_valid(raw) THEN raw ELSE '{}' END,'$.timeBasis'),'')<>'completed-hour'`;
// The original unordered aggregate is the oracle for the ordered index read.
const reference = (store, input, signals, conditions, args = []) => store.db.prepare(`SELECT min(json_extract(raw,'$.intervalStart')) AS at
  FROM active_observations AS observations WHERE signal IN (${signals.map(() => '?').join(',')}) AND import_id IS NULL
  AND json_valid(raw) AND ${conditions} AND ${NATIVE(input)}`).get(...signals, ...args).at;

test('the earliest saved charging interval start reads the geometry index in order with the aggregate result', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const add = (signal, start, end, { source = 'invented-provider', device = 'invented-meter', raw = {}, sourceTime = end } = {}) =>
    store.observation({ source, device, signal, value: 0.1, unit: 'kWh', sourceTime, receivedAt: Math.max(end, sourceTime), quality: [],
      raw: { intervalStart: start, intervalEnd: end, ...raw } });
  const signals = ['property_energy_l1', 'property_energy_l2', 'property_energy_l3', 'ev1_energy_l1', 'ev1_energy_l2', 'ev1_energy_l3',
    'ev2_energy_l1', 'ev2_energy_l2', 'ev2_energy_l3'];
  const peer = `json_type(raw,'$.intervalStart')='integer' AND json_extract(raw,'$.intervalStart')>=-9007199254740991
    AND json_extract(raw,'$.intervalStart')<source_time AND json_extract(raw,'$.intervalEnd')=source_time
    AND source_time<=? AND received_at<=?`;
  const check = label => {
    for (const input of ['providers', 'simulated']) {
      assert.equal(earliestSavedStart(store, input, signals, '1'), reference(store, input, signals, '1'), `${label} ${input} saved`);
      for (const now of [BASE + DAY, BASE + 40 * DAY]) assert.equal(
        earliestSavedStart(store, input, signals.slice(6), peer, [now, now]), reference(store, input, signals.slice(6), peer, [now, now]),
        `${label} ${input} peer ${now}`);
    }
  };
  check('empty');
  // Earliest starts that the ordered read must skip: another group, a
  // simulation source, hourly rows, a later source clock, non-numeric starts
  // and an excluded recovery row; then a phase 2 row earlier than phase 1.
  add('caravan_energy', BASE - 30 * DAY, BASE - 29 * DAY);
  add('property_energy_l1', BASE - 20 * DAY, BASE - 19 * DAY, { source: 'simulation' });
  add('property_energy_l1', BASE - 18 * DAY, BASE - 17 * DAY, { raw: { timeBasis: 'completed-hour' } });
  add('ev2_energy_l1', BASE - 16 * DAY, BASE + 30 * DAY);
  add('ev2_energy_l2', BASE - 15 * DAY, BASE - 14 * DAY, { sourceTime: BASE - 13 * DAY });
  store.observation({ source: 'invented-provider', device: 'invented-meter', signal: 'property_energy_l3', value: 0.1, unit: 'kWh',
    sourceTime: BASE, receivedAt: BASE, quality: [], raw: { intervalStart: 'open', intervalEnd: BASE } });
  for (let i = 0; i < 50; i++) for (const phase of [1, 2, 3]) {
    add(`property_energy_l${phase}`, BASE + i * MINUTE, BASE + (i + 1) * MINUTE);
    add(`ev2_energy_l${phase}`, BASE + i * 10 * MINUTE, BASE + (i + 1) * 10 * MINUTE);
  }
  check('mixed');
  add('property_energy_l2', BASE - 10 * DAY, BASE - 9 * DAY);
  add('ev2_energy_l3', BASE - 12 * DAY, BASE - 11 * DAY);
  const excluded = add('property_energy_l1', BASE - 11 * DAY, BASE - 10 * DAY);
  store.transaction(() => store.db.prepare(`INSERT INTO recovery_exclusions(generation,table_name,record_key)
    SELECT generation,'observations',? FROM history_selection WHERE id=1`).run(String(excluded)));
  check('earlier phase');
  assert.equal(earliestSavedStart(store, 'providers', signals.slice(0, 3), '1'), BASE - 10 * DAY, 'excluded, simulated and hourly rows do not count');
});
