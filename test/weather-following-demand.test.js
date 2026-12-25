import test from 'node:test';
import assert from 'node:assert/strict';
import { initialAdaptiveModel, predictEquipmentDuty, ROOM_DEMAND_PER_C } from '../src/control/adaptive-learning.js';
import { evaluateCycle, evaluateCyclePair, chooseCycle } from '../src/control/planner.js';
import { deliveredHeatLimit } from '../src/control/heating-continuation.js';
import { heatingDemandHistory } from '../src/control/heating-trials.js';
import { initialHomeState } from '../src/domain/home-model.js';
import { planningSupplyC } from '../src/domain/heat-pump-performance.js';
import { indoorTrend } from '../src/app/control-observations.js';
import { heatingExplorerFixture } from './helpers/heating-explorer-fixture.js';

const HOUR = 3_600_000, start = Date.parse('2026-01-01T00:00:00Z');
const close = (actual, expected) => assert(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test('Normal running follows the weather, reacts weakly to the room and ignores modelled stored heat', () => {
  const model = initialAdaptiveModel(), inputs = { phase: 'normal', targetC: 21, outdoorC: 0 };
  const duty = (state, extra) => predictEquipmentDuty(model, state, { ...inputs, ...extra }).compressorDuty;
  const level = duty({ indoorC: 21, reserveC: 21 });
  close(duty({ indoorC: 20, reserveC: 21 }) - level, ROOM_DEMAND_PER_C);
  close(duty({ indoorC: 22, reserveC: 21 }) - level, -ROOM_DEMAND_PER_C);
  assert.equal(duty({ indoorC: 21, reserveC: 15 }), level);
  assert(duty({ indoorC: 21, reserveC: 21 }, { outdoorC: -10 }) - level > .15);
  assert(duty({ indoorC: 21, reserveC: 21 }, { phase: 'preheat', roomBoostC: 5, phaseHours: 1 }) > .99, 'A raised ROOM setting keeps the compressor running');
});

test('a cooler house drifts back over days while a reduction is still repaid', () => {
  const model = initialAdaptiveModel(), intervals = Array.from({ length: 192 }, (_, i) => ({ start: start + i * HOUR / 4,
    end: start + (i + 1) * HOUR / 4, outdoorC: 0, solarRadiationWm2: 0, price: 5 }));
  const base = { model, targetC: 21, intervals, config: {}, equipment: { h66Available: true, nativeAuxAllowed: true } };
  const level = initialHomeState(model, 21, 0), shortage = .3;
  const pair = evaluateCyclePair({ ...base, initialState: { ...level, indoorC: 21 - shortage, reserveC: level.reserveC - shortage },
    schedule: { preheatStart: start, preheatEnd: start, reductionStart: start, reductionEnd: start + 4 * HOUR, roomBoostC: 0, treatmentKey: 'reduction-only-v1' } });
  const normal = pair.referencePrediction.trajectory.findLast(point => point.at <= start + 24 * HOUR).indoorC;
  assert(normal > 20.7 && normal < 20.95, `A day later part of the shortage remains: ${normal}`);
  const { prediction, referencePrediction } = pair;
  assert(Number.isFinite(prediction.recoveredAt) && prediction.recoveredAt < start + 40 * HOUR, 'The reduction itself is repaid');
  assert(Math.abs(prediction.electricityKwh - referencePrediction.electricityKwh) < .05 * referencePrediction.electricityKwh);
});

test('the recovery trend needs measurements at least half an hour apart', () => {
  const sample = (minutes, indoorC, extra = {}) => ({ timestamp: start - minutes * 60_000, indoorC, ...extra });
  const now = { indoorC: 20.8 };
  close(indoorTrend([sample(45, 21), sample(15, 20.9), sample(1, 21)], now, start), -.2 / .75);
  assert.equal(indoorTrend([sample(15, 21), sample(1, 21)], now, start), null, 'A sensor step within minutes is not a trend');
  assert.equal(indoorTrend([sample(120, 21)], now, start), null);
  assert.equal(indoorTrend([sample(45, 21)], now, start, start - 30 * 60_000), null, 'Changed sensor weights start a new trend');
  assert.equal(indoorTrend([sample(45, 21)], { ...now, indoorEstimated: true }, start), null);
  close(indoorTrend([sample(60, 21), sample(45, 21.4, { indoorEstimated: true })], now, start), -.2);
  close(indoorTrend([{ ...sample(60, 21), timestamp: new Date(start - HOUR).toISOString() }], now, start), -.2);
});

test('the supply forecast starts from the water temperature recorded while the compressor runs', () => {
  const samples = Array.from({ length: 16 }, (_, i) => ({ timestamp: start - (15 - i) * HOUR / 4, indoorC: 21,
    inputSegments: [{ start: start - (16 - i) * HOUR / 4, end: start - (15 - i) * HOUR / 4,
      phase: 'normal', auxRoute: 'space', quality: [], outdoorC: 0, compressorDuty: i % 2, supplyC: i % 2 ? 37 : 28 }] }));
  const history = heatingDemandHistory(samples, start);
  assert.equal(history.runningSupplyC, 37, 'Cooling water between runs does not count');
  const equipment = { normalSupplyC: 32, heatingDemand: history };
  assert.equal(planningSupplyC(equipment), 37);
  assert.equal(planningSupplyC(equipment, 1), 37);
  assert.equal(planningSupplyC(equipment, 5), 47);
  assert.equal(planningSupplyC({ ...equipment, maximumSupplyC: 35 }), 35);
  assert.equal(planningSupplyC({ normalSupplyC: 32 }), 32);
});

test('a cool house still uses a shorter reduction when every long one could exceed the limit', () => {
  const input = heatingExplorerFixture({ hours: 24, maxDropC: .5, maxReductionHours: 8, outdoorC: 0 });
  const plans = [0, .25, .35, .8].map(shortage => {
    const args = structuredClone(input);
    args.settings.savingsStrategy = 'savings';
    args.settings.comfort.targetC = args.observations.indoor.value + shortage;
    if (args.checkpoint.baselineC !== null) args.checkpoint.baselineC = args.settings.comfort.targetC;
    const { plan } = chooseCycle(args);
    return plan ? (plan.schedule.reductionEnd - plan.schedule.reductionStart) / HOUR : 0;
  });
  assert(plans[0] >= plans[1] && plans[1] >= plans[2] && plans[2] > 0, JSON.stringify(plans));
  assert(plans[2] < plans[0], JSON.stringify(plans));
  assert.equal(plans[3], 0, 'Beyond the limit there is no reduction');
});

test('an Away cycle must let ordinary heating restore the limit by a return after the known prices', () => {
  const model = initialAdaptiveModel(), level = initialHomeState(model, 21, -5), days = 24 * HOUR;
  const intervals = Array.from({ length: 96 }, (_, i) => ({ start: start + i * HOUR / 4,
    end: start + (i + 1) * HOUR / 4, outdoorC: -5, solarRadiationWm2: 0, price: 5 }));
  const cycle = (returnAt, { hours = 20, shortage = 0, mode = 'away' } = {}) => ({ model, targetC: 21, maxDropC: .5, maxRiseC: 1,
    now: start, intervals, config: {}, equipment: { h66Available: true, nativeAuxAllowed: true }, occupancy: { mode, returnAt },
    initialState: { ...level, indoorC: 21 - shortage, reserveC: level.reserveC - shortage },
    schedule: { preheatStart: start, preheatEnd: start, reductionStart: start, reductionEnd: start + hours * HOUR,
      roomBoostC: 0, treatmentKey: 'reduction-only-v1' } });
  const soon = evaluateCycle(cycle(start + 1.25 * days)), later = evaluateCycle(cycle(start + 9 * days));
  assert(soon.endState.indoorC < 20.5, 'The reduction leaves the house below the limit');
  assert.equal(soon.severe, true);
  assert.deepEqual(soon.violations.map(({ code, at }) => [code, at]), [['indoor-drop-limit', start + 1.25 * days]]);
  assert(soon.returnIndoorC < 20.5);
  const middle = evaluateCycle(cycle(start + 2 * days));
  assert(middle.returnIndoorC > soon.returnIndoorC && middle.severe, 'Ordinary heating restores it only slowly');
  assert(!Object.hasOwn(evaluateCycle(cycle(null)), 'returnIndoorC'));
  assert.equal(later.severe, false, 'More days of ordinary heating restore the limit');
  assert(later.returnIndoorC >= 20.5);
  assert.equal(later.costCents, soon.costCents, 'The return changes the limit, not the estimated cost');
  assert.equal(evaluateCycle(cycle(null)).severe, false, 'Without a declared return there is no occupied limit to restore');
  const short = evaluateCycle(cycle(start + 1.25 * days, { hours: 1 }));
  assert.equal(short.severe, false); assert.equal(short.returnIndoorC, short.endState.indoorC);
  // A house already too cold for the return gets no further reduction.
  assert.equal(evaluateCycle(cycle(start + 1.25 * days, { hours: 1, shortage: 3 })).severe, true);
  // A running reduction ends on the same forecast.
  const { schedule, ...running } = cycle(start + 1.25 * days, { shortage: 3 });
  assert.equal(deliveredHeatLimit(running, schedule).cold, true);
  const { schedule: long, ...early } = cycle(start + 9 * days, { shortage: 1 });
  assert.equal(deliveredHeatLimit(early, long).cold, false);
});
