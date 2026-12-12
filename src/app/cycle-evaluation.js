import { advanceCycleEvaluation, preheatLeaseOwner, trialCostScenarios } from '../control/planner.js';
import { predictThermalStep, fireplaceEvidenceReady, advanceThermalBounds, MAX_THERMAL_INPUT_GAP_MS } from '../control/adaptive-learning.js';
import { initialTemperatureCoverage, advanceTemperatureCoverage } from '../domain/temperature-coverage.js';
import { fireplaceRate, fireplaceOnset, fireplaceAffectsLearning } from '../domain/fireplace.js';
import { H66_MAX_AGE_MS } from '../domain/reading-freshness.js';
import { evidenceTime } from '../domain/time-evidence.js';
import { auxiliaryCapacityKw } from '../domain/telemetry.js';

const HOUR = 3600000, number = Number.isFinite;
const RECOVERY_INTEGRAL_DROP = 60;
const RECOVERY_INTEGRAL_DWELL_MS = 15 * 60_000;
const RECOVERY_MAX_COOLING_C = 0.15;
/** Stored-heat observer and Normal reference are separate model integrations;
 * their latent difference can drift instead of settling. After this long the
 * measured room alone confirms control recovery, and the cycle closes
 * without a savings assessment. */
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
  let trialCostPrefix = cycle.plan.trial ? initialTrialCostPrefix(cycle) : null;
  let after = -1;
  for (;;) {
    const page = store.cycleEvidencePage({ id, after, through: count });
    if (!page) throw new Error('The selected cycle is unavailable');
    temperatureCoverage = advanceTemperatureCoverage(temperatureCoverage, page.rows);
    for (const row of page.rows) observer = observedState(cycle, observer, row, fireplaceEvents);
    reference = advanceReference(cycle, page.rows, fireplaceEvents, reference);
    if (trialCostPrefix) trialCostPrefix = advanceTrialCostPrefix({ ...cycle,
      observationCount: trialCostPrefix.count + page.rows.length,
      lastSample: { timestamp: page.rows.at(-1)?.end ?? trialCostPrefix.through } }, page.rows, fireplaceEvents, trialCostPrefix);
    if (page.complete) break;
    after = page.next;
  }
  return { id, count, observer, reference, temperatureCoverage, ...(trialCostPrefix ? { trialCostPrefix } : {}) };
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
export function assessCycle(store, { id, count, now, fireplaceEvents = [], storedHeatUnsettled = false }) {
  const cycle = store.cycleById({ id });
  if (!cycle || cycle.observationCount !== count || cycle.status !== 'active') throw new Error('Cycle assessment became stale');
  const a = cycle.actual, schedule = cycle.executionSchedule ?? cycle.plan.schedule;
  const floorReleaseAt = matchesFloorLeaseExpiry(cycle, cycle.floorLeaseExpiry)
    && cycle.floorLeaseExpiry.receivedAt < schedule.preheatEnd ? cycle.floorLeaseExpiry.receivedAt : null;
  const common = evaluationInputs(cycle, fireplaceEvents);
  let referenceState = null, calibrationState = null, predictedState = null;
  let reference, calibration, predicted = null, originalCoverage = !cycle.adjustments?.length;
  const originalRecovery = { costCents: 0, energyKwh: 0, auxiliaryKwh: 0 };
  const calibratedRecovery = { costCents: 0, energyKwh: 0, auxiliaryKwh: 0 };
  let firePresent = false, floorTreatmentComparable = true, trajectoryHours = 0, temperatureErrorHours = 0;
  // Unmeasured energy intervals: bounded later by the frozen maximum plant input.
  let missingInputHours = 0, missingInputPriceHours = 0;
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
      if (row.eligible === false) {
        const hours = (row.end - row.start) / HOUR;
        missingInputHours += hours; missingInputPriceHours += hours * row.price;
      }
      firePresent ||= fireplaceAffectsLearning({ fireplaceKgPerHour: fireplaceRate(fireplaceEvents,row.start,row.end),
        fireplaceOnset: fireplaceOnset(fireplaceEvents,row.start,row.end) });
      // The confirmed native expiry and the host plan use different clocks.
      // Accept the recorded OFF interval during the handoff from that receipt.
      const floorConfirmed = row.phase === 'preheat'
        ? row.floorOverrideMode === 'on' && (floorReleaseAt === null || row.end <= floorReleaseAt)
          || row.floorOverrideMode === 'off' && row.start >= (floorReleaseAt ?? schedule.preheatEnd)
        : row.floorOverrideMode === 'off';
      if (cycle.plan.schedule.floorOverride && (row.treatmentKey !== cycle.treatmentKey
        || !floorConfirmed)) floorTreatmentComparable = false;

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
  // A bridged gap (each at most MAX_THERMAL_INPUT_GAP_MS) leaves its input
  // unknown, not zero. Recovery was confirmed on the lower stored-heat bounds,
  // so no input bounds the saving from above; the frozen maximum plant input
  // bounds it from below without crediting the heat that input would store.
  const plantKw = maximumSpaceHeatingKw(cycle.modelConfig);
  const savingsRange = boundedRecovery && comparableExecution && missingInputHours > 0 && plantKw !== null ? {
    highCents: reference.spaceHeatingCostCents - a.spaceHeatingCostCents,
    lowCents: reference.spaceHeatingCostCents - a.spaceHeatingCostCents - plantKw * missingInputPriceHours,
    missingInputHours, maximumInputKw: plantKw } : null;
  const baseUncertaintyCents = Math.max(5, reference.uncertaintyCents + (a.metered ? 0 : Math.abs(a.costCents) * 0.35));
  const phases = [...phaseSet];
      cycle.assessment = { profitCents: comparableSpace ? reference.spaceHeatingCostCents - a.spaceHeatingCostCents
          : savingsRange ? (savingsRange.lowCents + savingsRange.highCents) / 2 : null,
        ...(savingsRange ? { profitRangeCents: { lowCents: savingsRange.lowCents, highCents: savingsRange.highCents,
          missingInputHours: savingsRange.missingInputHours, maximumInputKw: savingsRange.maximumInputKw } } : {}),
        wholeCycleProfitCents:null, wholeCycleProfitReason:'DHW demand, delivery and tank recovery are not counterfactually modelled.',
        referenceCostCents: reference.spaceHeatingCostCents, actualCostCents: a.missingHours > 0 ? null : a.costCents,
        actualSpaceHeatingCostCents: a.routeMissingHours > 0 || a.missingHours > 0 ? null : a.spaceHeatingCostCents,
        dhwCostCents: a.routeMissingHours > 0 || a.missingHours > 0 ? null : a.dhwCostCents,
        recoveryErrorCents: originalRecoveryAvailable && comparableSpace ? Math.abs(originalRecovery.costCents - a.spaceHeatingRecoveryCostCents) : null,
        uncertaintyCents: baseUncertaintyCents + (savingsRange ? (savingsRange.highCents - savingsRange.lowCents) / 2 : 0),
        basis: comparableSpace ? 'estimated-space-heating-execution-and-reference'
          : savingsRange ? 'estimated-space-heating-with-bounded-input-gap'
          : boundedRecovery ? 'unassessed-thermal-input-gap'
          : storedHeatUnsettled ? 'unassessed-stored-heat-not-settled'
          : !floorTreatmentComparable ? 'unassessed-floor-treatment-not-confirmed'
          : cycle.fireplaceCorrectionRevision ? 'unassessed-corrected-fireplace-history'
          : firePresent && !fireplaceEvidenceReady(cycle.plan.model) ? 'unassessed-fireplace-response' : 'unassessed-missing-space-heating-attribution',
        recoveryPredictionBasis: originalRecoveryAvailable ? 'Frozen model and original forecast over the observed recovery period'
          : cycle.adjustments?.length ? 'Unavailable: executed schedule changed' : 'Unavailable: original forecast did not cover the complete cycle',
        calibrationBasis: 'Executed actions and contemporaneous weather estimates; frozen model',
        temperatureCoverage: cycle.temperatureCoverage,
        recoveryBasis: boundedRecovery ? 'Comparable room temperature and lower bounds on stored heat, held for one covered hour after telemetry returned'
          : storedHeatUnsettled ? 'Comparable measured room temperature held for one hour after the stored-heat grace period; modelled stored heat had not settled, so no saving is assessed'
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
