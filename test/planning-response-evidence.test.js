import test from 'node:test';
import assert from 'node:assert/strict';
import { initialAdaptiveModel } from '../src/control/adaptive-learning.js';
import { evaluateCyclePair, planningResponse, planningResponseRatio } from '../src/control/planner.js';

const HOUR = 3_600_000, now = Date.parse('2026-02-01T08:00:00Z');
const estimate = (treatmentKey, ratio, trainingEpisodes) => ({ ratio, treatmentKey, trainingEpisodes,
  basis: 'episode-weighted ratio to normal-demand prior' });

function modelWith(treatments, phases = {}) {
  const model = initialAdaptiveModel({ heatPumpModelConfirmed: true });
  model.equipmentResponse = { treatments, phases, validation: null };
  return model;
}

test('a treatment response from fewer than the minimum episodes does not drive plan simulation', () => {
  const model = modelWith({
    reduction: { 'reduction-only-v1': estimate('reduction-only-v1', 0.2, 9) },
    recovery: { 'reduction-only-v1': estimate('reduction-only-v1', 1.4, 12),
      'room-boost-floor-v1': estimate('room-boost-floor-v1', 0, 1) },
    preheat: {} });
  // Enough evidence: the treatment's own estimate stays in use.
  assert.equal(planningResponseRatio(model, 'recovery', 'reduction-only-v1'), null);
  assert.equal(planningResponseRatio(model, 'reduction', 'reduction-only-v1'), null);
  // One episode: recovery uses the same native settings after any treatment, so the
  // best-evidenced recovery estimate stands in for the unsupported zero response.
  assert.equal(planningResponseRatio(model, 'recovery', 'room-boost-floor-v1'), 1.4);
  assert.equal(planningResponseRatio(model, 'reduction', 'room-boost-floor-v1'), 0.2);
  // Preheat is treatment-specific; without evidence the initial prior applies.
  assert.equal(planningResponseRatio(model, 'preheat', 'room-boost-floor-v1'), 1);
  assert.equal(planningResponseRatio(model, 'normal', 'room-boost-floor-v1'), null);
});

test('without any evidenced estimate for a phase the initial prior applies', () => {
  const model = modelWith({ recovery: { 'room-boost-floor-v1': estimate('room-boost-floor-v1', 0, 2) } },
    { reduction: estimate('room-boost-floor-v1', 0, 1) });
  assert.equal(planningResponseRatio(model, 'recovery', 'room-boost-floor-v1'), 1);
  assert.equal(planningResponseRatio(model, 'reduction', 'room-boost-floor-v1'),
    model.initialModel?.reductionRatio ?? 0.25);
});

test('recovery after a preheat is not simulated as idle from a single zero-response episode', () => {
  const intervals = Array.from({ length: 96 }, (_, i) => ({ start: now + i * HOUR / 4,
    end: now + (i + 1) * HOUR / 4, outdoorC: 0, solarRadiationWm2: 0, price: 10 }));
  const common = { intervals, initialState: { indoorC: 21, reserveC: 23, slabC: 21.3 },
    targetC: 21, maxDropC: 2, maxRiseC: 2, occupancy: { mode: 'occupied' },
    config: { learningTrials: false, maxReductionHours: 8, maxPreheatHours: 2 },
    equipment: { supplyC: 35, brineC: 0, nativeAuxAllowed: false, h66Available: true,
      preheatAvailable: true, compressorOn: 0, dhwRouting: 0 } };
  const recoveryEnergy = (model, schedule) => evaluateCyclePair({ ...common, model, schedule }).prediction.recoveryEnergyKwh;
  const plain = { preheatStart: now + HOUR, preheatEnd: now + HOUR, reductionStart: now + HOUR,
    reductionEnd: now + 7 * HOUR, roomBoostC: 0, treatmentKey: 'reduction-only-v1' };
  const boosted = { ...plain, preheatStart: now + 0.75 * HOUR, roomBoostC: 2, treatmentKey: 'room-boost-v1' };
  const evidenced = modelWith({ recovery: { 'reduction-only-v1': estimate('reduction-only-v1', 1.4, 12),
    'room-boost-v1': estimate('room-boost-v1', 0, 1) } });
  assert.ok(recoveryEnergy(evidenced, plain) > 0.5);
  // The single zero episode would otherwise remove recovery heating entirely.
  assert.ok(recoveryEnergy(evidenced, boosted) > 0.5);
  const unsupported = modelWith({ recovery: { 'room-boost-v1': estimate('room-boost-v1', 0, 1) } });
  assert.ok(recoveryEnergy(unsupported, boosted) > 0.5, 'The initial recovery prior applies');
});

test('recovery repays withheld heat instead of storing extra heat for later prices', () => {
  // Cheap now, expensive later: any unrequested recovery storage would look valuable.
  const intervals = Array.from({ length: 96 }, (_, i) => ({ start: now + i * HOUR / 4,
    end: now + (i + 1) * HOUR / 4, outdoorC: 0, solarRadiationWm2: 0, price: i < 16 ? 5 : 40 }));
  const common = { intervals, initialState: { indoorC: 21, reserveC: 23, slabC: 21.3 },
    targetC: 21, maxDropC: 2, maxRiseC: 2, occupancy: { mode: 'occupied' },
    config: { learningTrials: false, maxReductionHours: 8, recoveryHoldMinutes: 60 },
    equipment: { supplyC: 35, brineC: 0, nativeAuxAllowed: false, h66Available: true,
      preheatAvailable: true, compressorOn: 0, dhwRouting: 0 } };
  // A response learned against an underestimated Normal demand: far above Normal.
  const model = modelWith({ reduction: { 'reduction-only-v1': estimate('reduction-only-v1', 0.05, 9) },
    recovery: { 'reduction-only-v1': estimate('reduction-only-v1', 13, 12) } });
  const cycle = minutes => ({ preheatStart: now, preheatEnd: now, reductionStart: now,
    reductionEnd: now + minutes * 60_000, roomBoostC: 0, treatmentKey: 'reduction-only-v1' });
  const evaluate = minutes => evaluateCyclePair({ ...common, model, schedule: cycle(minutes), captureTrajectory: true });
  const benefit = pair => pair.referencePrediction.costCents - pair.prediction.costCents;
  // No reduction, no withheld heat: the recovery hold is plain Normal operation.
  const none = evaluate(0);
  assert.ok(Math.abs(benefit(none)) < 1e-6, `zero-length cycle benefit ${benefit(none)}`);
  // A real reduction is repaid: recovery runs harder than Normal, but never
  // delivers more extra heat than the reduction withheld.
  const real = evaluate(120), plan = real.prediction.trajectory, normal = real.referencePrediction.trajectory;
  const heat = step => step.compressorDuty * step.sourceEstimate.heatKw + step.auxiliaryKw;
  // Afterwards Normal operation follows the room from its own state; that is
  // ordinary demand, not recovery heat.
  const recoveryEnd = plan.findLastIndex(step => step.phase === 'recovery');
  let withheld = 0, lowest = 0;
  for (let i = 0; i <= recoveryEnd; i++) {
    withheld += (heat(normal[i]) - heat(plan[i])) * plan[i].durationHours;
    lowest = Math.min(lowest, withheld);
  }
  assert.ok(recoveryEnd > 0 && Math.abs(withheld) < 1e-6, `recovery left ${withheld} kWh unrepaid`);
  assert.ok(plan.some((step, i) => step.phase === 'recovery' && step.compressorDuty > normal[i].compressorDuty + 0.01));
  assert.ok(lowest > -1e-6, `recovery stored ${-lowest} kWh beyond the withheld heat`);
});

test('immediate-start recoveries never borrow a response that contains the integral wait', () => {
  const span = { minDurationHours: .5, maxDurationHours: 1 };
  const model = modelWith({ recovery: {
    'reduction-only-v1': { ...estimate('reduction-only-v1', 0.1, 6), ...span },
    'reduction-only-v1+recovery-start-v1': estimate('reduction-only-v1+recovery-start-v1', 1.4, 2) } });
  // Too few start-policy episodes: the initial prior, not the waiting response.
  assert.deepEqual(planningResponse(model, 'recovery', 'reduction-only-v1+recovery-start-v1'), { ratio: 1, evidenceHours: null });
  // A waiting recovery after another treatment may borrow the waiting response and its span.
  assert.deepEqual(planningResponse(model, 'recovery', 'room-boost-floor-v1'), { ratio: 0.1, evidenceHours: 1 });
  assert.deepEqual(planningResponse(model, 'recovery', 'reduction-only-v1'), { ratio: null, evidenceHours: 1 });
});

test('a low response learned from the start of recovery does not hold the whole forecast below Normal', () => {
  const intervals = Array.from({ length: 4 * 36 }, (_, i) => ({ start: now + i * HOUR / 4,
    end: now + (i + 1) * HOUR / 4, outdoorC: 0, solarRadiationWm2: 0, price: 10 }));
  const common = { intervals, initialState: { indoorC: 21, reserveC: 23, slabC: 21.3 },
    targetC: 21, maxDropC: 1, maxRiseC: 2, occupancy: { mode: 'occupied' },
    config: { learningTrials: false, maxReductionHours: 8, recoveryHoldMinutes: 60 },
    equipment: { supplyC: 35, brineC: 0, nativeAuxAllowed: true, h66Available: true,
      recoveryStartAvailable: true, compressorOn: 0, dhwRouting: 0,
      indoorEstimated: true, indoorUncertaintyC: .08, indoorUncertaintyGrowthCPerHour: .005 } };
  // Recovery episodes lasted at most an hour, mostly waiting for the native start.
  const span = { minDurationHours: .5, maxDurationHours: 1 };
  const model = modelWith({ reduction: { 'reduction-only-v1': { ...estimate('reduction-only-v1', 0.01, 7), ...span } },
    recovery: { 'reduction-only-v1': { ...estimate('reduction-only-v1', 0.1, 6), ...span },
      'reduction-only-v1+recovery-start-v1': estimate('reduction-only-v1+recovery-start-v1', 1.4, 2) } });
  const schedule = { preheatStart: now, preheatEnd: now, reductionStart: now, reductionEnd: now + 4 * HOUR,
    roomBoostC: 0, treatmentKey: 'reduction-only-v1' };
  for (const recoveryStartAvailable of [true, false]) {
    const { prediction, referencePrediction } = evaluateCyclePair({ ...common, model, schedule,
      equipment: { ...common.equipment, recoveryStartAvailable } });
    assert.ok(prediction.recoveredAt !== null && prediction.recoveredAt < now + 16 * HOUR,
      `recovery with start=${recoveryStartAvailable} never completed`);
    assert.ok(Math.abs(prediction.endState.indoorC - referencePrediction.endState.indoorC) < 0.05);
    assert.ok(prediction.auxiliaryKwh < 10, `unsettled recovery accrued ${prediction.auxiliaryKwh} kWh of auxiliary heat`);
    assert.ok(prediction.electricityKwh < referencePrediction.electricityKwh + 10,
      'a recovered cycle cannot need far more electricity than Normal');
  }
});
