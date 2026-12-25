import test from 'node:test';
import assert from 'node:assert/strict';
import { dutyCalculation } from '../chart/home-learning-math.js';
import { initialAdaptiveModel, predictEquipmentDuty, ROOM_DEMAND_PER_C } from '../src/control/adaptive-learning.js';

test('the displayed demand formula matches the prediction', () => {
  const model = initialAdaptiveModel(), native = dutyCalculation(model).equations.find(row => row.label === 'Native-demand prior');
  const [, room] = native.expression.match(/([\d.]+) × \(T_ref − T_in\)/);
  assert.equal(Number(room), ROOM_DEMAND_PER_C);
  assert.match(native.legend, new RegExp(`${ROOM_DEMAND_PER_C} of compressor duty`));
  assert.doesNotMatch(native.expression, /T_res/);
  const duty = state => predictEquipmentDuty(model, state, { phase: 'normal', targetC: 21, outdoorC: 0 }).compressorDuty;
  assert.equal(duty({ indoorC: 21, reserveC: 20 }), duty({ indoorC: 21, reserveC: 26 }), 'Stored heat is not a term');
});
