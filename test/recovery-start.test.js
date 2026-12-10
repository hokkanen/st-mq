import test from 'node:test';
import assert from 'node:assert/strict';
import { planRecoveryStart, nativeRecoveryDelayHours, recoveryTreatmentKey, RECOVERY_START_POLICY } from '../src/domain/recovery-start.js';

const idle = { roomC: 20, setpointC: 30, supplyC: 25, compressorOn: false, dhwActive: false, hysteresisC: 10, auxHysteresisC: 30 };

test('a recovery start raises ROOM just enough to pass the native start hysteresis', () => {
  // 5 °C shortfall needs 13 °C: ceil(8 / 3) = 3 ROOM degrees, giving 14 °C.
  assert.deepEqual(planRecoveryStart(idle), { action: 'start', roomBoostC: 3, gapC: 5, expectedGapC: 14 });
  assert.equal(planRecoveryStart({ ...idle, supplyC: 21 }).roomBoostC, 2);
  assert.equal(planRecoveryStart({ ...idle, supplyC: 19 }).roomBoostC, 1);
  const { expectedGapC } = planRecoveryStart(idle);
  assert.ok(expectedGapC >= idle.hysteresisC + RECOVERY_START_POLICY.startMarginC);
  assert.ok(expectedGapC <= idle.auxHysteresisC - RECOVERY_START_POLICY.auxMarginC);
});

test('a recovery start is skipped when the compressor needs no help or ROOM cannot rise', () => {
  assert.deepEqual(planRecoveryStart({ ...idle, compressorOn: true }), { action: 'skip', reason: 'compressor-running' });
  assert.equal(planRecoveryStart({ ...idle, setpointC: 40 }).reason, 'native-fast-start');
  assert.equal(planRecoveryStart({ ...idle, roomC: 33 }).reason, 'room-setting-maximum');
  assert.equal(planRecoveryStart({ ...idle, roomMaximumC: 22 }).reason, 'room-setting-maximum');
  assert.equal(planRecoveryStart({ ...idle, auxHysteresisC: 15 }).reason, 'aux-start-risk');
  for (const hysteresis of [{ hysteresisC: null }, { auxHysteresisC: null }, { hysteresisC: 0 }, { auxHysteresisC: 10 }])
    assert.equal(planRecoveryStart({ ...idle, ...hysteresis }).reason, 'native-hysteresis-unknown');
});

test('a recovery start waits for hot water, unknown readings and warm circuit water', () => {
  assert.deepEqual(planRecoveryStart({ ...idle, dhwActive: true, compressorOn: true }), { action: 'wait', reason: 'dhw-active' });
  for (const missing of ['roomC', 'setpointC', 'supplyC', 'compressorOn', 'dhwActive'])
    assert.deepEqual(planRecoveryStart({ ...idle, [missing]: null }), { action: 'wait', reason: 'readback-unavailable' });
  // A still-reduced setpoint reading can only delay, never enlarge, the start.
  assert.equal(planRecoveryStart({ ...idle, setpointC: 10 }).reason, 'supply-near-target');
  assert.equal(planRecoveryStart({ ...idle, supplyC: 31 }).reason, 'supply-near-target');
});

test('without a start the planner waits for the native integral; learned and policy keys stay separate', () => {
  // 30 °C target, room 21 °C, idle supply 25 °C: (100 + 100) / 5 = 40 minutes.
  assert.equal(nativeRecoveryDelayHours({ setpointC: 30, indoorC: 21, integralA1: -100, hysteresisC: 10 }), 40 / 60);
  assert.equal(nativeRecoveryDelayHours({ setpointC: 40, indoorC: 21, integralA1: -100, hysteresisC: 10 }), 0);
  assert.equal(nativeRecoveryDelayHours({ setpointC: 30, indoorC: 21, integralA1: null, hysteresisC: 10 }), null);
  assert.equal(nativeRecoveryDelayHours({ setpointC: 24, indoorC: 21, integralA1: -100, hysteresisC: 10 }), null);
  assert.equal(recoveryTreatmentKey('reduction-only-v1', true), 'reduction-only-v1+recovery-start-v1');
  assert.equal(recoveryTreatmentKey('reduction-only-v1', false), 'reduction-only-v1');
});
