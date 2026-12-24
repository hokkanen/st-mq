import test from 'node:test';
import assert from 'node:assert/strict';
import { economicAdmission, evaluateCycle, evaluateCyclePair, trialCostScenarios } from '../src/control/planner.js';
import { planningElectricalUncertainty } from '../src/domain/heat-pump-performance.js';
import { initialAdaptiveModel } from '../src/control/adaptive-learning.js';

const start = Date.parse('2026-01-01T00:00:00Z');
const schedule = { preheatStart: start, preheatEnd: start + 900000, reductionStart: start + 900000,
  reductionEnd: start + 1800000, roomBoostC: 5, treatmentKey: 'room-boost-v1' };
const args = { schedule, intervals: [{ start, end: start + 900000, outdoorC: 0, solarRadiationWm2: 0, price: 20 }],
  model: initialAdaptiveModel({ heatPumpModelConfirmed: true }), initialState: { indoorC: 21, reserveC: 25.7 }, targetC: 21 };

test('remaining preheat forecast does not add ROOM supply uplift twice', () => {
  const continuing = evaluateCycle({ ...args, equipment: { supplyC: 45, observedPhase: 'preheat', observedRoomBoostC: 5, brineC: 0 } });
  const before = evaluateCycle({ ...args, equipment: { supplyC: 30, observedPhase: 'normal', brineC: 0 } });
  assert.equal(continuing.trajectory[0].sourceEstimate.evaluatedSupplyC, 45);
  assert.equal(continuing.trajectory[0].sourceEstimate.withinPlanningRange, true);
  assert.equal(continuing.costCents, before.costCents);
});

test('native reference removes the currently applied ROOM uplift from its source estimate', () => {
  const normal = evaluateCycle({ ...args, schedule: null,
    equipment: { supplyC: 45, normalSupplyC: 30, observedPhase: 'preheat', observedRoomBoostC: 5, brineC: 0 } });
  assert.equal(normal.trajectory[0].sourceEstimate.evaluatedSupplyC, 30);
});

test('the electricity allowance of a later cycle does not follow the pump state at planning time', () => {
  const performance = { modelConfirmed: true }, planned = { normalSupplyC: 30, maximumSupplyC: 45 };
  const states = { running: { supplyC: 35, brineC: 2, compressorOn: 1 }, stopped: { supplyC: 27, brineC: 5, compressorOn: 0 },
    'stopped for hours': { supplyC: 24, brineC: 14, compressorOn: 0 },
    'heating hot water': { supplyC: 57, brineC: 3, compressorOn: 1, dhwRouting: 1 }, unread: { supplyC: null, brineC: null } };
  const allowance = planningElectricalUncertainty(performance, planned);
  const later = { ...args, config: {}, intervals: [...args.intervals,
    { ...args.intervals[0], start: start + 900000, end: start + 1800000, price: 10 }], schedule: { preheatStart: start, preheatEnd: start, reductionStart: start,
    reductionEnd: start + 900000, roomBoostC: 0, treatmentKey: 'reduction-only-v1' } };
  const admission = equipment => economicAdmission({ args: { ...later, equipment }, schedule: later.schedule,
    ...evaluateCyclePair({ ...later, equipment }) });
  const expected = admission({ ...planned, ...states.running });
  assert.ok(expected.uncertaintyCents > 0);
  for (const [name, state] of Object.entries(states)) {
    const equipment = { ...planned, ...state };
    assert.equal(planningElectricalUncertainty(performance, equipment), allowance, name);
    assert.deepEqual(admission(equipment), expected, name);
    assert.deepEqual(trialCostScenarios({ ...later, equipment }).map(row => row.config.scenarioElectricalScale),
      [1 - allowance, 1, 1 + allowance], name);
  }
});

test('the electricity allowance has no step at a low normal supply and keeps unknown or unsupported supply wide', () => {
  const allowance = normalSupplyC => planningElectricalUncertainty({ modelConfirmed: true }, { normalSupplyC });
  assert.equal(allowance(27), allowance(30));
  assert.ok(allowance(30) > allowance(35), 'extrapolation below the tested range still counts');
  assert.ok(allowance(55) > allowance(50) + 0.2);
  assert.ok(allowance(null) > allowance(30) + 0.2);
  assert.ok(planningElectricalUncertainty({}, { normalSupplyC: 35 }) > allowance(35), 'an unconfirmed model stays less certain');
});
