import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/storage/store.js';
import { Engine } from '../src/app/engine.js';
import { createChartService } from '../src/app/chart-service.js';
import { chartRange, getChartData } from '../src/app/chart-data.js';
import { historicalHeatPumpIntervals, recordHeatPumpConfiguration, recordHeatPumpPowerCorrection,
  correctedAuxiliaryEstimate, powerCorrections, validPowerCorrection } from '../src/app/chart-heat-pump.js';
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
const estimate = (store, at, value, nominalStage) => store.observation({ source: 'controller-estimate', device: 'mqtt',
  signal: 'auxiliary_power', value, unit: 'kW', sourceTime: at, receivedAt: at, quality: ['estimated'],
  raw: { basis: 'nominal-three-stage', nominalStage, ratedPowerKw: 9, verified: true, usableForControl: true } });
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

test('recorded controller AUX estimates read the corrected stage power and charts disclose the correction', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  recordHeatPumpConfiguration(store, 'mqtt', config, start);
  for (const [minute, output, kw, stage] of [[0, 34, 3, 1], [2, 66, 6, 2], [4, 100, 9, 3], [6, 0, 0, 0]]) {
    record(store, start + minute * MINUTE, 0, output);
    estimate(store, start + minute * MINUTE, kw, stage);
  }
  recordHeatPumpPowerCorrection(store, 'mqtt', { ...faulty, from: start, to: start + 10 * MINUTE }, start + 10 * MINUTE);
  const corrections = powerCorrections(store.db, start, start + HOUR, 'mqtt');
  const row = (value, nominalStage, extra = {}) => ({ signal: 'auxiliary_power', source: 'controller-estimate',
    source_time: start + MINUTE, raw: JSON.stringify({ nominalStage, ratedPowerKw: 9 }), ...extra, value });
  assert.deepEqual([[3, 1], [6, 2], [9, 3], [0, 0]].map(([value, stage]) => correctedAuxiliaryEstimate(row(value, stage), value, corrections)), [3, 3, 6, 0]);
  assert.equal(correctedAuxiliaryEstimate(row(4.5, null), 4.5, corrections), null, 'an unrecorded stage is unknown, not guessed');
  assert.equal(correctedAuxiliaryEstimate(row(6, 2, { source_time: start + HOUR }), 6, corrections), 6, 'outside the interval nothing changes');
  assert.equal(correctedAuxiliaryEstimate(row(6, 2, { source: 'husdata-h66' }), 6, corrections), 6);
  const chart = getChartData({ store, input: 'mqtt', now: start + HOUR, startDate: day.startDate, endDate: day.endDate,
    view: 'power', points: 2000 });
  const aux = chart.series.auxiliary_power.filter(point => point.y !== null && point.x < start + 7 * MINUTE);
  assert.deepEqual([...new Set(aux.map(point => point.y))], [3, 6, 0]);
  assert.ok(!aux.some(point => point.y === 9), 'the recorded 9 kW stage 3 is read as 6 kW');
  assert.ok(chart.series.heat_pump_power.some(point => point.y === 6) && !chart.series.heat_pump_power.some(point => point.y === 9));
  assert.ok(chart.meta.warnings.some(text => /dated AUX stage correction \(3\/3\/6 kW\): Second AUX element/.test(text)));
  assert.equal(store.db.prepare("SELECT value FROM observations WHERE signal='auxiliary_power' AND value=9").get().value, 9,
    'recorded estimates are never rewritten');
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
  assert.equal(presented.title, 'Auxiliary heater power corrected');
  assert.ok(presented.details.some(row => row.value === '3 / 3 / 6 kW'));
});
