import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/storage/store.js';
import { Engine } from '../src/app/engine.js';
import { createChartService } from '../src/app/chart-service.js';
import { chartRange, getChartData } from '../src/app/chart-data.js';
import { Recorder } from '../src/storage/recorder.js';
import { historicalHeatPumpIntervals, recordHeatPumpConfiguration, recordHeatPumpPowerCorrection,
  auxiliaryPowerCorrection, powerCorrections, validPowerCorrection } from '../src/app/chart-heat-pump.js';
import { presentGeneral } from '../src/app/event-log-presentation.js';

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const day = chartRange({ startDate: '2026-01-15', now: Date.parse('2026-01-16T12:00:00Z') });
const start = day.from;
const config = { heatPumpCompressorKw: 3, circulationKw: 0.08, auxRatedKw: 9 };
const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-9, message ?? `${actual} != ${expected}`);
const observation = (signal, value, at) => ({ source: 'husdata-h66', device: 'invented-gateway', signal, value,
  unit: signal === 'compressor_active' ? 'state' : '%', sourceTime: at, receivedAt: at,
  quality: [], raw: { verified: true, usableForControl: true } });
const record = (store, at, duty, output) => {
  for (const [signal, value] of [['compressor_active', duty], ['auxiliary_output', output]]) store.observation(observation(signal, value, at));
};
// Recorded estimates carry only their basis, as before stage fields were retained.
const estimate = (store, at, value, basis = 'nominal-three-stage') => store.observation({ source: 'controller-estimate', device: 'mqtt',
  signal: 'auxiliary_power', value, unit: 'kW', sourceTime: at, receivedAt: at, quality: ['estimated'],
  raw: { basis, verified: true, usableForControl: true } });
const valueAt = (series, time) => series.filter(point => point.x <= time).at(-1)?.y;
const intervals = (store, now) => [...historicalHeatPumpIntervals({ store: { db: store.db }, range: day, now, input: 'mqtt' })];
const at = (rows, time) => rows.find(row => row.start <= time && row.end > time);
const faulty = { auxStageKw: [3, 3, 6], reason: 'Second AUX element was missing one phase' };

test('a dated AUX stage correction reinterprets only its interval, and a later correction supersedes it', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  recordHeatPumpConfiguration(store, 'mqtt', config, start);
  for (let minute = 0; minute < 6; minute++) record(store, start + minute * MINUTE, 1, 66);
  recordHeatPumpPowerCorrection(store, 'mqtt', { ...faulty, from: start + MINUTE, to: start + 4 * MINUTE }, start + 5 * MINUTE);
  const repaired = recordHeatPumpPowerCorrection(store, 'mqtt', { auxStageKw: null, reason: 'Element reconnected',
    from: start + 3 * MINUTE, to: start + 5 * MINUTE }, start + 5 * MINUTE);
  const rows = intervals(store, start + 6 * MINUTE);
  near(at(rows, start).kw, 9.08, 'before the correction the recorded nominal stage applies');
  near(at(rows, start + MINUTE).kw, 6.08, 'the faulty stage 2 drew one 3 kW element');
  near(at(rows, start + 2 * MINUTE + 59_000).kw, 6.08);
  near(at(rows, start + 3 * MINUTE).kw, 9.08, 'the newer nominal correction supersedes the overlap');
  assert.equal(at(rows, start + 3 * MINUTE).correctionId, repaired.id);
  assert.equal(at(rows, start + MINUTE).quality, 'corrected-nominal-power-estimate');
  assert.equal(at(rows, start).quality, 'nominal-power-estimate');
  assert.equal(Object.hasOwn(at(rows, start), 'correctionId'), false);
  near(at(rows, start + 5 * MINUTE).kw, 9.08, 'after the correction the recorded assumption applies again');
  assert.equal(store.db.prepare("SELECT count(*) n FROM events WHERE type='heat-pump-power-config'").get().n, 1,
    'recorded assumptions are unchanged');
});

test('corrected AUX power is rebuilt from H66 output readings, including stage changes without a new estimate', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  recordHeatPumpConfiguration(store, 'mqtt', config, start);
  // Continuous H66 output reports; estimates are recorded only when their kW changes.
  const outputs = [[0, 34], [5, 66], [10, 100], [15, 66], [22, 34], [25, 66], [30, 0], [35, 66]];
  for (let minute = 0; minute < 40; minute++) record(store, start + minute * MINUTE, 0, outputs.filter(([from]) => from <= minute).at(-1)[1]);
  // Faulty heater recorded with nominal thirds: 3, 6, 9 and 6 kW.
  for (const [minute, kw] of [[0, 3], [5, 6], [10, 9], [15, 6]]) estimate(store, start + minute * MINUTE, kw);
  // A temporary measured table then made stage 2 equal to stage 1. The change-only
  // estimate stayed 3 kW, so the 25-minute stage 2 has no estimate row.
  recordHeatPumpConfiguration(store, 'mqtt', { ...config, auxStageKw: [3, 3, 6] }, start + 20 * MINUTE);
  for (const [minute, kw] of [[20, 6], [22, 3], [30, 0], [35, 3]]) estimate(store, start + minute * MINUTE, kw, 'configured-stage-power');
  recordHeatPumpPowerCorrection(store, 'mqtt', { ...faulty, from: start, to: start + 20 * MINUTE }, start + HOUR);
  recordHeatPumpPowerCorrection(store, 'mqtt', { auxStageKw: null, reason: 'Element reconnected; nominal stages measured',
    from: start + 20 * MINUTE, to: start + 40 * MINUTE }, start + HOUR);
  const chart = getChartData({ store, input: 'mqtt', now: start + HOUR, startDate: day.startDate, endDate: day.endDate,
    view: 'power', points: 2000 });
  const aux = chart.series.auxiliary_power, pump = chart.series.heat_pump_power;
  const expected = [[1, 3], [6, 3], [11, 6], [16, 3], [21, 6], [23, 3], [26, 6], [31, 0], [36, 6], [41, 3]];
  assert.deepEqual(expected.map(([minute]) => valueAt(aux, start + minute * MINUTE)), expected.map(([, kw]) => kw),
    'stage 3 reads 6 kW while faulty; repaired stage 2 reads 6 kW; boundaries re-read the stage in force');
  assert.deepEqual(expected.map(([minute]) => valueAt(pump, start + minute * MINUTE)), expected.map(([, kw]) => kw),
    'the heat-pump line agrees with the auxiliary line while the compressor is off');
  assert.equal(valueAt(aux, start + 20 * MINUTE), 6, 'the second correction starts at its boundary, mid-stage');
  assert.equal(valueAt(aux, start + 40 * MINUTE), 3, 'the recorded estimate applies again where the correction ends');
  assert.ok(chart.meta.warnings.some(text => /dated electric-heater stage correction \(3\/3\/6 kW\): Second AUX element/.test(text)));
  assert.ok(chart.meta.warnings.some(text => /dated electric-heater stage correction \(nominal thirds of the rating\): Element reconnected/.test(text)));
  assert.equal(store.db.prepare("SELECT count(*) n FROM observations WHERE signal='auxiliary_power' AND value=9").get().n, 1,
    'recorded estimates are never rewritten');

  const reader = auxiliaryPowerCorrection(store.db, 'mqtt', powerCorrections(store.db, start, start + HOUR, 'mqtt'));
  assert.equal(reader.fromOutput(start + 50 * MINUTE, 66, true), undefined, 'outside corrections the recorded reading applies');
  assert.equal(reader.fromOutput(start + MINUTE, 66, false), null, 'an unverified reading stays unknown');
  assert.equal(reader.replaces({ signal: 'auxiliary_power', source: 'controller-estimate', source_time: start + 50 * MINUTE }), false);
  assert.equal(auxiliaryPowerCorrection(store.db, 'mqtt', []), null);
});

test('recorded controller AUX estimates keep the stage, rating and stage table they were derived from', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  new Recorder(store).record({ source: 'controller-estimate', device: 'mqtt', signal: 'auxiliary_power', value: 3, unit: 'kW',
    sourceTime: start, receivedAt: start, quality: ['estimated'], raw: { basis: 'configured-stage-power', nominalStage: 2,
      ratedPowerKw: 9, stageKw: [3, 3, 6], route: 'heating', verified: true, usableForControl: true } });
  const raw = JSON.parse(store.db.prepare("SELECT raw FROM observations WHERE signal='auxiliary_power'").get().raw);
  assert.deepEqual([raw.basis, raw.nominalStage, raw.ratedPowerKw, raw.stageKw], ['configured-stage-power', 2, 9, [3, 3, 6]]);
});

test('a new correction refreshes cached chart results', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-power-correction-'));
  const store = new Store(join(directory, 'synthetic.sqlite')), service = createChartService({ store });
  t.after(async () => { await service.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  recordHeatPumpConfiguration(store, 'mqtt', config, start);
  for (let minute = 0; minute <= 30; minute += 5) record(store, start + minute * MINUTE, 1, 66);
  const args = { input: 'mqtt', now: start + HOUR, startDate: day.startDate, endDate: day.endDate, left: 'heat_pump_power', points: 100 };
  const before = await service.query(args);
  assert.ok(before.series.heat_pump_power.some(point => point.y === 9.08));
  recordHeatPumpPowerCorrection(store, 'mqtt', { ...faulty, from: start, to: start + HOUR }, start + HOUR);
  const after = await service.query(args);
  assert.ok(after.series.heat_pump_power.some(point => point.y === 6.08));
  assert.ok(!after.series.heat_pump_power.some(point => point.y === 9.08));
});

test('corrections are validated, bounded to the past and recorded through the engine owner', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  const valid = { from: start, to: start + HOUR, ...faulty };
  for (const invalid of [{ ...valid, to: start }, { ...valid, auxStageKw: [3, 6] }, { ...valid, auxStageKw: [6, 3, 3] },
    { ...valid, auxStageKw: [3, 3, 30] }, { ...valid, reason: ' ' }, { ...valid, from: 'yesterday' }, { ...valid, auxStageKw: undefined }])
    assert.throws(() => recordHeatPumpPowerCorrection(store, 'mqtt', invalid, start + 2 * HOUR), /Invalid heat-pump power correction/);
  assert.throws(() => recordHeatPumpPowerCorrection(store, 'mqtt', valid, start + 30 * MINUTE), /Invalid/, 'an unfinished interval is not corrected');
  assert.throws(() => recordHeatPumpPowerCorrection(store, 'offline', valid, start + 2 * HOUR), /Invalid/);
  assert.equal(validPowerCorrection({ version: 1, scope: 'physical', from: 1, to: 2, auxStageKw: null, reason: 'ok!', extra: 1 }), false);
  const owner = { store, config: { input: 'providers' }, clock: () => start + 2 * HOUR };
  assert.throws(() => Engine.prototype.recordPowerCorrection.call(owner, { ...valid, scope: 'simulated' }), /takes from, to, auxStageKw and reason/);
  const recorded = Engine.prototype.recordPowerCorrection.call(owner, valid);
  assert.equal(recorded.scope, 'physical');
  assert.deepEqual(powerCorrections(store.db, start, start + HOUR, 'mqtt').map(row => row.id), [recorded.id],
    'physical inputs share one correction scope');
  assert.deepEqual(powerCorrections(store.db, start, start + HOUR, 'simulated'), []);
  const presented = presentGeneral('heat-pump-power-correction', { version: 1, scope: 'physical', from: start, to: start + HOUR, ...faulty });
  assert.equal(presented.title, 'Electric heater power corrected');
  assert.ok(presented.details.some(row => row.value === '3 / 3 / 6 kW'));
});
