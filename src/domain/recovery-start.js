// Immediate recovery start ("start kick").
//
// After a long reduction the native degree-minute integral sits at its upper
// cap, and the supply water has cooled towards room temperature. When the
// normal supply target returns, the shortfall is often below the native start
// hysteresis, so the compressor waits until the integral travels to its start
// level. A brief ROOM increase widens the shortfall past the hysteresis; the
// native fast-start rule then starts the compressor at once. ROOM returns to
// its normal value as soon as the compressor runs for space heating.
const MINUTE = 60_000;
const finite = Number.isFinite;

export const RECOVERY_START_POLICY = Object.freeze({
  // Native heating curve: supply target change per ROOM degree.
  supplyPerRoomC: 3,
  // Requested shortfall above the start hysteresis (readings are whole degrees).
  startMarginC: 3,
  // The resulting shortfall stays this far below the AUX hysteresis.
  auxMarginC: 5,
  maxRoomBoostC: 5,
  // A start may begin this long after recovery begins.
  windowMs: 20 * MINUTE,
  // ROOM returns once the compressor runs for space heating, or after this.
  holdMs: 15 * MINUTE,
  // The native override expires this much later even if the controller stops.
  expiryGraceMs: 5 * MINUTE,
  // Planning fallback without a start: idle supply water above the room
  // average after a reduction, and the integral's observed upper cap.
  idleSupplyAboveIndoorC: 4,
  integralCap: 100,
});

/** Recovery responses learned under the start policy are kept apart from
 * recoveries that waited for the native integral. */
export const RECOVERY_START_TREATMENT_SUFFIX = '+recovery-start-v1';
export const recoveryTreatmentKey = (treatmentKey, startPolicy) =>
  startPolicy ? `${treatmentKey}${RECOVERY_START_TREATMENT_SUFFIX}` : treatmentKey;

/**
 * Decide the start for current native readings. `start` gives the ROOM
 * increase; `wait` retries on a later reading within the window; `skip`
 * ends the attempt for this recovery. Unknown readings never start.
 */
export function planRecoveryStart({ roomC, setpointC, supplyC, compressorOn, dhwActive,
  hysteresisC, auxHysteresisC, roomMaximumC = 35, policy = RECOVERY_START_POLICY } = {}) {
  if (!finite(hysteresisC) || hysteresisC <= 0 || !finite(auxHysteresisC) || auxHysteresisC <= hysteresisC)
    return { action: 'skip', reason: 'native-hysteresis-unknown' };
  if (dhwActive === true) return { action: 'wait', reason: 'dhw-active' };
  if (compressorOn === true) return { action: 'skip', reason: 'compressor-running' };
  if (compressorOn !== false || dhwActive !== false || !finite(roomC) || !finite(setpointC) || !finite(supplyC))
    return { action: 'wait', reason: 'readback-unavailable' };
  const gapC = setpointC - supplyC, requiredC = hysteresisC + policy.startMarginC;
  if (gapC >= requiredC) return { action: 'skip', reason: 'native-fast-start', gapC };
  const roomBoostC = Math.max(1, Math.ceil((requiredC - gapC) / policy.supplyPerRoomC));
  // Warm circuit water: the compressor is not needed yet; retry as it cools.
  if (gapC <= 0 || roomBoostC > policy.maxRoomBoostC) return { action: 'wait', reason: 'supply-near-target', gapC };
  if (roomC + roomBoostC > roomMaximumC) return { action: 'skip', reason: 'room-setting-maximum', gapC };
  const expectedGapC = gapC + roomBoostC * policy.supplyPerRoomC;
  if (expectedGapC > auxHysteresisC - policy.auxMarginC) return { action: 'skip', reason: 'aux-start-risk', gapC };
  return { action: 'start', roomBoostC, gapC, expectedGapC };
}

/**
 * Planning fallback when no start is possible: hours the native integral
 * needs to travel from its cap to the compressor start level. Zero when the
 * supply shortfall already exceeds the start hysteresis; null when unknown.
 */
export function nativeRecoveryDelayHours({ setpointC, indoorC, integralA1, hysteresisC, policy = RECOVERY_START_POLICY } = {}) {
  if (!finite(setpointC) || !finite(indoorC) || !finite(integralA1) || !finite(hysteresisC)) return null;
  const gapC = setpointC - (indoorC + policy.idleSupplyAboveIndoorC);
  if (gapC >= hysteresisC) return 0;
  if (gapC <= 0) return null;
  return Math.max(0, policy.integralCap - integralA1) / gapC / 60;
}
