import { registerJournalFunctions } from '../src/storage/journal-codec.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/storage/store.js';
import { Recorder } from '../src/storage/recorder.js';
import { Engine } from '../src/app/engine.js';
import { committedLearningSample, recordLearningContext, replayLearningJournal, validLearningCheckpoint,
  learningConfiguration, learningCheckpointDigest, learningCheckpointMaterial, learningVersion,
  LEARNING_ALGORITHM, LEARNING_WINDOW_MS } from '../src/app/committed-learning.js';
import { DEFAULT_HOME_MODEL } from '../src/domain/home-model.js';
import { appendLearningRecord, currentComfortReference } from './helpers/home-learning-fixture.js';
import { initialAdaptiveModel, updateAdaptiveLearning, updateAdaptiveEpisode } from '../src/control/adaptive-learning.js';

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const start = Date.parse('2026-01-01T00:00:00Z');
const config = { heatPumpCompressorKw: 3, auxRatedKw: 9, circulationKw: 0.08, dhwrKw: 0.025 };

test('checkpoint digests match the original canonical JSON for active and archived samples', () => {
  const sample = { z: 'Pakkasyö ❄️\n"\ud800', a: { 10: -0, 2: 1.25e-9, '02': null, absent: undefined } };
  const archivedSamples = [sample, , undefined, null];
  const base = { model: { z: 0, a: null }, algorithmVersion: LEARNING_ALGORITHM,
    journalCursor: 1, journalHash: 'fixture-journal-hash', historyCursor: 10,
    historyResampling: { lastAt: start }, reconstruction: { origin: 'fixture' } };
  const variants = [base, { ...base, samples: [], episodeArchive: [] }, {
    ...base, samples: [sample, { valid: false }, sample],
    episodeArchive: [{ samples: archivedSamples, id: 'older-window' }, { id: 'newer-window', samples: [] }],
  }];
  for (const checkpoint of variants) {
    checkpoint.checkpointDigest = learningVersion(learningCheckpointMaterial(checkpoint));
    assert.equal(learningCheckpointDigest(checkpoint), checkpoint.checkpointDigest);
    assert.equal(validLearningCheckpoint(checkpoint), true);
  }
  variants[2].episodeArchive[0].samples[0] = { ...sample, z: 'changed evidence' };
  assert.equal(validLearningCheckpoint(variants[2]), false);
});

test('settings changes never discard learned progress', t => {
  const prior = { ...config, indoorSensorWeights: { indoor_temperature: .5, downstairs_temperature: .3, bedroom_temperature: .2 },
    floorThermalPriors: { capacityKwhPerC: 3.2, nativeCapacityKwhPerC: 8.8 } };
  const changes = [{ floorThermalPriors: { capacityKwhPerC: 3.2 } }, { auxRatedKw: 6 }, { auxStageKw: [3, 3, 6] },
    { heatPumpModelConfirmed: true }, { heatPumpCompressorKw: 2.5 }, { recoveryCompressorOnly: true },
    { compressorIntegralA1: -90 }, { targetC: 21.5 }, { indoorSensorWeights: { indoor_temperature: 1 } }];
  for (const change of changes) {
    const store = new Store(':memory:'); t.after(() => store.close());
    const reference = currentComfortReference(21.25, start), model = initialAdaptiveModel(prior);
    model.parameters = { ...model.parameters, lossPerHour: model.parameters.lossPerHour * .5,
      hydronicCPerKwh: model.parameters.hydronicCPerKwh * .6 };
    model.energy = { ...model.energy, recoveryMultiplier: 1.7, auxiliaryRiskScale: 1.3, recoveryCalibrationEpisodes: 4 };
    const seed = { version: 1, samples: [], model, baselineC: 21.25, comfortReference: reference,
      health: { status: 'learning', acceptedFits: 14, rejectedFits: 5 } };
    appendLearningRecord(store, 'mqtt', 'context', { timestamp: start }, { config: prior, seed });
    const before = replayLearningJournal(store, 'mqtt');
    const next = { ...prior, ...change };
    appendLearningRecord(store, 'mqtt', 'context', { timestamp: start + HOUR }, { config: next });
    const after = replayLearningJournal(store, 'mqtt', before);
    assert.deepEqual(after.model.parameters, before.model.parameters);
    assert.deepEqual(after.model.posterior, before.model.posterior);
    assert.deepEqual(after.model.validation, before.model.validation);
    assert.deepEqual(after.model.equipmentResponse, before.model.equipmentResponse);
    assert.deepEqual(after.model.forecastValidation, before.model.forecastValidation);
    for (const key of ['recoveryMultiplier', 'auxiliaryRiskScale', 'recoveryCalibrationEpisodes'])
      assert.equal(after.model.energy[key], before.model.energy[key]);
    assert.equal(after.health.acceptedFits, 14); assert.equal(after.health.rejectedFits, 5);
    assert.equal(after.baselineC, 21.25); assert.deepEqual(after.comfortReference, reference);
    assert.deepEqual(after.samples, before.samples); assert.deepEqual(after.episodeArchive, before.episodeArchive);
    assert.equal(Object.hasOwn(after, 'equipmentEpochAt'), false);
    // Configured, unlearned inputs follow the current settings.
    const configured = initialAdaptiveModel(next);
    assert.deepEqual(after.model.performance, configured.performance);
    assert.deepEqual(after.model.floor, Object.hasOwn(change, 'floorThermalPriors') ? configured.floor : before.model.floor);
    // A new indoor weighting is a measurement boundary, not a reset.
    assert.equal(after.measurementEpochAt, change.indoorSensorWeights ? start + HOUR : before.measurementEpochAt);
    assert.deepEqual(replayLearningJournal(store, 'mqtt', null, { rebuild: true }), after);
  }
});
test('committed configuration resolves every initial coefficient and owns its snapshot', () => {
  const resolved = learningConfiguration();
  assert.deepEqual(resolved.homeModel, DEFAULT_HOME_MODEL);
  const overridden = learningConfiguration({ homeModel: { lossPerHour: .02 } });
  assert.deepEqual(overridden.homeModel, { ...DEFAULT_HOME_MODEL, lossPerHour: .02 });
  overridden.homeModel.lossPerHour = .03;
  assert.equal(learningConfiguration().homeModel.lossPerHour, DEFAULT_HOME_MODEL.lossPerHour);
  assert.equal(Object.hasOwn(learningConfiguration(), 'auxStageKw'), false, 'nominal stages keep the existing configuration identity');
  assert.equal(Object.hasOwn(learningConfiguration({ auxStageKw: null }), 'auxStageKw'), false);
  assert.deepEqual(learningConfiguration({ auxStageKw: [3, 3, 6] }).auxStageKw, [3, 3, 6]);
});
function knownContext(store, at = start, changes = {}, configuration = config) {
  return recordLearningContext(store, 'mqtt', { phase: 'normal', regime: 'occupied', targetC: 21,
    roomBoostC: 0, ...changes }, at, { config: configuration });
}
function sourceFor(signal) {
  return signal === 'outdoor_temperature' ? { source: 'fmi', device: 'invented-weather' } : signal === 'indoor_temperature'
    ? { source: 'mqtt-temperature', device: 'invented-room' }
    : { source: 'husdata-h66', device: 'invented-gateway' };
}
function record(store, signal, value, at, extra = {}) {
  return store.observation({ ...sourceFor(signal), signal, value,
    unit: signal.endsWith('_temperature') ? 'degC' : signal.endsWith('_active') || signal === 'dhw_routing' ? 'state' : '%',
    sourceTime: at, receivedAt: at, quality: [], raw: { usableForControl: true, retained: false }, ...extra });
}
function weather(store, at, value) {
  return store.snapshot({ kind: 'weather', source: 'fmi', issuedAt: at, fetchedAt: at,
    payload: { source: 'fmi', issuedAt: at, fetchedAt: at,
      forecast: [{ start, end: start + 3 * HOUR, outdoorC: 0, solarRadiationWm2: value }] } });
}

test('causal windows use committed H66 heat inputs and frozen forecasts, never raw acquisition or audit values', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  knownContext(store);
  const recorder = new Recorder(store, { clock: () => start + 15 * MINUTE });
  const forecastId = weather(store, start - HOUR, 120);
  for (let minute = 0; minute <= 15; minute++) {
    for (const [signal, value] of [['indoor_temperature', 21], ['outdoor_temperature', 0],
      ['compressor_active', 1], ['dhw_routing', 0], ['auxiliary_output', 0], ['alarm_active', 0], ['operating_mode', 1]]) {
      recorder.record({ ...sourceFor(signal), signal, value,
        unit: signal.endsWith('_temperature') ? 'degC' : 'state', sourceTime: start + minute * MINUTE,
        receivedAt: start + minute * MINUTE, quality: [], raw: { usableForControl: true, retained: false } });
    }
  }
  const at = start + 15 * MINUTE;
  const before = committedLearningSample({ store, input: 'mqtt', at, config });
  assert.deepEqual(before.quality, []);
  assert.equal(before.powerKw, 9.4 / 4.24);
  assert.equal(before.thermalCompressorDuty, 1);
  assert.equal(before.provenance.forecastVersion.id, forecastId);
  assert.equal(before.solarRadiationWm2, 120);
  // Late arrivals cannot rewrite what was known at the window boundary.
  record(store, 'indoor_temperature', 30, at, { receivedAt: at + MINUTE });
  record(store, 'compressor_active', 0, at, { receivedAt: at + MINUTE });
  weather(store, at + MINUTE, 900);
  assert.deepEqual(committedLearningSample({ store, input: 'mqtt', at, config }), before);
  record(store, 'heat_pump_power', 99, at, { source: 'controller-estimate', unit: 'kW' });
  record(store, 'heat_pump_meter_power', 99, at, { source: 'easee', unit: 'kW', raw: { auditOnly: true } });
  assert.equal(committedLearningSample({ store, input: 'mqtt', at, config }).powerKw, 9.4 / 4.24);
});

test('fast unsaved polls stay live while the house learner receives only recorded values', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  knownContext(store);
  const now = start + LEARNING_WINDOW_MS;
  const engine = new Engine({ store, config: { input: 'mqtt', control: config,
    settings: {  } }, clock: () => now });
  for (const at of [start, now]) {
    record(store, 'indoor_temperature', 21, at);
    record(store, 'outdoor_temperature', 0, at);
  }
  const baseRows = store.db.prepare('SELECT COUNT(*) n FROM observations').get().n;
  engine.ingest({ source: 'mqtt-temperature', device: 'invented-room', signal: 'indoor_temperature', value: 28,
    unit: 'degC', sourceTime: now, receivedAt: now, quality: [], raw: { acquisitionOnly: true } });
  engine.ingest({ source: 'easee', device: 'invented-meter', signal: 'property_energy_total', value: 123456,
    unit: 'kWh', sourceTime: now, receivedAt: now, quality: [], raw: { auditOnly: true } });
  assert.equal(engine.latest.indoor_temperature.value, 28);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM observations').get().n, baseRows);
  const status = engine.tick();
  assert.equal(status.observations.indoor.value, 28);
  const entry = store.learningJournal({ input: 'mqtt' }).find(entry => entry.kind === 'sample');
  assert.equal(entry.payload.value.indoorC, 21);
  assert.equal(entry.payload.value.powerKw, null, 'No H66 compressor/output readings means no invented heat input');
  assert.equal(entry.payload.value.electricalContext.property.phases[0].kwh, null);
});

test('phase energy remains separate context and cannot turn property consumption into heat-pump power', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  knownContext(store);
  const at = start + LEARNING_WINDOW_MS;
  for (const point of [start, at]) for (const [signal, value] of [['indoor_temperature', 21], ['outdoor_temperature', 0]]) record(store, signal, value, point);
  for (const prefix of ['property', 'ev1', 'ev2']) for (const phase of [1, 2, 3]) record(store, `${prefix}_energy_l${phase}`, prefix === 'property' ? 2 : 0.5, at,
    { source: prefix === 'ev2' ? 'shelly-evse' : 'easee', unit: 'kWh', raw: { intervalStart: start, intervalEnd: at } });
  const result = committedLearningSample({ store, input: 'mqtt', at, config });
  assert.equal(result.electricalContext.property.complete, true);
  assert.equal(result.electricalContext.property.phases.reduce((sum, phase) => sum + phase.kwh, 0), 6);
  for (const prefix of ['ev1', 'ev2']) {
    assert.equal(result.electricalContext[prefix].complete, true);
    assert.deepEqual(result.electricalContext[prefix].phases.map(phase => phase.kwh), [0.5, 0.5, 0.5]);
  }
  assert.equal(result.powerKw, null);
  assert.equal(result.compressorDuty, null);
});

test('learning freezes ongoing energy context without flushing or reusing later receipt evidence', t => {
  const store = new Store(':memory:'); t.after(()=>store.close());
  knownContext(store);
  const recorder = new Recorder(store), at = start+LEARNING_WINDOW_MS;
  const interval = (from,to) => ({source:'easee',device:'invented-property',prefix:'property',start:from,end:to,
    receivedAt:to,energies:[3*(to-from)/HOUR,0,0],powers:[3,0,0],quality:['estimated']});
  recorder.recordEnergy(interval(start,start+MINUTE));
  recorder.recordEnergy(interval(start+MINUTE,at));
  const sample = committedLearningSample({store,input:'mqtt',at,config});
  assert.equal(sample.electricalContext.property.complete,true);
  assert.equal(sample.electricalContext.property.phases[0].kwh,0.75);
  assert.equal(sample.electricalContext.property.phases[0].openIntervals[0].receivedAt,at);
  assert.equal(store.observations().length,3,'reading context does not close the ongoing interval');
  const before = JSON.stringify(sample);
  store.appendLearningJournal('mqtt',{kind:'sample',at,algorithmVersion:LEARNING_ALGORITHM,payload:{value:sample}});
  recorder.recordEnergy(interval(at,at+MINUTE));
  assert.equal(JSON.stringify(store.learningJournal({input:'mqtt'}).find(row=>row.kind==='sample').payload.value),before);
  const earlier = committedLearningSample({store,input:'mqtt',at:at-MINUTE,config});
  assert.equal(earlier.electricalContext.property.complete,false,'a later receipt cannot fill an earlier journal boundary');
});

test('resolved electrical outage coverage remains context only and does not rewrite committed learning or replay', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  knownContext(store);
  const at = start + LEARNING_WINDOW_MS;
  for (const point of [start, at]) for (const [signal, value] of [['indoor_temperature', 21], ['outdoor_temperature', 0]])
    record(store, signal, value, point);
  new Recorder(store).energyGap({ source: 'easee', device: 'invented-meter', prefix: 'property', start, end: at });
  const unknown = committedLearningSample({ store, input: 'mqtt', at, config });
  assert.equal(unknown.electricalContext.property.complete, false);
  appendLearningRecord(store, 'mqtt', 'sample', unknown, { config });
  const journal = store.learningJournal({ input: 'mqtt' });
  const replay = replayLearningJournal(store, 'mqtt', null, { rebuild: true });
  for (const phase of [1, 2, 3]) record(store, `property_energy_l${phase}`, 1, at, { source: 'easee',
    device: 'invented-meter', unit: 'kWh', raw: { intervalStart: start, intervalEnd: at } });
  const measured = committedLearningSample({ store, input: 'mqtt', at, config });
  assert.equal(measured.electricalContext.property.complete, true);
  assert.deepEqual(measured.electricalContext.property.phases.map(row => row.kwh), [1, 1, 1]);
  assert.equal(measured.powerKw, null); assert.equal(measured.compressorDuty, null);
  assert.deepEqual(store.learningJournal({ input: 'mqtt' }), journal);
  assert.deepEqual(replayLearningJournal(store, 'mqtt', null, { rebuild: true }), replay);
});

test('held indoor input outlives freshness while retaining its actual source timestamp', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  knownContext(store);
  const recorder = new Recorder(store, { clock: () => start });
  for (const minute of [0, 25]) recorder.record({ source: 'mqtt-temperature', device: 'invented-room',
    signal: 'indoor_temperature', value: 21, unit: 'degC', sourceTime: start,
    receivedAt: start + minute * MINUTE, quality: [], raw: { cached: minute > 0 } });
  assert.equal(committedLearningSample({ store, input: 'mqtt', at: start + 30 * MINUTE, config }).indoorC, 21);
  const held = committedLearningSample({ store, input: 'mqtt', at: start + 3 * HOUR, config });
  assert.equal(held.indoorC, 21);
  assert.equal(held.indoorSensors.indoor_temperature.observedAt, start);
  assert.deepEqual(held.indoorSensors.indoor_temperature.attentionReasons, ['old-reading']);
  assert.equal(held.indoorSensors.indoor_temperature.held, true);
  assert.equal(held.outdoorC, null, 'Outdoor observations retain their own freshness requirement');
});

test('recorded outdoor windows prefer FMI, fall back to Open-Meteo and ignore H66', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  knownContext(store);
  for (const minute of [0, 5, 10, 15]) record(store, 'outdoor_temperature', 0, start + minute * MINUTE);
  for (let minute = 0; minute <= 60; minute += 5) record(store, 'outdoor_temperature', 10, start + minute * MINUTE,
    { source: 'openmeteo', raw: null, quality: ['estimated'] });
  record(store, 'outdoor_temperature', -40, start + 55 * MINUTE, { source: 'husdata-h66' });
  assert.equal(committedLearningSample({ store, input: 'mqtt', at: start + 15 * MINUTE, config }).outdoorC, 0);
  assert.equal(committedLearningSample({ store, input: 'mqtt', at: start + 45 * MINUTE, config }).outdoorC, 0);
  assert.equal(committedLearningSample({ store, input: 'mqtt', at: start + 60 * MINUTE, config }).outdoorC, 10);
});

test('forecast provenance rejects stale issuance and solar fetched after the causal boundary', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  knownContext(store);
  const sample = () => committedLearningSample({ store, input: 'mqtt', at: start + 15 * MINUTE, config });
  for (const [issuedAt, fetchedAt] of [[start - 7 * HOUR, start - HOUR], [start - HOUR, start + MINUTE]]) {
    store.snapshot({ kind: 'weather', source: 'fmi', issuedAt: start - HOUR, fetchedAt: start,
      payload: { forecast: [{ start, end: start + HOUR, solarRadiationWm2: 500,
        solar: { source: 'openmeteo', issuedAt, fetchedAt } }] } });
    assert.equal(sample().solarRadiationWm2, null);
  }
});

test('re-fetching unchanged weather with unknown model issuance cannot renew its solar age', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  knownContext(store);
  for (const fetchedAt of [start - 7 * HOUR, start - MINUTE]) store.snapshot({ kind: 'weather', source: 'openmeteo',
    issuedAt: null, fetchedAt, payload: { source: 'openmeteo', issuedAt: null, fetchedAt,
      forecast: [{ start, end: start + HOUR, solarRadiationWm2: 500,
        solar: { source: 'openmeteo', issuedAt: null, issuedAtBasis: 'fetched-snapshot', fetchedAt } }] } });
  const result = committedLearningSample({ store, input: 'mqtt', at: start + 15 * MINUTE, config });
  assert.equal(result.solarRadiationWm2, null);
});

test('known phase energy crossing a window start contributes its interval overlap only', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  knownContext(store);
  for (const phase of [1, 2, 3]) for (const [from, to, value] of [[-5, 5, 1], [5, 15, 1], [15, 18, 100]])
    record(store, `property_energy_l${phase}`, value, start + to * MINUTE,
      { source: 'easee', unit: 'kWh', raw: { intervalStart: start + from * MINUTE, intervalEnd: start + to * MINUTE } });
  const result = committedLearningSample({ store, input: 'mqtt', at: start + 15 * MINUTE, config });
  assert.equal(result.electricalContext.property.complete, true);
  assert.deepEqual(result.electricalContext.property.phases.map(phase => phase.kwh), [1.5, 1.5, 1.5]);
  assert.equal(result.powerKw, null);
});

test('rare-phase coefficients need distinct completed episodes, and older completed evidence survives the recent sample tail', () => {
  let checkpoint = null;
  for (let i = 0; i < 144; i++) checkpoint = updateAdaptiveLearning(checkpoint, { timestamp: start + i * HOUR,
    indoorC: 21, outdoorC: 0, solarRadiationWm2: 0, phase: 'normal', roomBoostC: 0,
    regime: 'occupied', quality: [], episodeId: i > 132 ? 'old-complete-cycle' : null }, { now: start + i * HOUR, config });
  const prior = initialAdaptiveModel(config);
  for (const name of ['reducedHeatCPerHour', 'preheatCPerHourPerDegree', 'memoryExchangePerHour', 'reserveTimeHours', 'auxiliaryCPerKwh']) {
    assert.equal(checkpoint.model.parameters[name], prior.parameters[name]);
    assert.equal(checkpoint.model.validation?.fittedParameters?.includes(name) ?? false, false);
  }
  checkpoint = updateAdaptiveEpisode(checkpoint, { id: 'old-complete-cycle', startedAt: start + 133 * HOUR,
    endedAt: start + 143 * HOUR, complete: true, recoveryComplete: true, phases: ['recovery'],
    energyBasis: 'estimated', recoveryHours: 4, recoveryEnergyKwh: 3 }, { config });
  const archived = structuredClone(checkpoint.episodeArchive);
  checkpoint.samples = [];
  checkpoint = updateAdaptiveLearning(checkpoint, { timestamp: start + 60 * 24 * HOUR, indoorC: 21, outdoorC: 0,
    phase: 'normal', regime: 'occupied', quality: [] }, { now: start + 60 * 24 * HOUR, config });
  assert.deepEqual(checkpoint.episodeArchive, archived);
  assert.ok(checkpoint.episodeArchive[0].samples.length > 0);
});

function equipmentWindow(store, { minutes = 15, routing = () => 0, auxiliary = () => 0, recorder = null } = {}) {
  for (let minute = 0; minute <= minutes; minute++) {
    for (const [signal, value] of [['indoor_temperature', 21], ['outdoor_temperature', 0],
      ['compressor_active', 1], ['dhw_routing', routing(minute)], ['auxiliary_output', auxiliary(minute)],
      ['alarm_active', 0], ['operating_mode', 1]]) {
      const at = start + minute * MINUTE;
      if (recorder) recorder.record({ ...sourceFor(signal), signal, value,
        unit: signal.endsWith('_temperature') ? 'degC' : 'state', sourceTime: at, receivedAt: at,
        quality: [], raw: { usableForControl: true, retained: false } });
      else record(store, signal, value, at);
    }
  }
}

test('recorded context splits a transition window instead of labelling it with the latest phase', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  knownContext(store);
  equipmentWindow(store);
  knownContext(store, start + 10 * MINUTE, { phase: 'reduction', regime: 'away' });
  const sample = committedLearningSample({ store, input: 'mqtt', at: start + 15 * MINUTE, config,
    context: { phase: 'preheat', roomBoostC: 5, regime: 'occupied' } });
  assert.deepEqual(sample.quality, []);
  assert.equal(sample.phase, 'mixed');
  assert.equal(sample.regime, 'mixed');
  assert.deepEqual(sample.inputSegments.map(row => [row.phase, row.regime, row.durationHours]),
    [['normal', 'occupied', 1 / 6], ['reduction', 'away', 1 / 12]]);
  assert.ok(Math.abs(sample.energyKwh - (9.4 / 4.24) / 4) < 1e-12);
});

test('current context never fills an unrecorded past, including a change exactly at window end', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  equipmentWindow(store);
  knownContext(store, start + 15 * MINUTE);
  const sample = committedLearningSample({ store, input: 'mqtt', at: start + 15 * MINUTE, config,
    context: { phase: 'normal', targetC: 21, regime: 'occupied' } });
  assert.deepEqual(sample.quality, ['unavailable-controller-context']);
  assert.equal(sample.phase, null);
  assert.equal(sample.powerKw, null, 'Unknown historical configuration cannot be replaced with current nominal powers');
  assert.equal(sample.indoorC, 21);
});

test('joint routing and activity preserve space/DHW heat and energy across changes', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  knownContext(store);
  equipmentWindow(store, { routing: minute => minute < 10 ? 0 : 1, auxiliary: () => 100 / 3 });
  const sample = committedLearningSample({ store, input: 'mqtt', at: start + 15 * MINUTE, config });
  assert.equal(sample.compressorDuty, 1);
  assert.ok(Math.abs(sample.thermalCompressorDuty - 2 / 3) < 1e-12);
  assert.equal(sample.thermalAuxKw, 2);
  assert.equal(sample.auxRoute, 'mixed');
  assert.equal(sample.auxiliaryRouteKnown, true);
  assert.equal(sample.heating.compressorDuty, sample.thermalCompressorDuty);
  assert.deepEqual(sample.inputSegments.map(row => row.auxRoute), ['space', 'dhw']);
  assert.equal(sample.inputSegments.reduce((sum, row) => sum + row.spaceHeatingAuxKwh, 0), 0.5);
  assert.equal(sample.inputSegments.reduce((sum, row) => sum + row.dhwAuxKwh, 0), 0.25);
  assert.ok(Math.abs(sample.energyKwh - (9.4 / 4.24 + 3) / 4) < 1e-12);
});

test('later unchanged polls cannot alter earlier resolved inputs with long recording intervals', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  knownContext(store);
  const recorder = new Recorder(store, { });
  equipmentWindow(store, { recorder });
  const before = committedLearningSample({ store, input: 'mqtt', at: start + 15 * MINUTE, config });
  assert.deepEqual(before.quality, []);
  assert.equal(before.compressorDuty, 1);
  for (const [signal, value] of [['indoor_temperature', 21], ['outdoor_temperature', 0],
    ['compressor_active', 1], ['dhw_routing', 0], ['auxiliary_output', 0], ['alarm_active', 0], ['operating_mode', 1]]) {
    recorder.record({ ...sourceFor(signal), signal, value,
      unit: signal.endsWith('_temperature') ? 'degC' : 'state', sourceTime: start + 16 * MINUTE,
      receivedAt: start + 16 * MINUTE, quality: [], raw: { usableForControl: true, retained: false } });
  }
  assert.deepEqual(committedLearningSample({ store, input: 'mqtt', at: start + 15 * MINUTE, config }), before);
});

test('a delayed receipt cannot rejuvenate the source timestamp of an earlier held indoor input', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  knownContext(store);
  const recorder = new Recorder(store, { });
  const put = (sourceMinute, receiptMinute) => recorder.record({ ...sourceFor('indoor_temperature'),
    signal: 'indoor_temperature', value: 21, unit: 'degC', sourceTime: start + sourceMinute * MINUTE,
    receivedAt: start + receiptMinute * MINUTE, quality: [], raw: { usableForControl: true, retained: false } });
  put(0, 0);
  const before = committedLearningSample({ store, input: 'mqtt', at: start + 7 * MINUTE, windowMs: 7 * MINUTE, config });
  assert.equal(before.indoorC, 21);
  assert.equal(before.indoorSensors.indoor_temperature.observedAt, start);
  put(5, 10);
  assert.deepEqual(committedLearningSample({ store, input: 'mqtt', at: start + 7 * MINUTE, windowMs: 7 * MINUTE, config }), before);
});

test('coverage prefixes remain stable through failure, repeated failure and recovery', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  knownContext(store);
  const recorder = new Recorder(store, { });
  const signals = [['indoor_temperature', 21], ['outdoor_temperature', 0],
    ['compressor_active', 1], ['dhw_routing', 0], ['auxiliary_output', 0]];
  const prefixes = [];
  for (let minute = 0; minute <= 20; minute++) {
    for (const [signal, value] of signals) {
      const failed = minute >= 6 && minute <= 11;
      recorder.record({ ...sourceFor(signal), signal,
        value: failed ? null : value, unit: signal.endsWith('_temperature') ? 'degC' : 'state',
        sourceTime: failed ? null : start + minute * MINUTE, receivedAt: start + minute * MINUTE,
        quality: failed ? ['acquisition-failed'] : [], raw: { usableForControl: !failed, retained: false } });
    }
    if (minute >= 1 && minute <= 15) prefixes.push({ at: start + minute * MINUTE, windowMs: minute * MINUTE,
      sample: committedLearningSample({ store, input: 'mqtt', at: start + minute * MINUTE, windowMs: minute * MINUTE, config }) });
  }
  for (const prefix of prefixes) assert.deepEqual(committedLearningSample({ store, input: 'mqtt',
    at: prefix.at, windowMs: prefix.windowMs, config }), prefix.sample);
  const failed = prefixes.find(row => row.at === start + 10 * MINUTE).sample;
  assert.equal(failed.indoorC, 21);
  assert.equal(failed.indoorSensors.indoor_temperature.observedAt, start);
  assert.deepEqual(failed.indoorSensors.indoor_temperature.attentionReasons, ['invalid-reading']);
  assert.equal(prefixes.at(-1).sample.indoorC, 21);
  assert.ok(prefixes.at(-1).sample.quality.includes('missing'), 'An earlier outage remains a barrier after recovery');
});

test('configuration epochs update nominal prediction power and replay identically', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  knownContext(store);
  let checkpoint = replayLearningJournal(store, 'mqtt');
  assert.equal(checkpoint.model.energy.compressorKw, 3);
  knownContext(store, start + 10 * MINUTE, {}, { ...config, heatPumpCompressorKw: 6 });
  checkpoint = replayLearningJournal(store, 'mqtt', checkpoint);
  assert.equal(checkpoint.model.energy.compressorKw, 6);
  equipmentWindow(store);
  const sample = committedLearningSample({ store, input: 'mqtt', at: start + 15 * MINUTE, config });
  assert.deepEqual(sample.inputSegments.map(row => row.compressorPowerKw), [9.4 / 4.24, 9.4 / 4.24]);
  assert.ok(Math.abs(sample.energyKwh - (9.4 / 4.24) / 4) < 1e-12);
  assert.deepEqual(replayLearningJournal(store, 'mqtt', null, { rebuild: true }), checkpoint);
});

test('unsupported journal algorithms are rejected by every journal writer without mutation', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  const foreign = { kind: 'sample', at: start, key: `sample:${start}`,
    algorithmVersion: 'invented-unsupported-algorithm', payload: { value: { timestamp: start } } };
  assert.throws(() => store.appendLearningJournal('mqtt', foreign), /Unsupported Home learning journal algorithm/);
  assert.equal(store.learningJournal({ input: 'mqtt' }).length, 0);
  assert.throws(() => store.learningJournal({ input: 'mqtt', algorithmVersion: foreign.algorithmVersion }), /Unsupported Home learning journal algorithm/);
  const checkpoint = store.checkpoint();
  assert.throws(() => store.db.prepare(`INSERT INTO learning_journal_entries(epoch,input,key,kind,at,algorithm_version,payload)
    VALUES('original','mqtt',?,'sample',?,?,?)`).run(foreign.key, start, foreign.algorithmVersion, JSON.stringify(foreign.payload)),
  { code: 'database_algorithm_mismatch' });
  assert.deepEqual(store.checkpoint(), checkpoint);
  assert.equal(store.learningJournal({ input: 'mqtt' }).length, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM journal_pending').get().count, 0);
});

test('unsupported externally inserted journal algorithms are rejected by readers and replay without mutation', t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-corrupt-journal-'));
  const path = join(directory, 'synthetic.sqlite');
  const store = new Store(path);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const raw = new DatabaseSync(path); registerJournalFunctions(raw);
  try {
    raw.prepare(`INSERT INTO learning_journal_entries(epoch,input,key,kind,at,algorithm_version,payload)
      VALUES('original','mqtt','foreign','sample',?,'invented-unsupported-algorithm','{}')`).run(start);
  } finally { raw.close(); }
  const checkpoint = store.checkpoint();
  const before = store.db.prepare('SELECT * FROM learning_journal_entries').all();
  assert.throws(() => store.learningJournal({ input: 'mqtt', algorithmVersion: LEARNING_ALGORITHM }), /Unsupported Home learning journal algorithm/);
  assert.throws(() => replayLearningJournal(store, 'mqtt'), /Unsupported Home learning journal algorithm/);
  assert.equal(store.getState('adaptive:mqtt'), null);
  assert.deepEqual(store.checkpoint(), checkpoint);
  assert.deepEqual(store.db.prepare('SELECT * FROM learning_journal_entries').all(), before);
});

test('an unsupported inactive learning row rejects before writable setup even with an intact checkpoint', t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-obsolete-algorithm-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'synthetic.sqlite');
  const store = new Store(path); store.close();
  // Model a foreign writer without leaving an unsealed capture that would
  // independently fail the checkpoint gate before algorithm admission runs.
  const raw = new DatabaseSync(path); registerJournalFunctions(raw);
  raw.function('journal_capture_enabled', () => 0);
  raw.prepare(`INSERT INTO learning_journal_entries(epoch,input,key,kind,at,algorithm_version,payload)
    VALUES('unselected-epoch','mqtt','unsupported','context',?,'committed-house-v21-bounded-native-demand-projection','{}')`).run(start);
  raw.close();
  const before = readFileSync(path);
  for (const readOnly of [false, true]) {
    assert.throws(() => new Store(path, { readOnly }), { code: 'database_algorithm_mismatch' });
    assert.deepEqual(readFileSync(path), before);
  }
});

test('opening externally altered learning history rejects at the transaction checkpoint before writable setup', t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-foreign-journal-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [index, algorithm] of ['committed-house-v16-observed-input-admission', 'invented-unsupported-algorithm'].entries()) {
    const path = join(directory, `synthetic-${index}.sqlite`);
    const store = new Store(path); store.close();
    const raw = new DatabaseSync(path); registerJournalFunctions(raw);
    raw.prepare(`INSERT INTO learning_journal_entries(epoch,input,key,kind,at,algorithm_version,payload)
      VALUES('unselected-epoch','mqtt','invented-foreign','context',?,?,'{}')`).run(start, algorithm);
    raw.close();
    const before = readFileSync(path);
    for (const readOnly of [false, true]) {
      assert.throws(() => new Store(path, { readOnly }), { code: 'database_journal_invalid' });
      assert.deepEqual(readFileSync(path), before);
    }
  }
});

test('foreign seeds and historical contexts cannot enter the current journal', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  const seed = { version: 1, model: initialAdaptiveModel(), samples: [], algorithmVersion: 'invented-unsupported-algorithm' };
  assert.throws(() => appendLearningRecord(store, 'mqtt', 'context', { timestamp: start }, { config, seed }), /Unsupported Home seed/);
  assert.throws(() => appendLearningRecord(store, 'mqtt', 'context', { timestamp: start,
    historySeed: { model: initialAdaptiveModel(), source: { algorithmVersion: seed.algorithmVersion } } }, { config }), /Unsupported Home historical seed/);
  assert.equal(store.learningJournal({ input: 'mqtt' }).length, 0);
});

test('fresh learning saves the ROOM boost and shared recovery policy for deterministic replay', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  const configuration = { ...config, preheatRoomBoostC: 5, recoveryHoldMinutes: 60,
    floorThermalPriors: { capacityKwhPerC: 2, groundLossKwPerC: 0.01 } };
  const model = initialAdaptiveModel(configuration); model.parameters.fireplaceCPerKg = 0.23;
  appendLearningRecord(store, 'mqtt', 'context', { timestamp: start },
    { config: configuration, seed: { version: 1, samples: [], model } });
  const entry = store.learningJournal({ input: 'mqtt', algorithmVersion: LEARNING_ALGORITHM })[0];
  assert.equal(LEARNING_ALGORITHM, 'committed-house-v25-weather-following-demand');
  assert.equal(entry.payload.configuration.preheatRoomBoostC, 5);
  assert.equal(entry.payload.configuration.recoveryHoldMinutes, 60);
  assert.equal(entry.payload.seed.model.floor.enabled, true);
  const checkpoint = replayLearningJournal(store, 'mqtt');
  assert.equal(checkpoint.model.parameters.fireplaceCPerKg, 0.23);
  assert.deepEqual(replayLearningJournal(store, 'mqtt', null, { rebuild: true }), checkpoint);
});

test('checkpoint digest rejects plausible model/state corruption and rebuilds from immutable entries', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  knownContext(store);
  equipmentWindow(store);
  appendLearningRecord(store, 'mqtt', 'sample', committedLearningSample({ store, input: 'mqtt', at: start + 15 * MINUTE }), { config });
  const original = replayLearningJournal(store, 'mqtt');
  assert.equal(validLearningCheckpoint(original), true);
  for (const corrupt of [checkpoint => { checkpoint.model.parameters.lossPerHour *= 2; },
    checkpoint => { checkpoint.state.reserveC += 1; }, checkpoint => { checkpoint.journalHash = 'invented-wrong-prefix'; },
    checkpoint => { checkpoint.learningConfiguration.heatPumpCompressorKw = 6; }]) {
    const changed = structuredClone(original); corrupt(changed);
    assert.equal(validLearningCheckpoint(changed), false);
    assert.deepEqual(replayLearningJournal(store, 'mqtt', changed), original);
  }
  const engine = new Engine({ store, config: { input: 'mqtt', control: config, settings: {  } },
    clock: () => start + 15 * MINUTE });
  const changed = structuredClone(original); changed.model.parameters.lossPerHour *= 2;
  store.setState('adaptive:mqtt', changed);
  assert.deepEqual(engine.readAdaptive(start + 15 * MINUTE), original);
});

test('lightweight cycle summaries retain missing values and omit full observation payloads', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  store.cycle('mqtt', { id: 'invented-completed-cycle', status: 'completed', startedAt: start, endedAt: start + HOUR,
    assessment: { profitCents: -20, actualCostCents: 40, uncertaintyCents: 10, recoveryErrorCents: 5 },
    actual: { costCents: 40, missingHours: 0, auxiliarySpaceObserved: true }, sourceReview: { unusedForSummary: 'synthetic' } });
  store.cycle('mqtt', { id: 'invented-incomplete-cycle', status: 'incomplete', startedAt: start + 2 * HOUR,
    endedAt: start + 3 * HOUR, incompleteReason: 'synthetic-gap', actual: { costCents: 50, missingHours: 0.5 } });
  const rows = store.cycleSummaries({ input: 'mqtt' });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].profitCents, null);
  assert.equal(rows[0].incompleteReason, 'synthetic-gap');
  assert.equal(rows[0].actualCostCents, 50);
  assert.equal(rows[1].profitCents, -20);
  assert.equal(rows[1].auxiliarySpaceObserved, true);
  assert.ok(rows.every(row => !Object.hasOwn(row, 'observations') && !Object.hasOwn(row, 'payload')));
  assert.equal(store.cycleSummaries({ input: 'mqtt', completedOnly: true }).length, 1);
});

test('recorded native ROOM edits keep the reference, its progress and learned action responses', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  const configuration = { ...config, indoorSensorWeights: { indoor_temperature: 1 } };
  knownContext(store, start, {}, configuration);
  for (let quarter = 1; quarter <= 6; quarter++) appendLearningRecord(store, 'mqtt', 'sample', {
    timestamp: start + quarter * LEARNING_WINDOW_MS, indoorC: 21, outdoorC: 5,
    phase: 'normal', regime: 'occupied', quality: [], heating: null,
  }, { config: configuration });
  const before = replayLearningJournal(store, 'mqtt');
  assert.equal(before.comfortReference.targetC, 21);
  const marker = { timestamp: start + 7 * LEARNING_WINDOW_MS, resetEquipmentResponseAt: start + 7 * LEARNING_WINDOW_MS };
  assert.throws(() => appendLearningRecord(store, 'mqtt', 'context', marker, { config: configuration }),
    /native ROOM edits are not learning input/);
  // A marker recorded by an earlier build stays in the journal and replays without effect.
  const recorded = learningConfiguration(configuration);
  store.appendLearningJournal('mqtt', { kind: 'context', at: marker.timestamp,
    key: `${LEARNING_ALGORITHM}:context:${marker.timestamp}:${learningVersion(marker)}`,
    algorithmVersion: LEARNING_ALGORITHM, configVersion: learningVersion(recorded),
    payload: { value: marker, configuration: recorded } });
  const after = replayLearningJournal(store, 'mqtt', before);
  assert.deepEqual(after.comfortReference, before.comfortReference);
  assert.deepEqual(after.comfortLearning, before.comfortLearning);
  assert.deepEqual(after.samples, before.samples);
  assert.deepEqual(after.model.equipmentResponse, before.model.equipmentResponse);
  assert.deepEqual(after.model.forecastValidation, before.model.forecastValidation);
  assert.equal(Object.hasOwn(after, 'equipmentEpochAt'), false);
  assert.deepEqual(replayLearningJournal(store, 'mqtt', null, { rebuild: true }), after);
});

test('committed change-only cache reads cannot establish comfort, while actual unchanged reports can', t => {
  for (const periodic of [false, true]) {
    const store = new Store(':memory:'); t.after(() => store.close());
    const configuration = { ...config, indoorSensorWeights: { indoor_temperature: 1 } };
    knownContext(store, start, {}, configuration);
    const recorder = new Recorder(store, { clock: () => start });
    for (let minute = 0; minute <= 120; minute += 5) {
      const at = start + minute * MINUTE;
      record(store, 'outdoor_temperature', 5, at);
      if (minute === 0 || periodic) recorder.record({ ...sourceFor('indoor_temperature'), signal: 'indoor_temperature',
        value: 21, unit: 'degC', sourceTime: at, receivedAt: at, quality: [], raw: periodic
          ? { reportIntervalMs: 15 * MINUTE, reportGraceMs: 2 * MINUTE } : {} });
      if (minute > 0 && minute % 15 === 0) appendLearningRecord(store, 'mqtt', 'sample',
        committedLearningSample({ store, input: 'mqtt', at, config: configuration }), { config: configuration });
    }
    const cp = replayLearningJournal(store, 'mqtt');
    if (periodic) {
      assert.equal(cp.comfortReference.targetC, 21);
      assert.equal(cp.comfortReference.evidenceHours, 2);
    } else {
      assert.equal(cp.comfortReference, null);
      assert.equal(cp.comfortLearning.evidenceHours, 0);
      assert.equal(cp.samples.at(-1).indoorC, 21, 'Held readback remains distinct from support for learning');
    }
  }
});


test('old frozen forecasts retain real observations without validating or calibrating the current predictor',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const prior=initialAdaptiveModel(config).energy;
  const value={id:'preserved-frozen-cycle',treatmentKey:'reduction-only-v1',startedAt:start,endedAt:start+8*HOUR,
    complete:true,recoveryComplete:true,energyBasis:'measured',compressorEnergyMeasured:true,
    compressorKwh:12,compressorRunHours:2,recoveryHours:2,recoveryEnergyKwh:6,recoveryAuxKwh:2,
    spaceHeatingAuxKwh:2,auxiliaryObserved:true,auxiliaryRouteKnown:true,
    predictedRecoveryEnergyKwh:1,predictedRecoveryAuxKwh:0,predictedSpaceHeatingAuxKwh:.1,
    predictedEnergyKwh:1,actualEnergyKwh:20,
    forecastValidation:{eligible:true,adjusted:false,basis:'frozen-advance-forecast',temperatureMaeC:.1,
      minimumTemperatureErrorC:.1,energyRelativeError:.1,costRelativeError:.1,reductionHours:1},
    provenance:{forecastAlgorithm:'committed-house-v20-observed-response-and-free-experiments'}};
  appendLearningRecord(store,'providers','episode',value,{config});
  const entry=store.learningJournal({input:'providers'})[0];
  assert.deepEqual(entry.payload.value,value);
  assert.equal(entry.payload.forecastAlgorithm,'committed-house-v20-observed-response-and-free-experiments');
  const cp=replayLearningJournal(store,'providers');
  assert.equal(cp.model.forecastValidation,undefined);
  assert.equal(cp.model.energy.recoveryMultiplier,prior.recoveryMultiplier);
  assert.equal(cp.model.energy.auxiliaryRiskScale,prior.auxiliaryRiskScale);
  assert.ok(cp.model.energy.compressorKw>prior.compressorKw,'Actual metered compressor observations remain useful');
  assert.equal(cp.model.energy.episodes,1);
  assert.deepEqual(replayLearningJournal(store,'providers',null,{rebuild:true}),cp);
});
