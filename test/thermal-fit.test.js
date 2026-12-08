import test from 'node:test';
import assert from 'node:assert/strict';
import { initialAdaptiveModel, predictThermalStep, fitAdaptiveModel } from '../src/control/adaptive-learning.js';

const HOUR = 3_600_000, start = Date.parse('2026-01-01T00:00:00Z');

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
  return { model, cp: { model, samples, baselineC: 21, episodeArchive: [] } };
}

test('joint fitting recovers correlated house loss and heating response', () => {
  const { model, cp } = regulatedHouse();
  const result = fitAdaptiveModel(cp);
  assert.equal(result.accepted, true, result.reason);
  assert.deepEqual(result.model.validation.fittedParameters, ['lossPerHour', 'hydronicCPerKwh']);
  // Both move together to the true halves; a one-coefficient search stalls near the start.
  for (const name of ['lossPerHour', 'hydronicCPerKwh'])
    assert.ok(Math.abs(result.model.parameters[name] / model.parameters[name] - 0.5) < 0.03,
      `${name} ratio ${result.model.parameters[name] / model.parameters[name]}`);
  assert.ok(result.model.validation.maeC < result.model.validation.previousMaeC / 2);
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
