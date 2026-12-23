import { advanceCycleEvaluation, preheatLeaseOwner, settledAgainst, trialCostScenarios } from '../control/planner.js';
import { predictThermalStep, fireplaceEvidenceReady, advanceThermalBounds, MAX_THERMAL_INPUT_GAP_MS } from '../control/adaptive-learning.js';
import { cycleTotal, recordedCycleSaving } from '../control/cycle-total.js';
import { initialTemperatureCoverage, advanceTemperatureCoverage, temperatureCoverageUsable } from '../domain/temperature-coverage.js';
import { fireplaceRate, fireplaceOnset, fireplaceAffectsLearning } from '../domain/fireplace.js';
import { H66_MAX_AGE_MS } from '../domain/reading-freshness.js';
import { evidenceTime } from '../domain/time-evidence.js';
import { auxiliaryCapacityKw } from '../domain/telemetry.js';

const HOUR = 3600000, number = Number.isFinite;
const TRACE_MS = 15 * 60000, HEATER_USED_KWH = 0.05;
const RECOVERY_INTEGRAL_DROP = 60;
const RECOVERY_INTEGRAL_DWELL_MS = 15 * 60_000;
const RECOVERY_MAX_COOLING_C = 0.15;
/** Stored-heat observer and Normal reference are separate model integrations;
 * their latent difference can drift instead of settling. After this long the
 * measured room alone confirms control recovery and the cycle closes; its
 * assessment prices the remaining difference. */
export const RECOVERY_STORED_HEAT_GRACE_MS = 12 * HOUR;

/** Recovery is stable while the room is not losing ground against the Normal
 * counterfactual. The room's lead over that reference is capped at the cooling
 * allowance, so a warmer house cooling towards Normal (for example a fading
 * fire) is not mistaken for an unfinished recovery. */
/** The integral level below which recovery is still repaying a heat deficit.
 * Ordinary compressor cycling swings the integral down to the native start
 * threshold, so a deficit is measured beyond the deeper of the starting value
 * and that threshold. With the threshold unknown, only the starting value is
 * available and the check stays conservative. */
export function recoveryIntegralFloor(initialIntegral, compressorIntegralA1) {
  if (!number(initialIntegral)) return null;
  const normalFloor = number(compressorIntegralA1) ? Math.min(initialIntegral, compressorIntegralA1) : initialIntegral;
  return normalFloor - RECOVERY_INTEGRAL_DROP;
}

export function recoveryConfirmation(cycle, { now, previousAt, settled, indoorLowerC, referenceIndoorC, integral }) {
  const previous = cycle.recoveryConfirmation;
  const floor = recoveryIntegralFloor(cycle.plan.initialState.integral, cycle.modelConfig?.compressorIntegralA1);
  const integralLow = number(integral) && floor !== null && integral < floor;
  const continuingDip = now - previousAt <= H66_MAX_AGE_MS ? previous?.integralBelowSince : null;
  const integralBelowSince = integralLow ? continuingDip ?? now : null;
  const sustainedDip = integralBelowSince !== null && now - integralBelowSince >= RECOVERY_INTEGRAL_DWELL_MS;
  const leadC = number(indoorLowerC) && number(referenceIndoorC)
    ? Math.min(indoorLowerC - referenceIndoorC, RECOVERY_MAX_COOLING_C) : null;
  // A confirmation hour saved without its lead starts again on a qualifying sample.
  const peak = number(cycle.stableSince) ? previous?.peakLeadC : null;
  const cooling = number(peak) && (!number(leadC) || leadC < peak - RECOVERY_MAX_COOLING_C - 1e-9);
  const stable = settled && number(leadC) && !cooling && !sustainedDip;
  return {
    stableSince: stable ? (number(peak) ? cycle.stableSince : now) : null,
    recoveryConfirmation: { peakLeadC: stable ? Math.max(peak ?? leadC, leadC) : null, integralBelowSince },
    integralLow,
  };
}

export function evaluationInputs(cycle, fireplaceEvents) {
  return { model: cycle.plan.model, initialState: cycle.plan.initialState, targetC: cycle.plan.targetC,
    config: cycle.modelConfig, occupancy: cycle.plan.occupancy, maxDropC: cycle.plan.maxDropC,
    maxRiseC: cycle.plan.maxRiseC, equipment: { ...cycle.plan.equipment, fireplaceEvents }, includeTail: false };
}
export function missingCycleThermalInput(cycle, row) {
  return row.eligible === false || ![row.thermalCompressorDuty, row.thermalAuxKw].every(number)
    || row.floorOverrideMode === 'unknown'
    || (cycle.plan.model.floor?.enabled || cycle.plan.schedule.floorOverride) && !['on', 'off'].includes(row.floorOverrideMode);
}

export function observedState(cycle, state, row, fireplaceEvents, { bridge = true } = {}) {
  if (!state || !number(row.outdoorC) || row.floorOverrideMode === 'partial') return null;
  const missing = missingCycleThermalInput(cycle, row);
  const gapMs = missing ? (state.gapMs ?? 0) + row.end - row.start : 0;
  if (missing && (!bridge || gapMs > MAX_THERMAL_INPUT_GAP_MS)) return null;
  const inputs = { outdoorC: row.outdoorC,
    solarRadiationWm2: row.solarRadiationWm2, phase: row.phase, targetC: cycle.plan.targetC,
    roomBoostC: row.roomBoostC ?? 0, compressorDuty: row.thermalCompressorDuty, auxKw: row.thermalAuxKw,
    supplyC: row.supplyC, brineC: row.brineC, floorOverrideMode: row.floorOverrideMode ?? 'unknown',
    treatmentKey: row.treatmentKey, fireplaceKgPerHour: fireplaceRate(fireplaceEvents, row.start, row.end) };
  const duration = (row.end - row.start) / HOUR;
  const endpoint = row.indoorEndpoint !== false && number(row.indoorC) ? row.indoorC : null;
  if (missing || state.upper) {
    const { lower, upper } = advanceThermalBounds(cycle.plan.model, { lower: state, upper: state.upper ?? state }, inputs, duration, missing);
    if (endpoint !== null) lower.indoorC = upper.indoorC = endpoint;
    return { ...lower, upper, gapMs };
  }
  const next = predictThermalStep(cycle.plan.model, state, inputs, duration);
  if (endpoint !== null) next.indoorC = endpoint;
  return { indoorC: next.indoorC, reserveC: next.reserveC, ...(next.slabC === undefined ? {} : { slabC: next.slabC }) };
}
export function advanceReference(cycle, rows, fireplaceEvents, saved = null, captureTrajectory = false) {
  if (!rows.length && saved === null) return null;
  if (saved?.unavailable || rows.some(row => !number(row.outdoorC) || !number(row.price)))
    return { unavailable: true };
  const value = advanceCycleEvaluation({ ...evaluationInputs(cycle, fireplaceEvents), schedule: cycle.plan.reference,
    intervals: rows, captureTrajectory }, saved?.continuation ?? null);
  return { continuation: value.continuation, ...(captureTrajectory ? { trajectory: value.result.trajectory } : {}) };
}

/** Start of the unbroken time for which the cycle's own effect has been gone:
 * Normal and the executed cycle, both predicted by the frozen model, agree. */
const repaidSince = (cycle, row, executed, normal, since) =>
  row.phase !== 'recovery' || row.start < (cycle.executionSchedule ?? cycle.plan.schedule).reductionEnd
    || !settledAgainst(executed, normal) ? null : since ?? row.start;

/** Replaceable RAM only. Follows what the cycle itself did to the house:
 * `executed` runs the frozen model on the recorded heat inputs and is never
 * corrected to the measured room, so whatever the model gets wrong about the
 * house affects it and Normal alike and cancels in their difference. */
export const initialCycleEffect = cycle => ({ id: cycle.id, count: 0, through: cycle.startedAt,
  executed: { ...cycle.plan.initialState }, settledSince: null, repaidAt: null });
export function advanceCycleEffect(cycle, rows, trajectory, fireplaceEvents, previous) {
  const next = { ...previous, count: previous.count + rows.length, through: rows.at(-1)?.end ?? previous.through };
  let step = 0, normal = null;
  for (const row of rows) {
    if (next.repaidAt !== null) break;
    next.executed = next.executed && observedState(cycle, next.executed, { ...row, indoorEndpoint: false }, fireplaceEvents);
    while (step < (trajectory?.length ?? 0) && trajectory[step].at <= row.end) normal = trajectory[step++];
    next.settledSince = next.executed && normal ? repaidSince(cycle, row, next.executed, normal, next.settledSince) : null;
    if (next.settledSince !== null && row.end - next.settledSince >= HOUR) next.repaidAt = row.end;
  }
  return next;
}

/** Replaceable RAM only. Three bounded counterfactual cursors retain the
 * original physical scenarios without adding a second evidence archive. */
export function initialTrialCostPrefix(cycle) {
  return { id: cycle.id, count: 0, through: cycle.startedAt, available: true,
    scenarios: trialCostScenarios(evaluationInputs(cycle, [])).map(scenario => ({ direction: scenario.direction,
      actualState: { ...scenario.initialState }, reference: null, actualCostCents: 0, foregoneIncomeCents: 0 })) };
}

export function advanceTrialCostPrefix(cycle, rows, fireplaceEvents, previous) {
  if (!previous?.available || previous.id !== cycle.id || rows.length && rows[0].start !== previous.through)
    return { id: cycle.id, count: cycle.observationCount, through: cycle.lastSample.timestamp, available: false };
  if (!rows.length) return { ...previous, count: cycle.observationCount, through: cycle.lastSample.timestamp };
  const scenarios = trialCostScenarios(evaluationInputs(cycle, fireplaceEvents));
  const next = { ...previous, count: cycle.observationCount, through: cycle.lastSample.timestamp, scenarios: [] };
  for (const scenario of scenarios) {
    const prior = previous.scenarios[scenario.direction + 1];
    const altered = { ...cycle, plan: { ...cycle.plan, model: scenario.model, initialState: scenario.initialState },
      modelConfig: scenario.config };
    const value = advanceReference(altered, rows, fireplaceEvents, prior.reference, true);
    if (!value?.continuation) return { ...next, available: false };
    const { trajectory, ...reference } = value;
    let actualState = prior.actualState, actualCostCents = prior.actualCostCents,
      foregoneIncomeCents = prior.foregoneIncomeCents;
    let referenceIndex = 0;
    for (const row of rows) {
      if (row.eligible === false || ![row.price, row.thermalCompressorDuty, row.thermalAuxKw].every(number)
        || row.energyBasis === 'measured' && row.thermalCompressorDuty !== 0) return { ...next, available: false };
      const compressorKw = row.compressorPowerKw ?? cycle.modelConfig.heatPumpCompressorKw;
      const circulationKw = row.circulationKw ?? cycle.modelConfig.circulationKw;
      if (row.thermalCompressorDuty !== 0 && ![compressorKw, circulationKw].every(number)) return { ...next, available: false };
      // Recorded compressor input is an estimate, varied by the same source
      // assumption as its Normal reference. Observed AUX output stays fixed.
      const spaceKw = (row.thermalCompressorDuty === 0 ? 0
        : row.thermalCompressorDuty * (compressorKw * scenario.config.scenarioElectricalScale + circulationKw)) + row.thermalAuxKw;
      actualCostCents += spaceKw * (row.end - row.start) / HOUR * row.price;
      actualState = observedState(altered, actualState, row, fireplaceEvents, { bridge: false });
      if (!actualState) return { ...next, available: false };
      if (row.phase === 'reduction' && row.price < 0) {
        while (referenceIndex < trajectory.length && trajectory[referenceIndex].at <= row.start) referenceIndex++;
        for (let index = referenceIndex; index < trajectory.length; index++) {
          const step = trajectory[index], start = step.at - step.durationHours * HOUR;
          if (start >= row.end) break;
          const hours = Math.max(0, Math.min(row.end, step.at) - Math.max(row.start, start)) / HOUR;
          foregoneIncomeCents += Math.max(0, step.powerKw - spaceKw) * hours * -row.price;
          if (step.at <= row.end) referenceIndex = index + 1;
        }
      }
    }
    next.scenarios.push({ direction: scenario.direction, actualState, reference, actualCostCents, foregoneIncomeCents });
  }
  return next;
}
/** Rebuild a replaceable cache from committed immutable source pages. The live
 * owner runs this in its admitted read-only worker, with no writer transaction. */
export function rebuildCycleWorking(store, { id, count, fireplaceEvents = [] }) {
  const cycle = store.cycleById({ id });
  if (!cycle || cycle.observationCount !== count) throw new Error('Cycle evidence changed during reconstruction');
  let observer = { ...cycle.plan.initialState }, reference = null;
  let temperatureCoverage = initialTemperatureCoverage(cycle.startedAt,
    cycle.temperatureCoverage?.initialMeasured
      ?? (cycle.plan.equipment?.indoorEstimated !== true && Number.isFinite(cycle.plan.initialState.indoorC)));
  let trialCostPrefix = cycle.plan.trial ? initialTrialCostPrefix(cycle) : null, effect = initialCycleEffect(cycle);
  let after = -1;
  for (;;) {
    const page = store.cycleEvidencePage({ id, after, through: count });
    if (!page) throw new Error('The selected cycle is unavailable');
    temperatureCoverage = advanceTemperatureCoverage(temperatureCoverage, page.rows);
    for (const row of page.rows) observer = observedState(cycle, observer, row, fireplaceEvents);
    const advanced = advanceReference(cycle, page.rows, fireplaceEvents, reference, true);
    effect = advanceCycleEffect(cycle, page.rows, advanced?.trajectory, fireplaceEvents, effect);
    reference = advanced?.continuation ? { continuation: advanced.continuation } : advanced;
    if (trialCostPrefix) trialCostPrefix = advanceTrialCostPrefix({ ...cycle,
      observationCount: trialCostPrefix.count + page.rows.length,
      lastSample: { timestamp: page.rows.at(-1)?.end ?? trialCostPrefix.through } }, page.rows, fireplaceEvents, trialCostPrefix);
    if (page.complete) break;
    after = page.next;
  }
  return { id, count, observer, reference, temperatureCoverage, effect, ...(trialCostPrefix ? { trialCostPrefix } : {}) };
}

const recoveryTotals = (target, trajectory, observations) => {
  for (const step of trajectory) {
    const start = step.at-step.durationHours*HOUR;
    for (const observed of observations) if (observed.phase === 'recovery') {
      const hours = Math.max(0, Math.min(step.at,observed.end)-Math.max(start,observed.start))/HOUR;
      if (!hours) continue;
      target.energyKwh += (step.spaceHeatingPowerKw ?? step.powerKw)*hours;
      target.auxiliaryKwh += step.auxiliaryKw*hours;
      target.costCents += step.costCents*hours/step.durationHours
        * (step.powerKw ? (step.spaceHeatingPowerKw ?? step.powerKw)/step.powerKw : 1);
    }
  }
  return target;
};

/** The confirmed native expiry and the host plan use different clocks. Accept
 * the recorded OFF interval during the handoff from that receipt. */
export function floorTreatmentConfirmed(cycle, row) {
  if (!cycle.plan.schedule.floorOverride) return true;
  const schedule = cycle.executionSchedule ?? cycle.plan.schedule;
  const releaseAt = matchesFloorLeaseExpiry(cycle, cycle.floorLeaseExpiry)
    && cycle.floorLeaseExpiry.receivedAt < schedule.preheatEnd ? cycle.floorLeaseExpiry.receivedAt : null;
  const confirmed = row.phase === 'preheat'
    ? row.floorOverrideMode === 'on' && (releaseAt === null || row.end <= releaseAt)
      || row.floorOverrideMode === 'off' && row.start >= (releaseAt ?? schedule.preheatEnd)
    : row.floorOverrideMode === 'off';
  return row.treatmentKey === cycle.treatmentKey && confirmed;
}

/** Maximum electrical space-heating input of the frozen plant configuration. */
export function maximumSpaceHeatingKw(config) {
  const aux = number(config?.auxRatedKw) ? auxiliaryCapacityKw(config.auxRatedKw, config.auxStageKw ?? null) : config?.auxRatedKw;
  const values = [config?.heatPumpCompressorKw, config?.circulationKw, aux];
  return values.every(value => number(value) && value >= 0) ? values.reduce((sum, value) => sum + value, 0) : null;
}

export function matchesFloorLeaseExpiry(cycle, expiry) {
  const schedule = cycle.executionSchedule ?? cycle.plan.schedule;
  return expiry && cycle.plan.schedule.floorOverride === true && schedule.floorOverride === true
    && expiry.owner === preheatLeaseOwner(cycle.plan.executionOwner ?? cycle.id, schedule)
    && expiry.until === schedule.preheatEnd
    && evidenceTime(expiry.receivedAt) && expiry.receivedAt >= cycle.startedAt
    && Number.isSafeInteger(expiry.deviceEnd) && expiry.deviceEnd > 0
    && Number.isSafeInteger(expiry.deviceMonotonicMs) && expiry.deviceMonotonicMs >= expiry.deviceEnd;
}

/** All historical traversal stays here. Peak memory is one evidence page and
 * its predictor steps, independent of cycle length. No evidence is truncated. */
export function assessCycle(store, { id, count, now, fireplaceEvents = [], storedHeatUnsettled = false, heatRepaid = false }) {
  const cycle = store.cycleById({ id });
  if (!cycle || cycle.observationCount !== count || cycle.status !== 'active') throw new Error('Cycle assessment became stale');
  const a = cycle.actual, schedule = cycle.executionSchedule ?? cycle.plan.schedule;
  const common = evaluationInputs(cycle, fireplaceEvents);
  let referenceState = null, calibrationState = null, predictedState = null;
  let reference, calibration, predicted = null, originalCoverage = !cycle.adjustments?.length;
  const originalRecovery = { costCents: 0, energyKwh: 0, auxiliaryKwh: 0 };
  const calibratedRecovery = { costCents: 0, energyKwh: 0, auxiliaryKwh: 0 };
  let firePresent = false, floorTreatmentComparable = true, trajectoryHours = 0, temperatureErrorHours = 0;
  let predictedMinimum = Infinity, observedMinimum = Infinity;
  const phaseSet = new Set();
  let after = -1;
  for (;;) {
    const page = store.cycleEvidencePage({ id, after, through: count });
    if (!page) throw new Error('The selected cycle is unavailable');
    const rows = page.rows;
    const intervals = rows.map(({ start, end, outdoorC, solarRadiationWm2, price }) => ({ start, end, outdoorC, solarRadiationWm2, price }));
    if (intervals.some(row => !number(row.outdoorC) || !number(row.price))) throw new Error('Cycle forecast inputs are incomplete');
    const ref = advanceCycleEvaluation({ ...common, schedule: cycle.plan.reference, intervals, captureTrajectory: false }, referenceState);
    referenceState = ref.continuation; reference = ref.result;
    const cal = advanceCycleEvaluation({ ...common, schedule, intervals }, calibrationState);
    calibrationState = cal.continuation; calibration = cal.result;
    recoveryTotals(calibratedRecovery,calibration.trajectory,rows);
    const predictionIntervals = [];
    for (const row of rows) {
      phaseSet.add(row.phase);
      firePresent ||= fireplaceAffectsLearning({ fireplaceKgPerHour: fireplaceRate(fireplaceEvents,row.start,row.end),
        fireplaceOnset: fireplaceOnset(fireplaceEvents,row.start,row.end) });
      if (!floorTreatmentConfirmed(cycle, row)) floorTreatmentComparable = false;
      const original = cycle.plan.intervals.find(value => value.start <= row.start && value.end >= row.end);
      if (!original) originalCoverage = false;
      else predictionIntervals.push({ start: row.start, end: row.end, outdoorC: original.outdoorC,
        solarRadiationWm2: original.solarRadiationWm2, price: original.price });
    }
    if (originalCoverage) {
      const value = advanceCycleEvaluation({ ...common, equipment: cycle.plan.equipment ?? {},
        schedule: cycle.plan.schedule, intervals: predictionIntervals }, predictedState);
      predictedState = value.continuation; predicted = value.result;
      recoveryTotals(originalRecovery,predicted.trajectory,rows);
      for (const row of rows) {
        const step = predicted.trajectory.find(value => value.at >= row.end && value.at-value.durationHours*HOUR < row.end);
        if (step && row.indoorEndpoint !== false && row.temperatureAvailable !== false && number(row.indoorC)) {
          observedMinimum = Math.min(observedMinimum, row.indoorC);
          predictedMinimum = Math.min(predictedMinimum, step.indoorC);
          const hours = (row.end-row.start)/HOUR;
          trajectoryHours += hours; temperatureErrorHours += Math.abs(step.indoorC-row.indoorC)*hours;
        }
      }
    }
    if (page.complete) break;
    after = page.next;
  }
  if (!originalCoverage) predicted = null;
  const originalRecoveryAvailable = Boolean(predicted);
  const boundedRecovery = Boolean(cycle.observerState?.upper);
  const comparableExecution = !storedHeatUnsettled && floorTreatmentComparable && a.routeMissingHours <= 0.001 && a.routeCoveredHours > 0
    && !cycle.fireplaceCorrectionRevision && (!firePresent || fireplaceEvidenceReady(cycle.plan.model));
  const comparableSpace = !boundedRecovery && comparableExecution;
  // Recovery prediction and learning keep the stricter comparison above. The
  // saving also prices heat that recovery left unpaid, and its range covers
  // bridged equipment gaps (each at most MAX_THERMAL_INPUT_GAP_MS).
  const saving = a.routeCoveredHours > 0 ? finalSaving(cycle, recordCycleTotals(store, { id, count, fireplaceEvents, trace: false })) : null;
  const phases = [...phaseSet];
      cycle.assessment = { profitCents: saving?.savingCents ?? null,
        ...(saving ? { profitRangeCents: { ...saving.rangeCents } } : {}),
        wholeCycleProfitCents:null, wholeCycleProfitReason:'DHW demand, delivery and tank recovery are not counterfactually modelled.',
        referenceCostCents: reference.spaceHeatingCostCents, actualCostCents: a.missingHours > 0 ? null : a.costCents,
        actualSpaceHeatingCostCents: a.routeMissingHours > 0 || a.missingHours > 0 ? null : a.spaceHeatingCostCents,
        dhwCostCents: a.routeMissingHours > 0 || a.missingHours > 0 ? null : a.dhwCostCents,
        recoveryErrorCents: originalRecoveryAvailable && comparableSpace ? Math.abs(originalRecovery.costCents - a.spaceHeatingRecoveryCostCents) : null,
        uncertaintyCents: saving ? Math.max(saving.savingCents - saving.rangeCents.lowCents, saving.rangeCents.highCents - saving.savingCents) : null,
        basis: saving ? boundedRecovery ? 'estimated-space-heating-with-bounded-input-gap' : 'estimated-space-heating-execution-and-reference'
          : !floorTreatmentComparable ? 'unassessed-floor-treatment-not-confirmed'
          : cycle.fireplaceCorrectionRevision ? 'unassessed-corrected-fireplace-history'
          : firePresent && !fireplaceEvidenceReady(cycle.plan.model) ? 'unassessed-fireplace-response' : 'unassessed-missing-space-heating-attribution',
        recoveryPredictionBasis: originalRecoveryAvailable ? 'Frozen model and original forecast over the observed recovery period'
          : cycle.adjustments?.length ? 'Unavailable: executed schedule changed' : 'Unavailable: original forecast did not cover the complete cycle',
        calibrationBasis: 'Executed actions and contemporaneous weather estimates; frozen model',
        temperatureCoverage: cycle.temperatureCoverage,
        recoveryBasis: boundedRecovery ? 'Comparable room temperature and lower bounds on stored heat, held for one covered hour after telemetry returned'
          : storedHeatUnsettled ? 'Comparable measured room temperature held for one hour after the stored-heat grace period; modelled stored heat had not settled, so the saving prices the remaining difference'
          : heatRepaid ? 'The cycle’s own effect on room and stored heat, reconstructed with the frozen cycle model, was gone for one hour; a remaining difference between the measured room and the model is not attributed to the cycle'
          : 'Comparable room temperature and reserve reconstructed with the frozen cycle model, and selected slab when configured, held for one hour; DHW service excluded',
        referenceLabel: cycle.plan.referenceLabel, assessedAt: now };
      const episode = { id: cycle.id, treatmentKey: cycle.treatmentKey ?? 'native', complete: true, recoveryComplete: true, startedAt: cycle.startedAt, endedAt: now,
        ...(cycle.plan.userTrial ? { userTrial: cycle.plan.userTrial } : {}),
        energyBasis: a.metered ? 'measured' : 'estimated', compressorKwh: a.compressorKwh,
        compressorRunHours: a.compressorRunHours, recoveryHours: (now - schedule.reductionEnd) / HOUR,
        recoveryEnergyKwh: a.spaceHeatingRecoveryKwh, spaceHeatingAuxKwh: a.spaceHeatingAuxKwh,
        dhwAuxKwh: a.dhwAuxKwh, predictedEnergyKwh: calibration.spaceHeatingKwh,
        actualEnergyKwh: a.spaceHeatingKwh,
        predictedRecoveryEnergyKwh: calibratedRecovery.energyKwh,
        predictedRecoveryAuxKwh: calibratedRecovery.auxiliaryKwh,
        predictedSpaceHeatingAuxKwh: calibration.auxiliaryKwh,
        recoveryAuxKwh: a.recoveryAuxKwh, compressorActivityObserved: a.compressorActivityObserved, auxiliaryObserved: a.auxiliaryObserved, auxiliaryRouteKnown: a.auxiliaryRouteKnown,
        frozenRecoveryMultiplier: cycle.plan.model.energy.recoveryMultiplier,
        frozenAuxiliaryRiskScale: cycle.plan.model.energy.auxiliaryRiskScale ?? 1,
        forecastValidation:{roomBoostC:schedule.roomBoostC??0,preheatHours:(schedule.preheatEnd-schedule.preheatStart)/HOUR,
          eligible:Boolean(predicted && comparableSpace && trajectoryHours>0),
          temperatureMaeC:trajectoryHours?temperatureErrorHours/trajectoryHours:null,
          minimumTemperatureErrorC:predicted && trajectoryHours > 0 ? Math.abs(predictedMinimum-observedMinimum):null,
          temperatureCoverage: cycle.temperatureCoverage,
          temperatureBasis: 'Genuine measured endpoints only; missing intervals and unobserved extrema are not scored',
          energyRelativeError:predicted && a.spaceHeatingKwh>=.1?Math.abs(predicted.spaceHeatingKwh-a.spaceHeatingKwh)/a.spaceHeatingKwh:null,
          costRelativeError:predicted?Math.abs(predicted.spaceHeatingCostCents-a.spaceHeatingCostCents)/Math.max(5,Math.abs(a.spaceHeatingCostCents)):null,
          costAbsoluteErrorCents:predicted?Math.abs(predicted.spaceHeatingCostCents-a.spaceHeatingCostCents):null,
          recoveryCostErrorCents:cycle.assessment.recoveryErrorCents,
          reductionHours:(schedule.reductionEnd-schedule.reductionStart)/HOUR,
          basis:'frozen-advance-forecast',adjusted:Boolean(cycle.adjustments?.length)},
        phases: phases,
        provenance: { basis: 'committed-history', forecastAlgorithm: cycle.plan.algorithmVersion ?? 'unversioned-frozen-forecast', forecastVersion: cycle.lastForecastVersion ?? null } };
      if (boundedRecovery || storedHeatUnsettled || !floorTreatmentComparable
        || cycle.fireplaceCorrectionRevision || firePresent && !fireplaceEvidenceReady(cycle.plan.model)) {
        // The covered response can still contribute. Recovery bounds and
        // uncertain inputs cannot calibrate energy or certify advance forecasts.
        episode.complete = false;
        episode.responseComplete = true;
      }

  return { assessment: cycle.assessment, episode };
}

const pick = state => ({ indoorC: state.indoorC, reserveC: state.reserveC, slabC: state.slabC ?? null });
/** Known prices and weather from `from` onward: what was recorded, then the
 * cycle's latest complete forecast, then its frozen one. Stops at a hole. */
function tapeAfter(cycle, recorded, from) {
  const latest = cycle.continuation, tape = [];
  const sources = [recorded, (latest?.intervals ?? []).filter(row => row.end > latest.at), cycle.plan.intervals];
  for (let cursor = from;;) {
    const row = sources.map(rows => rows.find(item => item.start <= cursor && item.end > cursor)).find(Boolean);
    if (!row || !number(row.price) || !number(row.outdoorC)) return tape;
    tape.push({ start: cursor, end: row.end, price: row.price, outdoorC: row.outdoorC,
      solarRadiationWm2: number(row.solarRadiationWm2) ? row.solarRadiationWm2 : null });
    cursor = row.end;
  }
}
const shifted = (measured, normal, executed) => ({ indoorC: measured.indoorC + normal.indoorC - executed.indoorC,
  reserveC: measured.reserveC + normal.reserveC - executed.reserveC,
  slabC: [measured, normal, executed].every(state => number(state.slabC)) ? measured.slabC + normal.slabC - executed.slabC : null });

function* evidencePages(store, id, count) {
  for (let after = -1; count > 0;) {
    const page = store.cycleEvidencePage({ id, after, through: count });
    if (!page) throw new Error('The selected cycle is unavailable');
    yield page.rows;
    if (page.complete) return;
    after = page.next;
  }
}

/** What a cycle has used so far, beside Normal heating from the same start.
 *
 * Both sides come from the cycle's frozen model. Normal runs on the recorded
 * weather and prices; `executed` runs on the recorded heat inputs without being
 * corrected to the measured room. Their difference is what the cycle caused.
 * Whatever the model gets wrong about the house itself affects both alike and
 * cancels, so Normal's present state is the measured state plus that difference.
 * Once that difference has stayed within the recovery tolerance for an hour the
 * cycle has repaid its heat, which also ends its recovery for the controller;
 * later use is ordinary heating on both sides.
 *
 * `simulated` holds the same cycle simulated under the paired model scenarios,
 * from which the total takes its range. Short input gaps take the mean recorded
 * input of the same phase; `gapCents` bounds what that assumption can cost.
 * Nothing is written. */
export function recordCycleTotals(store, { id, count, fireplaceEvents = [], trace = true }) {
  const cycle = store.cycleById({ id });
  if (!cycle || cycle.observationCount < count) throw new Error('Cycle evidence changed during calculation');
  const schedule = cycle.executionSchedule ?? cycle.plan.schedule;
  const inputs = evaluationInputs(cycle, fireplaceEvents), config = cycle.modelConfig;
  const recoveryHeater = cycle.actual?.recoveryAuxKwh > HEATER_USED_KWH ? 'caused' : 'none';
  const scenarios = trialCostScenarios(inputs);
  const simulated = scenarios.map(scenario => ({ direction: scenario.direction, scenario, reference: null, action: null }));
  const initial = pick(inputs.initialState);
  const central = { costCents: 0, kwh: 0, normalCostCents: 0, normalKwh: 0, reference: null, executed: initial };
  const missing = { hours: 0, compressorCents: 0, priceHours: 0 }, after = { costCents: 0, kwh: 0 }, afterRows = [], means = new Map();
  if (cycle.actual?.missingHours > 0 || cycle.actual?.routeMissingHours > 0)
    for (const rows of evidencePages(store, id, count)) for (const row of rows) {
      if (missingCycleThermalInput(cycle, row)) continue;
      const hours = (row.end - row.start) / HOUR, sum = means.get(row.phase) ?? { hours: 0, duty: 0, aux: 0 };
      sum.hours += hours; sum.duty += row.thermalCompressorDuty * hours; sum.aux += row.thermalAuxKw * hours;
      means.set(row.phase, sum);
    }
  const points = [], startIndoorC = inputs.initialState.indoorC;
  let minimum = { at: cycle.startedAt, valueC: startIndoorC }, maximum = { ...minimum }, present = initial;
  let known = {}, through = cycle.startedAt, priceCents = null, auxiliaryKwh = 0;
  let settledSince = null, recovery = null, unavailableReason = null, firePresent = false;
  const unavailable = reason => ({ id, startedAt: cycle.startedAt, schedule, unavailableReason: reason,
    startIndoorC, targetC: inputs.targetC, minimum, maximum });
  const power = row => row.thermalCompressorDuty * ((row.compressorPowerKw ?? config.heatPumpCompressorKw)
    + (row.circulationKw ?? config.circulationKw)) + row.thermalAuxKw;
  const complete = row => {
    if (!missingCycleThermalInput(cycle, row)) { known = row; return row; }
    const mean = means.get(row.phase), hours = (row.end - row.start) / HOUR;
    const duty = mean?.hours ? mean.duty / mean.hours : 0, aux = mean?.hours ? mean.aux / mean.hours : 0;
    if (!recovery) {
      missing.hours += hours; missing.priceHours += hours * Math.abs(row.price ?? 0);
      missing.compressorCents += hours * Math.abs(row.price ?? 0) * Math.max(duty, 1 - duty)
        * ((row.compressorPowerKw ?? config.heatPumpCompressorKw) + (row.circulationKw ?? config.circulationKw));
    }
    return { ...row, eligible: true, estimatedInput: true, thermalCompressorDuty: duty, thermalAuxKw: aux,
      supplyC: row.supplyC ?? known.supplyC ?? null, brineC: row.brineC ?? known.brineC ?? null,
      solarRadiationWm2: row.solarRadiationWm2 ?? known.solarRadiationWm2 ?? null,
      treatmentKey: row.treatmentKey ?? known.treatmentKey ?? null,
      floorOverrideMode: ['on', 'off'].includes(row.floorOverrideMode) ? row.floorOverrideMode : known.floorOverrideMode ?? 'off' };
  };
  const mark = (row, gap) => {
    through = row.end;
    if (trace && (!points.length || row.end - points.at(-1).at >= TRACE_MS))
      points.push({ at: row.end, indoorC: present.indoorC, normalC: present.indoorC + gap });
  };
  for (const recorded of evidencePages(store, id, count)) {
    const rows = recorded.map(complete);
    if (rows.some(row => !number(row.outdoorC) || !number(row.price))) return unavailable('missing-weather-or-price');
    if (rows.some(row => !number(power(row)))) return unavailable('missing-equipment-power');
    let used = recovery ? 0 : rows.length;
    const reference = recovery ? null : advanceReference(cycle, rows, fireplaceEvents, central.reference, true);
    let step = 0;
    for (const [index, row] of rows.entries()) {
      const hours = (row.end - row.start) / HOUR, kwh = power(row) * hours;
      present = observedState(cycle, present, row, fireplaceEvents);
      if (!present) return unavailable('missing-heat-input');
      if (recovery) {
        after.kwh += kwh; after.costCents += kwh * row.price; mark(row, 0);
        const last = afterRows.at(-1);
        if (last && last.end === row.start && ['price', 'outdoorC', 'solarRadiationWm2'].every(key => last[key] === (row[key] ?? null))) last.end = row.end;
        else afterRows.push({ start: row.start, end: row.end, price: row.price, outdoorC: row.outdoorC, solarRadiationWm2: row.solarRadiationWm2 ?? null });
        continue;
      }
      central.kwh += kwh; central.costCents += kwh * row.price; priceCents = row.price;
      central.executed = observedState(cycle, central.executed, { ...row, indoorEndpoint: false }, fireplaceEvents);
      if (!central.executed) return unavailable('missing-heat-input');
      let normal = null;
      while (step < reference.trajectory.length && reference.trajectory[step].at <= row.end) normal = reference.trajectory[step++];
      auxiliaryKwh += row.estimatedInput ? 0 : row.thermalAuxKw * hours;
      firePresent ||= fireplaceAffectsLearning({ fireplaceKgPerHour: fireplaceRate(fireplaceEvents, row.start, row.end),
        fireplaceOnset: fireplaceOnset(fireplaceEvents, row.start, row.end) });
      if (!floorTreatmentConfirmed(cycle, row)) unavailableReason ??= 'floor-treatment-not-confirmed';
      if (row.indoorEndpoint !== false && row.temperatureAvailable !== false && number(row.indoorC)) {
        if (row.indoorC < minimum.valueC) minimum = { at: row.end, valueC: row.indoorC };
        if (row.indoorC > maximum.valueC) maximum = { at: row.end, valueC: row.indoorC };
      }
      settledSince = repaidSince(cycle, row, central.executed, normal, settledSince);
      mark(row, normal.indoorC - central.executed.indoorC);
      if (settledSince !== null && row.end - settledSince >= HOUR) { recovery = { at: row.end }; used = index + 1; }
    }
    if (!used) continue;
    const delivered = used === rows.length ? rows : rows.slice(0, used);
    central.reference = { continuation: (used === rows.length ? reference
      : advanceReference(cycle, delivered, fireplaceEvents, central.reference)).continuation };
    for (const run of simulated) {
      const { scenario } = run, common = { ...scenario, intervals: delivered, includeTail: false, captureTrajectory: false };
      run.reference = run.direction === 0 ? central.reference.continuation
        : advanceCycleEvaluation({ ...common, schedule: cycle.plan.reference }, run.reference).continuation;
      run.action = advanceCycleEvaluation({ ...common, schedule, recoveryHeater }, run.action).continuation;
    }
  }
  if (cycle.assessmentUnavailableReason || !temperatureCoverageUsable(cycle.temperatureCoverage)) unavailableReason ??= 'indoor-observation-gap';
  if (cycle.actual?.routeMissingHours > 0.001 || cycle.actual?.missingHours > 0.05 && !cycle.observerState?.upper)
    unavailableReason ??= 'equipment-observation-gap';
  if (cycle.fireplaceCorrectionRevision) unavailableReason ??= 'corrected-fireplace-history';
  if (firePresent && !fireplaceEvidenceReady(cycle.plan.model)) unavailableReason ??= 'fireplace-response';
  const normalState = pick(central.reference?.continuation.state ?? initial), normalTotals = central.reference?.continuation.totals;
  // Ordinary gaps leave the compressor's input open. Only a cycle that has
  // used the electric heater leaves the whole plant's input open as well.
  const plantKw = maximumSpaceHeatingKw(config);
  const gapCents = auxiliaryKwh > HEATER_USED_KWH && plantKw !== null ? missing.priceHours * plantKw : missing.compressorCents;
  // The drift-free comparison carries the cycle's own effect; the measured room
  // anchors it. Only the difference between the two states is used.
  const measured = recovery ? central.executed : pick(present);
  return { id, startedAt: cycle.startedAt, through, schedule, unavailableReason, inputs, recoveryHeater, priceCents,
    central: { costCents: central.costCents, kwh: central.kwh, normalCostCents: normalTotals?.spaceHeatingCostCents ?? 0,
      normalKwh: normalTotals?.spaceHeatingKwh ?? 0, measured,
      normal: recovery ? normalState : shifted(measured, normalState, central.executed) },
    simulated: simulated.map(({ direction, scenario, reference, action }) => ({ direction,
      costCents: action?.totals.spaceHeatingCostCents ?? 0, kwh: action?.totals.spaceHeatingKwh ?? 0,
      normalCostCents: reference?.totals.spaceHeatingCostCents ?? 0, normalKwh: reference?.totals.spaceHeatingKwh ?? 0,
      measured: pick(action?.state ?? scenario.initialState), normal: pick(reference?.state ?? scenario.initialState) })),
    present: pick(present), after, ahead: recovery ? tapeAfter(cycle, afterRows, recovery.at) : [], recovery, settledSince, startIndoorC, targetC: inputs.targetC, minimum, maximum,
    driftC: recovery ? null : present.indoorC - central.executed.indoorC, auxiliaryKwh, missingHours: missing.hours, gapCents,
    trace: trace ? [{ at: cycle.startedAt, indoorC: startIndoorC, normalC: startIndoorC }, ...points] : [] };
}

/** Saving of a finished cycle: the same calculation the plan window shows while
 * the cycle runs. Heat the recorded recovery left unpaid is followed through the
 * known prices after it, and what then remains is priced at the last of them.
 * A cycle that ended without recovering uses its own frozen forecast. */
function finalSaving(cycle, record) {
  if (record.unavailableReason) return null;
  const intervals = cycle.plan.intervals.filter(row => row.end > record.through)
    .map(row => ({ ...row, start: Math.max(row.start, record.through) }));
  const total = intervals[0]?.start === record.through
    ? cycleTotal({ args: { intervals }, schedule: record.schedule, record }) : null;
  return total?.available ? total : recordedCycleSaving(record);
}
