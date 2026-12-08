import test from 'node:test';
import assert from 'node:assert/strict';
import { initialAdaptiveModel, predictThermalStep, fitAdaptiveModel, evaluateThermalModel, updateAdaptiveLearning,
  restoreAdaptiveCheckpoint } from '../src/control/adaptive-learning.js';

const HOUR = 3_600_000, start = Date.parse('2026-01-01T00:00:00Z');
const WINDOW = 1536;

/** Synthetic regulated house sampled every 15 minutes with 0.1 °C sensor resolution.
 * Its true loss and heating response are both half the starting estimates. */
function regulatedHouse({ gain = 1.5, unmeasuredWm2 = 0, days = 16 } = {}) {
  const model = initialAdaptiveModel(), truth = structuredClone(model);
  truth.parameters.lossPerHour *= 0.5;
  truth.parameters.hydronicCPerKwh *= 0.5;
  let state = { indoorC: 21, reserveC: 21 };
  const samples = [];
  for (let i = 0; i <= days * 96; i++) {
    const at = start + i * HOUR / 4, from = at - HOUR / 4;
    const outdoorC = 2 + 6 * Math.sin(i / 170) + 3 * Math.sin(i / 23);
    // A thermostat-like duty with an independent slow schedule, so heat input and loss vary separately.
    const duty = Math.min(1, Math.max(0, 0.25 + gain * (21 - state.indoorC) + 0.15 * Math.sin(i / 37)));
    const inputs = { outdoorC, solarRadiationWm2: 0, compressorDuty: duty, auxKw: 0, fireplaceKgPerHour: 0, fireplaceKnown: true };
    // Unmeasured steady heat (for example appliances) reaches only the true house.
    if (i) state = predictThermalStep(truth, state, { ...inputs, solarRadiationWm2: unmeasuredWm2 }, 0.25);
    samples.push({ timestamp: at, indoorC: Math.round(state.indoorC * 10) / 10, ...inputs, phase: 'normal',
      regime: 'occupied', quality: [], windowStart: from, inputSegments: [{ ...inputs, start: from, end: at,
        phase: 'normal', thermalCompressorDuty: duty, thermalAuxKw: 0, regime: 'occupied', quality: [] }] });
  }
  return { model, samples, cp: { model, samples: samples.slice(-WINDOW), baselineC: 21, episodeArchive: [] } };
}

/** Refit once a day over a rolling retained window, as live learning does. */
function learnDaily(samples, model, firstDay = 16) {
  const history = [];
  for (let end = firstDay * 96; end <= samples.length; end += 96) {
    const result = fitAdaptiveModel({ model, samples: samples.slice(Math.max(0, end - WINDOW), end), baselineC: 21, episodeArchive: [] });
    if (result.accepted) model = result.model;
    history.push({ result, model });
  }
  return history;
}
const ratio = (model, start, name) => model.parameters[name] / start.parameters[name];

test('joint fitting recovers correlated house loss and heating response', () => {
  const { model, cp } = regulatedHouse();
  const result = fitAdaptiveModel(cp);
  assert.equal(result.accepted, true, result.reason);
  // Without sunshine, the solar coefficient is not informed and is not reported as fitted.
  assert.deepEqual(result.model.validation.fittedParameters, ['lossPerHour', 'hydronicCPerKwh']);
  // Both move together towards the true halves from one window; a one-coefficient search stalls near the start.
  for (const name of ['lossPerHour', 'hydronicCPerKwh'])
    assert.ok(Math.abs(ratio(result.model, model, name) - 0.5) < 0.06, `${name} ratio ${ratio(result.model, model, name)}`);
  assert.ok(result.model.validation.maeC < result.model.validation.previousMaeC / 2);
});

test('cumulative updates converge as observations accumulate and keep uncertainty honest', () => {
  const { model, samples } = regulatedHouse({ days: 40 });
  const history = learnDaily(samples, model);
  assert.ok(history.every(step => step.result.accepted), history.map(step => step.result.reason).join());
  const final = history.at(-1).model;
  for (const name of ['lossPerHour', 'hydronicCPerKwh'])
    assert.ok(Math.abs(ratio(final, model, name) - 0.5) < 0.03, `${name} ratio ${ratio(final, model, name)}`);
  // Each update adds evidence: the posterior spread narrows and identifies both house terms.
  const spread = step => step.model.validation.parameterEvidence.lossPerHour.relativeSd;
  // Information grows with the data, so the spread narrows roughly with its square root.
  assert.ok(spread(history.at(-1)) < spread(history[0]) * 0.7);
  for (const name of ['lossPerHour', 'hydronicCPerKwh'])
    assert.equal(final.validation.parameterEvidence[name].status, 'identified');
  // Without sunshine the solar coefficient keeps its starting value and uncertainty.
  assert.equal(final.parameters.solarCPerHourPerKwM2, model.parameters.solarCPerHourPerKwM2);
  assert.equal(final.validation.parameterEvidence.solarCPerHourPerKwM2.status, 'accumulating');
  assert.equal(final.posterior.updates, history.length);
});

test('observations already in the posterior are never learned twice', () => {
  const { cp } = regulatedHouse();
  const first = fitAdaptiveModel(cp);
  assert.equal(first.accepted, true, first.reason);
  const repeated = fitAdaptiveModel({ ...cp, model: first.model });
  assert.equal(repeated.accepted, false);
  assert.equal(repeated.reason, 'no-new-training-observations');
});

test('evidence from long ago fades towards the starting uncertainty', () => {
  const { cp, samples } = regulatedHouse({ days: 30 });
  const early = fitAdaptiveModel({ ...cp, samples: samples.slice(0, WINDOW) });
  assert.equal(early.accepted, true, early.reason);
  const later = samples.slice(-WINDOW), shift = (rows, ms) => rows.map(sample => ({ ...sample,
    timestamp: sample.timestamp + ms, windowStart: sample.windowStart + ms,
    inputSegments: sample.inputSegments.map(segment => ({ ...segment, start: segment.start + ms, end: segment.end + ms })) }));
  // The same later observations, arriving soon after or a year after the early update.
  const soon = fitAdaptiveModel({ ...cp, model: early.model, samples: later });
  const yearLater = fitAdaptiveModel({ ...cp, model: early.model, samples: shift(later, 365 * 24 * HOUR) });
  assert.equal(soon.accepted, true, soon.reason);
  assert.equal(yearLater.accepted, true, yearLater.reason);
  const carried = early.model.posterior.information[0][0] - early.model.posterior.priorInformation[0][0];
  const lost = soon.model.posterior.information[0][0] - yearLater.model.posterior.information[0][0];
  // Most of the early observation information has faded after a year; little fades in a few weeks.
  assert.ok(lost > carried * 0.7, `lost ${lost} of carried ${carried}`);
});

test('a fit that improves on the model in use is accepted where holding the temperature predicts better', () => {
  const { cp } = regulatedHouse({ gain: 8, unmeasuredWm2: 60 });
  const result = fitAdaptiveModel(cp);
  assert.equal(result.accepted, true, result.reason);
  const validation = result.model.validation;
  // Holding the starting temperature wins in a tightly held house with unmeasured heat, yet it
  // cannot plan a reduction; the fit is judged against the model planning would otherwise keep.
  assert.ok(validation.maeC > validation.persistenceMaeC * 0.95 + 0.03);
  assert.ok(validation.maeC < validation.previousMaeC);
  assert.ok(validation.maeC <= 0.35 && validation.maxErrorC <= 0.75);
});

test('the chosen stored-heat start is replayed, so fitted predictions stay continuous in the coefficients', () => {
  const { model, samples } = regulatedHouse();
  const options = { targetC: 21, rollout: false, forecastHours: 6, requireWarmup: true };
  const free = evaluateThermalModel(model, samples, options);
  assert.ok(free.initialChoices.length > 0);
  assert.deepEqual(evaluateThermalModel(model, samples, { ...options, initialChoices: free.initialChoices }).predictions
    .map(row => row.predictedC), free.predictions.map(row => row.predictedC));
  // A tiny coefficient change with the same starts moves every prediction only slightly:
  // a discrete switch between starts can no longer masquerade as a steep coefficient effect.
  const nudged = structuredClone(model); nudged.parameters.lossPerHour *= 1 + 1e-6;
  const replayed = evaluateThermalModel(nudged, samples, { ...options, initialChoices: free.initialChoices });
  assert.equal(replayed.predictions.length, free.predictions.length);
  const largest = Math.max(...replayed.predictions.map((row, i) => Math.abs(row.predictedC - free.predictions[i].predictedC)));
  assert.ok(largest < 1e-4, `largest change ${largest}`);
});

test('a checkpoint update shares recorded samples but never mutates the checkpoint it was given', () => {
  const { samples } = regulatedHouse({ days: 2 });
  let cp = restoreAdaptiveCheckpoint(null);
  for (const sample of samples.slice(0, 100)) cp = updateAdaptiveLearning(cp, sample, { now: sample.timestamp });
  cp.episodeArchive = [{ id: 'invented-archived-cycle', startedAt: samples[90].timestamp, endedAt: samples[99].timestamp,
    phases: ['reduction'], treatmentKey: 'reduction-only-v1', responseOnly: true, observationTailUntil: samples[110].timestamp,
    samples: cp.samples.slice(-4) }];
  const before = JSON.stringify(cp), archived = cp.episodeArchive[0].samples.length, retained = cp.samples.length;
  const next = updateAdaptiveLearning(cp, samples[100], { now: samples[100].timestamp });
  assert.equal(JSON.stringify(cp), before);
  assert.equal(cp.samples.length, retained);
  assert.equal(cp.episodeArchive[0].samples.length, archived);
  assert.equal(next.samples.length, retained + 1);
  assert.equal(next.episodeArchive[0].samples.length, archived + 1, 'The archived cycle still receives its observation tail');
  assert.equal(next.samples[0], cp.samples[0], 'Unchanged recorded samples are shared, not copied');
});
