import test from 'node:test';
import assert from 'node:assert/strict';
import Chart from 'chart.js/auto';
import { Store } from '../src/storage/store.js';
import { Envelope, getChartData } from '../src/app/chart-data.js';
import { addModelInputs } from '../src/app/chart-model-inputs.js';
import { LEARNING_ALGORITHM } from '../src/app/committed-learning.js';
import { MODEL_INPUT_INFO } from '../src/domain/history-series.js';
import { historyDatasets, historySeriesAt, historyStateLabel } from '../chart/history-model.js';
import { CHART_VIEW_BY_KEY } from '../src/domain/chart-views.js';
import { chartSubjectAvailability } from '../chart/chart-views.js';
import { clipChartSeries } from '../chart/chart-resolution.js';

import { currentHomeSample } from './helpers/home-learning-fixture.js';

const MINUTE = 60_000, start = Date.parse('2026-09-08T08:00:00Z');
function put(store, at, value, input = 'providers', algorithmVersion = LEARNING_ALGORITHM) {
  store.appendLearningJournal(input, { kind: 'sample', at, algorithmVersion,
    payload: { value: currentHomeSample(value), configuration: { privateFixture: 'invented-configuration-must-stay-private' } } });
}
const segment = (a, b, overrides = {}) => ({ start: start + a * MINUTE, end: start + b * MINUTE,
  outdoorC: 8, solarRadiationWm2: 300, phase: 'normal', roomBoostC: 0, targetC: 21,
  thermalCompressorDuty: 0, thermalAuxKw: 0, quality: [], ...overrides });
const sample = (a, b, segments, overrides = {}) => ({ timestamp: start + b * MINUTE,
  windowStart: start + a * MINUTE, windowEnd: start + b * MINUTE, indoorC: 21.4,
  quality: [], inputSegments: segments, ...overrides });
function project(store, input = 'providers') {
  const range = { from: start, to: start + 30 * MINUTE };
  const envelopes = Object.fromEntries(Object.keys(MODEL_INPUT_INFO).map(key => [key, new Envelope(range.from, range.to, 800)]));
  const meta = addModelInputs({ store, input, range, now: range.to, envelopes });
  return { meta, series: Object.fromEntries(Object.entries(envelopes).map(([key, envelope]) => [key, envelope.values()])) };
}

test('model charts retain committed segment timing, routed heat and original context without exposing journal payloads', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  put(store, start + 15 * MINUTE, sample(0, 15, [segment(0, 5, { compressorDuty: 1, auxKw: 3 }),
    segment(5, 15, { thermalCompressorDuty: 0.5, thermalAuxKw: 1.5, phase: 'reduction', targetC: 20 })]));
  // A conflicting mutable checkpoint and a future journal entry cannot rewrite saved inputs.
  store.setState('adaptive:providers', { baselineC: 29, privateFixture: 'invented-checkpoint-private' });
  put(store, start + 45 * MINUTE, sample(30, 45, [segment(30, 45, { thermalCompressorDuty: 1 })]));
  const result = project(store);
  assert.equal(result.meta.records, 1);
  const duty = result.series.model_compressor_duty;
  assert.deepEqual(duty.map(row => [row.x - start, row.y]), [[0, 0], [5 * MINUTE - 1, 0], [5 * MINUTE, 50], [15 * MINUTE - 1, 50], [15 * MINUTE, null]]);
  assert(result.series.model_auxiliary_power.some(row => row.y === 0), 'DHW electricity is not space-heating input');
  assert(result.series.model_target_temperature.some(row => row.y === 20));
  assert(!result.series.model_target_temperature.some(row => row.y === 29));
  assert.deepEqual(result.series.model_indoor_temperature.map(row => [row.x - start, row.y]), [[15 * MINUTE, 21.4]]);
  assert(result.series.model_controller_phase.some(row => row.y === 2));
  assert(duty.every(row => row.y === null || row.modelInput && row.inputSource === 'Recorded provider inputs'));
  for (const [key, points] of Object.entries(result.series))
    if (!['firewood_load', 'model_fireplace_release'].includes(key))
      assert(points.every(row => row.y === null || row.learningUsable === true), `${key} exposes the same saved quality decision`);
  assert(!JSON.stringify(result).includes('invented-'));
});

test('rejected windows, unknown heat input and simulation stay visibly separate', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  put(store, start + 15 * MINUTE, sample(0, 15, [segment(0, 15, { thermalCompressorDuty: null })]));
  put(store, start + 30 * MINUTE, sample(15, 30, [segment(15, 30, { thermalCompressorDuty: 1 })], { quality: ['missing'] }));
  put(store, start + 15 * MINUTE, sample(0, 15, [segment(0, 15, { thermalCompressorDuty: 1 })]), 'simulated');
  const actual = project(store);
  assert(actual.series.model_compressor_duty.every(row => row.y === null));
  assert(actual.series.model_outdoor_temperature.some(row => row.y === 8));
  assert(actual.series.model_outdoor_temperature.filter(row => row.x >= start + 15 * MINUTE).every(row => row.y === null));
  assert.equal(actual.meta.rejectedIntervals, 1);
  assert(project(store, 'simulated').series.model_compressor_duty.some(row => row.y === 100));
});

test('current imported model inputs use saved segment values and source labels without filling missing telemetry', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  put(store, start + 15 * MINUTE, { timestamp: start + 15 * MINUTE, windowStart: start,
    indoorC: 20, quality: [], intervalInputs: { outdoorC: 4, phase: 'reduction', compressorDuty: null, auxKw: null } }, 'history');
  const result = project(store, 'offline');
  assert(result.series.model_outdoor_temperature.some(row => row.y === 4 && row.inputSource === 'Imported history'));
  assert(result.series.model_compressor_duty.every(row => row.y === null));
  const chart = getChartData({ store, input: 'offline', now: start + 30 * MINUTE,
    startDate: '2026-09-08', left: 'model_outdoor_temperature' });
  assert(chart.series.model_outdoor_temperature.some(row => row.y === 4));
  assert.equal(chart.meta.modelInputs.records, 1);
  assert.deepEqual(Object.keys(chart.series).sort(), ['all_in_price', 'model_outdoor_temperature', 'spot_price']);
  const average = getChartData({ store, input: 'offline', now: start + 30 * MINUTE,
    startDate: '2026-09-08', left: 'model_indoor_temperature' });
  assert.deepEqual(average.series.model_indoor_temperature.map(row => [row.y, row.inputSource]), [[20, 'Imported history']]);
});

test('the default Indoor average is the saved model input and missing sensors cannot change average membership', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  for (const [signal, value] of [['indoor_temperature', 23], ['downstairs_temperature', 20],
    ['bedroom_temperature', 19], ['garage_temperature', 12]])
    store.observation({ source: 'mqtt-temperature', device: 'invented-room', signal, value, unit: '°C',
      sourceTime: start, receivedAt: start, quality: ['good'] });
  const args = { store, input: 'mqtt', now: start + 45 * MINUTE, startDate: '2026-09-08' };
  assert.deepEqual(getChartData(args).series.model_indoor_temperature, [], 'Raw rooms do not invent an earlier model average');
  put(store, start + 15 * MINUTE, sample(0, 15, [segment(0, 15)], { indoorC: 20.25 }), 'mqtt');
  put(store, start + 30 * MINUTE, sample(15, 30, [segment(15, 30)], { indoorC: null, quality: ['missing'] }), 'mqtt');
  store.setState('adaptive:mqtt', { indoorC: 29, configuration: { indoorSensorWeights: { indoor_temperature: 1 } } });
  for (const left of ['power', 'phases', 'temperatures', 'model_indoor_temperature']) {
    const chart = getChartData({ ...args, left });
    assert.deepEqual(chart.series.model_indoor_temperature.map(row => [row.x, row.y]),
      [[start + 15 * MINUTE, 20.25], [start + 30 * MINUTE, null]]);
    const average = historyDatasets(chart.series, CHART_VIEW_BY_KEY.power).find(row => row.key === 'model_indoor_temperature');
    assert.equal(average.label, 'Indoor average');
    assert.equal(average.yAxisID, 'right');
    assert.equal(average.borderColor, '#81ca99');
    assert.deepEqual(historySeriesAt(chart).model_indoor_temperature, chart.series.model_indoor_temperature,
      'The last accepted average does not become a claimed live input during a missing window');
    if (left !== 'model_indoor_temperature') assert.equal(chart.series.indoor_temperature[0].y, 23);
  }
});

test('a narrow zoom keeps the Indoor average segment between saved endpoints and preserves missing windows', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  put(store, start + 15 * MINUTE, sample(0, 15, [segment(0, 15)], { indoorC: 20 }), 'mqtt');
  put(store, start + 30 * MINUTE, sample(15, 30, [segment(15, 30)], { indoorC: 23 }), 'mqtt');
  put(store, start + 45 * MINUTE, sample(30, 45, [segment(30, 45)], { indoorC: null, quality: ['missing'] }), 'mqtt');
  const args = { store, input: 'mqtt', now: start + 60 * MINUTE, startDate: '2026-09-08' };
  const zoom = getChartData({ ...args, viewFrom: start + 20 * MINUTE, viewTo: start + 25 * MINUTE });
  assert.deepEqual(zoom.series.model_indoor_temperature.map(row => [row.x, row.y]),
    [[start + 15 * MINUTE, 20], [start + 20 * MINUTE, 21], [start + 25 * MINUTE, 22], [start + 30 * MINUTE, 23], [start + 45 * MINUTE, null]]);
  const neighbours = zoom.series.model_indoor_temperature.filter(row => row.displayContext);
  assert.deepEqual(neighbours.map(row => [row.x, row.y, row.journalId]),
    [[start + 15 * MINUTE, 20, 1], [start + 30 * MINUTE, 23, 2], [start + 45 * MINUTE, null, 3]]);
  assert(neighbours.every(row => !row.displayBoundary && row.savedIndoorAverage));
  assert(zoom.series.model_indoor_temperature.filter(row => !row.displayContext).every(row => row.displayBoundary && row.interpolated
    && row.observedAt === start + 15 * MINUTE && row.nextObservedAt === start + 30 * MINUTE));
  const rendered = payload => {
    const canvas = { width: 800, height: 400 };
    const context = new Proxy({ canvas, measureText: value => ({ width: String(value).length * 7 }) },
      { get: (object, key) => object[key] ?? (() => {}) });
    canvas.getContext = () => context;
    const datasets = historyDatasets(clipChartSeries(payload.series, payload.range),
      { leftSignals: [], rightSignals: ['model_indoor_temperature'] });
    const chart = new Chart(canvas, { type: 'line', data: { datasets }, options: {
      responsive: false, animation: false, parsing: false,
      scales: { x: { type: 'linear', min: payload.range.from, max: payload.range.to }, right: { type: 'linear', position: 'right' } },
      plugins: { legend: { display: false }, tooltip: { enabled: false } },
    } });
    t.after(() => chart.destroy());
    return { data: datasets[0].data, at(minute) {
      const point = chart.getDatasetMeta(0).dataset.interpolate({ x: chart.scales.x.getPixelForValue(start + minute * MINUTE) }, 'x');
      return point && !Array.isArray(point) ? chart.scales.right.getValueForPixel(point.y) : undefined;
    } };
  };
  const plotted = rendered(zoom);
  assert.deepEqual(plotted.data, neighbours, 'Actual saved endpoints define the monotone curve; linear API clip points do not pin its geometry');
  for (const [minute, value] of [[20, 21], [22.5, 21.5], [25, 22]]) assert(Math.abs(plotted.at(minute) - value) < 1e-8);
  const missing = getChartData({ ...args, viewFrom: start + 35 * MINUTE, viewTo: start + 40 * MINUTE });
  assert(missing.series.model_indoor_temperature.filter(row => !row.displayContext).every(row => row.y === null));
  assert(missing.series.model_indoor_temperature.some(row => row.x === start + 45 * MINUTE && row.y === null && row.displayContext));
  assert.equal(rendered(missing).at(37.5), undefined, 'Surrounding context cannot draw a segment across the missing saved window');
  const future = getChartData({ ...args, now: start + 27 * MINUTE,
    viewFrom: start + 20 * MINUTE, viewTo: start + 25 * MINUTE });
  assert.deepEqual(future.series.model_indoor_temperature.map(row => [row.x, row.y, row.displayContext]),
    [[start + 15 * MINUTE, 20, true]], 'Only the already recorded neighbour can be included before the next endpoint exists');
  assert.equal(rendered(future).at(22.5), undefined, 'An endpoint recorded after now cannot supply a display segment');
});

test('current saved indoor averages survive unrelated rejected learning inputs and preserve held-room provenance', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  const observedAt = start - 3 * 3_600_000;
  const saved = { indoorC: 20.5, valid: false, quality: ['missing'], indoorSensors: {
    indoor_temperature: { value: 21, weight: 0.5, observedAt: start, held: false, needsAttention: false, attentionReasons: [] },
    bedroom_temperature: { value: 20, weight: 0.5, observedAt, held: true, needsAttention: true,
      attentionReasons: ['old-reading', 'disconnected', 'invented-private-reason'], privateFixture: 'invented-private-device' },
  } };
  put(store, start + 30 * MINUTE, sample(15, 30, [segment(15, 30)], saved), 'mqtt', LEARNING_ALGORITHM);
  put(store, start + 45 * MINUTE, sample(30, 45, [segment(30, 45)], { ...saved, indoorC: null }),
    'mqtt', LEARNING_ALGORITHM);
  const chart = getChartData({ store, input: 'mqtt', now: start + 60 * MINUTE, startDate: '2026-09-08', left: 'power' });
  const points = chart.series.model_indoor_temperature;
  assert.deepEqual(points.map(row => [row.x, row.y]), [[start + 30 * MINUTE, 20.5], [start + 45 * MINUTE, null]]);
  const average = points[0];
  assert.equal(average.savedIndoorAverage, true);
  assert.equal(average.learningUsable, false);
  assert.equal(average.held, true);
  assert.equal(average.needsAttention, true);
  assert.deepEqual(average.attentionSensors, [{ signal: 'bedroom_temperature', observedAt, reasons: ['old-reading', 'disconnected'] }]);
  assert.doesNotMatch(JSON.stringify(chart), /invented-private/);
  assert.deepEqual(historySeriesAt(chart).model_indoor_temperature, points, 'Held room values do not extend saved average endpoints beyond the journal');
});

test('current reports show a covered indoor average through unrelated failures and keeps missing reports as gaps',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const covered={indoorC:20.5,valid:false,quality:['missing'],indoorSensors:{
    indoor_temperature:{value:20.5,weight:1,observedAt:start,reportCoverageComplete:true,held:false,needsAttention:false},
  }};
  const missing={...covered,indoorC:null,indoorSensors:{indoor_temperature:{value:null,weight:1,observedAt:start,
    reportCoverageComplete:false,held:true,needsAttention:true,attentionReasons:['missing-report','private-fixture']}}};
  put(store,start+15*MINUTE,sample(0,15,[segment(0,15,{outdoorC:null})],covered),'mqtt',LEARNING_ALGORITHM);
  put(store,start+30*MINUTE,sample(15,30,[segment(15,30)],missing),'mqtt',LEARNING_ALGORITHM);
  const result=project(store,'mqtt'),points=result.series.model_indoor_temperature;
  assert.deepEqual(points.map(point=>point.y),[20.5,null]);
  assert.equal(points[0].savedIndoorAverage,true);assert.equal(points[0].learningUsable,false);
  assert.deepEqual(points[1].attentionSensors,[{signal:'indoor_temperature',observedAt:start,reasons:['missing-report']}]);
  assert.ok(result.series.model_outdoor_temperature.every(point=>point.y===null));
});

test('DHWR left axis ends each request at its expiry and merges overlapping pulses', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  for (const minute of [0, 5, 60]) store.observation({ source: 'controller', device: 'providers',
    signal: 'dhwr_request', value: 1, unit: 'state', sourceTime: start + minute * MINUTE,
    receivedAt: start + minute * MINUTE, quality: ['requested'], raw: { expiresAt: start + (minute + 10) * MINUTE } });
  const chart = getChartData({ store, input: 'providers', now: start + 90 * MINUTE,
    startDate: '2026-09-08', left: 'dhwr_request', points: 2000 });
  const pulses = chart.series.dhwr_request;
  assert(pulses.some(row => row.x === start + 15 * MINUTE && row.y === null));
  assert(pulses.some(row => row.x === start + 70 * MINUTE && row.y === null));
  assert(!pulses.some(row => row.y === null && row.x < start + 15 * MINUTE));
});

test('temperature context cannot hide unavailable selected values while deliberate hiding remains usable', () => {
  const view = CHART_VIEW_BY_KEY.learning_duty;
  const series = { model_indoor_temperature: [{ x: start, y: 21 }] };
  const preferences = { ...view.defaults, model_indoor_temperature: true };
  const availability = () => chartSubjectAvailability(view, historyDatasets(series, view, preferences), { series }, preferences);
  assert.match(availability(), /No % values/);
  series.model_compressor_duty = [{ x: start, y: 0 }];
  assert.equal(availability(), '');
  preferences.model_compressor_duty = false;
  assert.equal(availability(), '', 'A deliberately temperature-only view remains available');
  assert.equal(historyStateLabel('model_controller_phase', 2), 'Reduced heating');
  assert.equal(historyStateLabel('operating_mode', 2), 'Compressor only');
});

test('current indoor averages survive unrelated failures while the chart retains the originally recorded settling gap', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  const covered = { indoorC: 20.5, valid: false, quality: ['missing'], indoorSensors: {
    indoor_temperature: { value: 20.5, weight: 1, observedAt: start, reportCoverageComplete: true, held: false, needsAttention: false },
  } };
  put(store, start + 15 * MINUTE, sample(0, 15, [segment(0, 15, { outdoorC: null })], covered), 'mqtt', LEARNING_ALGORITHM);
  const original = sample(15, 30, [segment(15, 30)], { sensorInputVersion: 1, indoorC: null,
    quality: ['missing', 'sensor-change-settling'], indoorSensors: {
      indoor_temperature: { value: null, weight: 1, observedAt: start + 30 * MINUTE },
    }, measurementInputs: { indoorC: 21, indoorSensors: {
      indoor_temperature: { value: 21, weight: 1, observedAt: start + 30 * MINUTE },
    }, outdoorC: 8, quality: [], outdoorSegments: [{ outdoorC: 8, quality: [] }] } });
  put(store, start + 30 * MINUTE, original, 'mqtt', LEARNING_ALGORITHM);
  const before = project(store, 'mqtt');
  assert.deepEqual(before.series.model_indoor_temperature.map(point => point.y), [20.5, null]);
  assert.equal(before.series.model_indoor_temperature[0].savedIndoorAverage, true);
  assert.equal(before.series.model_indoor_temperature[0].learningUsable, false);
  store.appendLearningJournal('mqtt', { kind: 'context', at: start + 35 * MINUTE, algorithmVersion: LEARNING_ALGORITHM,
    payload: { value: { sensorRevert: { id: 1, requestId: 'recorded-chart-revert' } } } });
  assert.deepEqual(project(store, 'mqtt'), before, 'Original recorded chart inputs stay distinct from the corrected learner');
  assert.equal(before.meta.basis, 'immutable-learning-journal');
  assert.doesNotMatch(JSON.stringify(before), /measurementInputs|invented-configuration/);
});

test('combined thermal input and actual valve modes preserve saved treatment evidence without manufacturing missing heat', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  put(store, start + 15 * MINUTE, sample(0, 15, [
    segment(0, 5, { hydronicHeatKw: 7.66, floorOverrideMode: 'on', treatmentKey: 'private-treatment-never-exposed' }),
    segment(5, 10, { hydronicHeatKw: 0, floorOverrideMode: 'partial' }),
    segment(10, 15, { hydronicHeatKw: 2, floorOverrideMode: 'unknown' }),
  ]), 'mqtt', LEARNING_ALGORITHM);
  put(store, start + 30 * MINUTE, sample(15, 30, [segment(15, 30, { thermalCompressorDuty: 1 })]),
    'mqtt', LEARNING_ALGORITHM);
  const result = project(store, 'mqtt');
  assert(result.series.model_hydronic_heat.some(row => row.y === 7.66));
  assert(result.series.model_hydronic_heat.some(row => row.y === 0));
  assert(result.series.model_hydronic_heat.filter(row => row.x >= start + 15 * MINUTE).every(row => row.y === null));
  for (const value of [1, 2, 3]) assert(result.series.model_valve_override.some(row => row.y === value));
  assert.equal(historyStateLabel('model_valve_override', 1), 'Floor circuits opened together');
  assert.equal(historyStateLabel('model_valve_override', 2), 'Some floor circuits opened');
  assert.equal(historyStateLabel('model_valve_override', 3), 'Floor output unconfirmed');
  assert.doesNotMatch(JSON.stringify(result), /private-treatment/);
});
