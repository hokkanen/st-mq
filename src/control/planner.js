import { createHash } from 'node:crypto';
import { CYCLE_EVALUATION_CONTINUATION_VERSION, validateCycleEvaluationState } from '../domain/cycle-evaluation-state.js';
export { CYCLE_EVALUATION_CONTINUATION_VERSION } from '../domain/cycle-evaluation-state.js';
import { MIN_PHASE_EPISODES, initialAdaptiveModel, THERMAL_PARAMETER_BOUNDS, thermalStepper, predictEquipmentDuty, thermalEvidenceReady, actionEvidenceReady, thermalUncertaintyC, forecastUncertaintyC, HOUSE_STRESS, fireplaceEvidenceReady, fireplaceGainUncertainty, equipmentResponseEstimate, forecastEvidence } from './adaptive-learning.js';
import { estimateHeatPumpPerformance, hydronicGain, planningElectricalUncertainty, planningSupplyC } from '../domain/heat-pump-performance.js';
import { heatingStrategy, heatingEconomics } from '../domain/heating-strategy.js';
import { CONTROL_DEFAULTS, COMFORT_DEFAULTS } from '../app/config.js';
import { nativeRecoveryDelayHours, recoveryTreatmentKey, RECOVERY_START_POLICY, RECOVERY_START_TREATMENT_SUFFIX } from '../domain/recovery-start.js';
import { fireplaceInfluence, fireplaceRate } from '../domain/fireplace.js';
import { auxiliaryCapacityKw } from '../domain/telemetry.js';
import { trialOpportunity, trialInformation, automaticTrialBlock } from './heating-trials.js';
import { LEARNING_ALGORITHM } from '../domain/learning-contract.js';
import { homePlanningState, initialActionResponse } from '../domain/home-model.js';

const HOUR = 3600000, STEP = 900000, MODERATE_PREHEAT_BOOST_C = 2;
const number = Number.isFinite;
const at = value => typeof value === 'number' ? value : Date.parse(value);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
export function reductionDurationCeiling(config, settings, equipment) {
  const maximum = settings.occupancy.mode === 'away' ? config.maxAwayReductionHours : config.maxReductionHours;
  return (equipment.reductionTelemetryAvailable ?? equipment.h66Available)
    ? maximum : Math.min(maximum, config.maxUnobservedReductionHours);
}
/** Both paths start from the same room estimate, so its source uncertainty is
 * shared and cancels in this comparison. Subtracting it from the plan alone
 * would make an estimate's growing allowance an unreachable recovery target.
 * An unavailable or expired estimate still cannot confirm recovery. The same
 * tolerance decides when an executed cycle has repaid its heat. */
export const settledAgainst = (state, reference, sourceUncertaintyC = 0) => number(sourceUncertaintyC)
  && state.indoorC >= reference.indoorC - 0.15
  && state.reserveC >= reference.reserveC - 0.15
  && (!number(state.slabC) || !number(reference.slabC) || state.slabC >= reference.slabC - 0.15);
export const phaseAt = (schedule, now) => !schedule ? 'normal' : now >= schedule.preheatStart && now < schedule.preheatEnd ? 'preheat'
  : now >= schedule.reductionStart && now < schedule.reductionEnd ? 'reduction'
    : now >= schedule.reductionEnd ? 'recovery' : 'normal';
export const preheatLeaseOwner = (owner, { preheatStart, preheatEnd }) => `${owner}:${preheatStart}:${preheatEnd}`;

// An explicitly estimated input without a finite uncertainty cannot certify a
// comfort bound. Ordinary measured inputs have no additional source allowance.
export function indoorUncertaintyAt(equipment = {}, hours = 0, at = null) {
  const initial = number(equipment.indoorUncertaintyC) && equipment.indoorUncertaintyC >= 0
    ? equipment.indoorUncertaintyC : equipment.indoorEstimated === true ? null : 0;
  const growth = equipment.indoorUncertaintyGrowthCPerHour ?? 0;
  if (initial === null || !number(growth) || growth < 0 || number(at) && number(equipment.indoorEstimateValidUntil)
    && at > equipment.indoorEstimateValidUntil) return null;
  return initial + Math.max(0, hours) * growth;
}

export function learningReadiness(checkpoint, config = {}, equipment = {}) {
  const c = { ...CONTROL_DEFAULTS, ...config }, model = checkpoint?.model;
  const thermalValidated = thermalEvidenceReady(model);
  const treatmentKey = equipmentResponseEstimate(model, 'reduction')?.treatmentKey
    ?? model?.forecastValidation?.treatmentKey ?? 'reduction-only-v1';
  const responseValidated = actionEvidenceReady(model, 'reduction', null, treatmentKey);
  const advanceValidated = forecastEvidence(model, { treatmentKey }).accepted === true;
  const fireplaceValidated = fireplaceEvidenceReady(model);
  const fireplacePending = (equipment.fireplaceRelevant ?? equipment.fireplaceActive) === true && !fireplaceValidated;
  const actionValidated = responseValidated && advanceValidated && !fireplacePending;
  const initialReady = model?.version === 4 && Object.entries(THERMAL_PARAMETER_BOUNDS)
    .every(([key, bounds]) => number(model.parameters?.[key]) && model.parameters[key] >= bounds[0] && model.parameters[key] <= bounds[1]);
  // A reduction-only experiment also needs an assessable stored-heat observer.
  // Held GPIO evidence is distinct from floor command readiness; an installation
  // without floor equipment does not acquire a new observation requirement.
  const floorObserved = !['partial', 'unknown'].includes(equipment.floorOverrideMode)
    && (!model?.floor?.enabled || ['on', 'off'].includes(equipment.floorOverrideMode));
  const trialReady = c.learningTrials && initialReady
    && number(equipment.compressorOn) && number(equipment.dhwRouting)
    && equipment.indoorEstimated !== true && floorObserved
    && (!number(equipment.trialBudgetRemainingCents)||equipment.trialBudgetRemainingCents>=0);
  return { thermalValidated, responseValidated, advanceValidated, fireplaceValidated, actionValidated, initialReady, trialReady,
    reasons: [!thermalValidated && 'awaiting-held-out-thermal-trajectories',
      !responseValidated && 'awaiting-held-out-tariff-response',
      !advanceValidated && 'awaiting-frozen-advance-cycle-predictions',
      fireplacePending && 'awaiting-fireplace-response-evidence',
      !floorObserved && 'trials-require-known-floor-output',
      !trialReady && 'trials-require-enabled-budget-and-observed-equipment'].filter(Boolean),
    basis: 'Thermal and equipment-response checks are separate; counterfactual savings remain estimates.' };
}

export function recoveryPolicy({ now, reductionEnd, indoorC, targetC, indoorTrendCPerHour,
  occupancy = { mode: 'occupied' }, equipment = {}, config = {}, forced = false, fallbackAt = null, holdUntil = null,
  retainedCompressorOnly = true }) {
  const c = { ...CONTROL_DEFAULTS, ...config };
  const recoveryHoldUntil = number(holdUntil) ? holdUntil : reductionEnd + c.recoveryHoldMinutes * 60_000;
  const recoveryHoldActive = now >= reductionEnd && now < recoveryHoldUntil;
  const occupied = occupancy.mode !== 'away' || number(at(occupancy.returnAt)) && at(occupancy.returnAt) <= now + HOUR;
  // The estimate itself meets the margin; its allowance must not price native
  // backup heat into a cycle only because a room sensor is missing.
  const estimateUsable = indoorUncertaintyAt(equipment, 0, now) !== null;
  const reason = !recoveryHoldActive ? 'recovery-hold-ended'
    : !c.recoveryCompressorOnly ? 'native-recovery-configured' : forced ? 'control-or-comfort-fallback'
    : fallbackAt !== null ? 'native-recovery-fallback-latched'
      : !number(indoorC) || !number(targetC) || !estimateUsable ? null
            : occupied && (indoorC <= targetC - c.recoveryComfortMarginC
              || number(indoorTrendCPerHour) && indoorC + Math.min(0, indoorTrendCPerHour) * 0.5 <= targetC - c.recoveryComfortMarginC)
              ? 'recovery-comfort-margin' : null;
  return { recoveryHoldActive, recoveryHoldUntil, recoveryCompressorOnly: reason === null && retainedCompressorOnly,
    recoveryFallbackReason: reason };
}

export function preheatRoomRequest(equipment = {}, config = {}) {
  const baselineC = equipment.roomSettingC;
  const maximumC = Math.min(35, equipment.roomSettingMaximumC ?? 35);
  let boostC = number(baselineC) ? Math.max(0, Math.min(config.preheatRoomBoostC ?? CONTROL_DEFAULTS.preheatRoomBoostC, maximumC - baselineC)) : null;
  const supplyC=planningSupplyC(equipment);
  if(number(boostC)&&number(supplyC)&&(!number(equipment.maximumSupplyC)||equipment.maximumSupplyC>50)){
    // Use a smaller supported ROOM increase when the configured increase would
    // push the projected water temperature beyond the available source map.
    // A reported native ceiling at or below 50 C already bounds that projection.
    boostC=Math.min(boostC,Math.max(0,Math.floor((50-supplyC)/3)));
  }
  return { roomSettingC: number(boostC) ? baselineC + boostC : null, roomBoostC: boostC };
}

/** Supported ROOM increases up to the configured preheat increase. A moderate
 * step stores heat at a lower supply temperature, so a longer cheap-hour
 * preheat can cost less than a short maximal one; each remains a request
 * within the same native limits and supply-range cap as the configured step.
 * Two levels keep the bounded search cost within the planner's budget. */
export function preheatRoomOptions(equipment = {}, config = {}) {
  const maximum = preheatRoomRequest(equipment, config);
  if (!number(maximum.roomBoostC) || maximum.roomBoostC <= 0) return [];
  return [...new Set([Math.min(MODERATE_PREHEAT_BOOST_C, maximum.roomBoostC), maximum.roomBoostC])]
    .sort((a, b) => a - b)
    .map(roomBoostC => ({ roomSettingC: equipment.roomSettingC + roomBoostC, roomBoostC }));
}

/** Known prices and weather a reduction's end needs after it, to price recovery. */
export const RECOVERY_OUTLOOK_MS = 2 * HOUR;
/** Longest ordinary heating considered between known prices and an Away return. */
const RETURN_OUTLOOK_MS = 240 * HOUR;
export function forecastIntervals(prices = [], forecast = [], now) {
  const result = [];
  let cursor = now;
  const ordered = prices.filter(p => at(p.end) > now).sort((a, b) => at(a.start) - at(b.start));
  for (const p of ordered) {
    if (at(p.start) > cursor || !number(p.allInCentsPerKWh)) break;
    if (at(p.end) <= cursor) continue;
    while (cursor < at(p.end)) {
      const w = forecast.find(w => at(w.start) <= cursor && at(w.end) > cursor);
      const issued = w?.issuedAt == null && w?.issuedAtBasis === 'fetched-snapshot' ? at(w?.fetchedAt) : at(w?.issuedAt);
      if (!w || !number(w.outdoorC) || !number(issued) || issued > now || now - issued > 6 * HOUR) return result;
      const end = Math.min(at(p.end), at(w.end), cursor + STEP);
      if (end <= cursor) return result;
      result.push({ start: cursor, end, outdoorC: w.outdoorC,
        solarRadiationWm2: number(w.solarRadiationWm2) ? w.solarRadiationWm2 : null,
        price: p.allInCentsPerKWh, forecastIssuedAt: issued });
      cursor = end;
      if (result.length >= 384) return result;
    }
  }
  return result;
}

/** One coverage contract for admission, active continuation and trial exposure.
 * Two complete recovery hours are the minimum assessment window. */
export function cycleForecastCovered(intervals, schedule, from = intervals?.[0]?.start) {
  if (!number(from) || !number(schedule?.reductionEnd)) return false;
  const windowEnd = schedule.reductionEnd + RECOVERY_OUTLOOK_MS;
  // A long recovery can outlast the comparison window. The passed window is not
  // missing data: current feeds then need to cover only the present interval.
  const until = Math.max(windowEnd, from + 1);
  let cursor = from;
  for (const interval of intervals ?? []) {
    if (interval.end <= cursor) continue;
    if (interval.start > cursor || !number(interval.price) || !number(interval.outdoorC)
      || !number(interval.end) || interval.end <= interval.start) return false;
    cursor = interval.end;
    if (cursor >= until) return true;
  }
  return false;
}

export function auxiliaryThreshold(config = {}) {
  const c = { ...CONTROL_DEFAULTS, ...config };
  return c.a2Basis === 'offset'
    ? number(c.compressorIntegralA1) ? c.compressorIntegralA1 + c.auxIntegralA2 : null
    : c.auxIntegralA2;
}

/** Recovery at the normal water target rarely needs the electric heater: the
 * native integral recovers long before it reaches the heater's start level.
 * Plan with none until completed cycles have used more than was predicted, and
 * then in proportion to how far that moved the learned scale above its neutral
 * value; quiet cycles bring it back. Observed Normal heater use and native
 * readings count regardless. */
export const learnedRecoveryHeater = model => Math.max(0, (model?.energy?.auxiliaryRiskScale ?? 1) - 1);

/** Normal operation observed this recently still describes a cycle that has
 * since held the pump off for its longest reduction. */
const DEMAND_HISTORY_MS = 12 * HOUR;
/** Compressor share at which the pump starts to run out of spare capacity. */
const FULL_LOAD_DUTY = 0.9;
/** Share (0–1) in which the compressor has no spare capacity left to repay
 * withheld heat, so the electric heater has to. Observed Normal running is
 * scaled to the forecast weather; Normal heater use shows full load directly.
 * Short coverage says nothing about capacity: one run looks like full load. */
export function fullLoadShare(history, targetC, outdoorC, normalAuxiliaryKw = 0) {
  const known = number(history?.duty) && history.coveredHours >= 12 && history.indoorOutdoorGapC > 0;
  const relative = known ? Math.max(0, targetC - outdoorC) / history.indoorOutdoorGapC : 1;
  const band = 1 - FULL_LOAD_DUTY;
  return clamp(Math.max(known ? (history.duty * relative - FULL_LOAD_DUTY) / band : 0,
    normalAuxiliaryKw - Math.max(0, 1 - relative) / band), 0, 1);
}

const evaluationBinding = value => {
  const canonical = input => Array.isArray(input) ? input.map(canonical) : input && typeof input === 'object'
    ? Object.fromEntries(Object.keys(input).sort().map(key => [key, canonical(input[key])])) : input;
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
};
/** Same thermal predictor is used in fitting, dispatch and frozen-reference evaluation. */
export function evaluateCycle(args) {
  return evaluateCyclePartition(args, null, false).result;
}

/** Phase hours covered by a learned response's training episodes. */
const evidencedHours = estimate => Math.max(0, number(estimate?.maxDurationHours) ? estimate.maxDurationHours : 0,
  number(estimate?.minDurationHours) ? estimate.minDurationHours : 0);
const startPolicyKey = key => typeof key === 'string' && key.endsWith(RECOVERY_START_TREATMENT_SUFFIX);

/** Requested-mode response used to simulate a plan. A treatment-specific
 * estimate is used once it rests on the minimum episode evidence. Reduction and
 * recovery apply the same native settings whatever preceded them, so until then
 * the best-evidenced estimate for that phase stands in; otherwise the initial
 * prior. Immediate-start recoveries change the native start itself, so they
 * never borrow a response that contains the integral wait, or vice versa.
 * `ratio` null keeps the model's own estimate. `evidenceHours` is the recovery
 * span the learned response covers; null for an initial prior. */
export function planningResponse(model, phase, treatmentKey) {
  if (!['preheat', 'reduction', 'recovery'].includes(phase)) return { ratio: null, evidenceHours: null };
  const own = equipmentResponseEstimate(model, phase, treatmentKey);
  if (own?.trainingEpisodes >= MIN_PHASE_EPISODES && number(own.ratio)) return { ratio: null, evidenceHours: evidencedHours(own) };
  const pooled = phase === 'preheat' ? null : Object.entries(model?.equipmentResponse?.treatments?.[phase] ?? {})
    .filter(([key, estimate]) => number(estimate?.ratio) && estimate.trainingEpisodes >= MIN_PHASE_EPISODES
      && (phase !== 'recovery' || startPolicyKey(key) === startPolicyKey(treatmentKey)))
    .map(([, estimate]) => estimate)
    .sort((a, b) => b.trainingEpisodes - a.trainingEpisodes)[0];
  return pooled ? { ratio: Math.max(0, pooled.ratio), evidenceHours: evidencedHours(pooled) }
    : { ratio: initialActionResponse(model, phase), evidenceHours: null };
}
export const planningResponseRatio = (model, phase, treatmentKey) => planningResponse(model, phase, treatmentKey).ratio;
/** Share of a reduction in which the pump is known to deliver no heat, from
 * observed reductions; zero while their response is still an assumption. */
function reductionCoastShare(model, treatmentKey) {
  const { ratio, evidenceHours } = planningResponse(model, 'reduction', treatmentKey);
  return evidenceHours === null ? 0
    : 1 - clamp(ratio ?? equipmentResponseEstimate(model, 'reduction', treatmentKey).ratio, 0, 1);
}
const hoursWithin = (from, to, start, end) => number(start) ? Math.max(0, Math.min(to, end) - Math.max(from, start)) / HOUR : 0;

/** Price alternatives on the same integration tape. Otherwise a phase boundary
 * can change Normal's numerical trajectory and masquerade as heat savings.
 * The reference may carry a different observed state for full-cycle exposure.
 * `normalRuns` shares Normal forecasts between alternatives that differ only in
 * their schedule: the forecast then depends on nothing but the tape's cuts. */
export function evaluateCyclePair(args, reference = null,
  { initialState = args.initialState, captureTrajectory = args.captureTrajectory, normalRuns = null } = {}) {
  const holdMinutes = args.config?.recoveryHoldMinutes ?? CONTROL_DEFAULTS.recoveryHoldMinutes;
  const boundaries = [...new Set([args.schedule, reference].filter(Boolean).flatMap(schedule =>
    [schedule.preheatStart, schedule.preheatEnd, schedule.reductionStart, schedule.reductionEnd,
      schedule.recoveryHoldUntil ?? schedule.reductionEnd + holdMinutes * 60_000]))].filter(number).sort((a,b) => a-b);
  const intervals = args.intervals.flatMap(interval => {
    const cuts = [interval.start, ...boundaries.filter(at => at > interval.start && at < interval.end), interval.end];
    return cuts.slice(0, -1).map((start, index) => ({ ...interval, start, end: cuts[index + 1] }));
  });
  // Without a reference schedule or a separate starting state, the reference is
  // the same Normal forecast that the action's own evaluation compares against.
  if (reference || !args.schedule || initialState !== args.initialState || args.referenceInitialState !== undefined)
    return { prediction: evaluateCycle({ ...args, intervals }),
      referencePrediction: evaluateCycle({ ...args, intervals, schedule: reference, initialState, captureTrajectory }) };
  const key = intervals.length === args.intervals.length ? ''
    : boundaries.filter(at => args.intervals.some(interval => at > interval.start && at < interval.end)).join();
  let normal = normalRuns?.get(key);
  if (!normal) {
    const normalSteps = [];
    normal = { normalSteps, result: evaluateCycle({ ...args, intervals, schedule: null, captureTrajectory, normalSteps }) };
    normalRuns?.set(key, normal);
  }
  return { prediction: evaluateCycle({ ...args, intervals, normalSteps: normal.normalSteps }), referencePrediction: normal.result };
}

/** Advance contiguous partitions of the same interval tape under fixed inputs.
 * Scalars are cumulative; trajectory contains only this call's points and is
 * omitted from the continuation. Use includeTail:false until final assessment;
 * an empty final chunk prices the retained thermal debt at the last quote once.
 * Restart may JSON-roundtrip the continuation without changing arithmetic order.
 */
export function advanceCycleEvaluation(args, continuation = null) {
  return evaluateCyclePartition(args, continuation, true);
}

/** Heat (kWh) by which `state` holds less than `reference`, per thermal store.
 * Negative parts are surplus heat. */
export function storedHeatGap(model, reference, state) {
  const reserveCapacity = model.floor?.enabled ? model.floor.nativeCapacityKwhPerC
    : model.parameters.memoryExchangePerHour * model.parameters.reserveTimeHours / hydronicGain(model);
  return { roomKwh: (reference.indoorC - state.indoorC) / hydronicGain(model),
    reserveKwh: reserveCapacity * (reference.reserveC - state.reserveC),
    slabKwh: (model.floor?.capacityKwhPerC ?? 0) * ((reference.slabC ?? 0) - (state.slabC ?? 0)) };
}

/** `recoveryHeater` and `initialWithheldHeatKwh` serve whole-cycle totals; the
 * former leaves out assumed heater use ('none') or scales it by the shortage
 * the cycle itself caused ('caused'). Planning follows the learned evidence; a
 * total follows what its own cycle recorded. */
function evaluateCyclePartition({ schedule = null, intervals, model, initialState, referenceInitialState, targetC,
  recoveryHeater = null, initialWithheldHeatKwh = 0,
  occupancy = { mode: 'occupied' }, maxDropC = COMFORT_DEFAULTS.maxDropC, maxRiseC = COMFORT_DEFAULTS.maxRiseC, config = {}, equipment = {}, includeTail = true,
  captureTrajectory = true, normalSteps = null }, continuation, resumable) {
  const c = { ...CONTROL_DEFAULTS, ...config };
  model ??= initialAdaptiveModel(c);
  const auxiliaryScale = model.energy?.auxiliaryRiskScale ?? 1;
  const recoveryHeaterScale = recoveryHeater === 'none' ? 0 : recoveryHeater === 'caused' ? auxiliaryScale : learnedRecoveryHeater(model);
  const stepThermal = thermalStepper(model);
  if (!Array.isArray(intervals) || !number(initialState?.indoorC) || !number(targetC))
    throw new TypeError('A cycle requires intervals, indoor temperature and a target');
  if (referenceInitialState !== undefined && (!number(referenceInitialState?.indoorC)
    || !number(referenceInitialState?.reserveC) || model.floor?.enabled && !number(referenceInitialState?.slabC)))
    throw new TypeError('A carried reference requires known indoor and stored heat');
  const binding = resumable ? evaluationBinding({ algorithm: LEARNING_ALGORITHM,
    recoveryPolicy: 'retained-evidence-v2', schedule, model, initialState, targetC,
    ...(referenceInitialState === undefined ? {} : { referenceInitialState }),
    occupancy, maxDropC, maxRiseC, config: c, equipment }) : null;
  if (continuation !== null) validateCycleEvaluationState(continuation, binding);
  const origin = continuation?.origin ?? intervals[0]?.start ?? null;
  let state = continuation ? { ...continuation.state }
    : { indoorC: initialState.indoorC, reserveC: initialState.reserveC ?? initialState.indoorC, slabC: initialState.slabC ?? initialState.reserveC ?? initialState.indoorC };
  let nativeState = { ...(continuation?.nativeState ?? referenceInitialState ?? state) };
  const normalSupplyC = planningSupplyC(equipment);
  const setpointSupplyC = planningSupplyC({ ...equipment, heatingDemand: null });
  const initialIntegral = number(initialState.integral) ? initialState.integral : null;
  const threshold = auxiliaryThreshold(c);
  let costCents = 0, electricityKwh = 0, auxiliaryKwh = 0, recoveryCostCents = 0, preheatCostCents = 0;
  let absoluteCostCents = 0, recoveryEnergyKwh = 0, recoveryAuxKwh = 0, spaceHeatingCostCents=0, spaceHeatingKwh=0;
  let penalty = 0, severe = false, uncertaintyC = 0, elapsed = 0;
  if (continuation) ({ costCents, electricityKwh, auxiliaryKwh, recoveryCostCents, preheatCostCents, absoluteCostCents,
    recoveryEnergyKwh, recoveryAuxKwh, spaceHeatingCostCents, spaceHeatingKwh, penalty } = continuation.totals);
  const discomfort = continuation ? { ...continuation.discomfort } : { cold: 0, hot: 0 };
  // Keep one worst occurrence per boundary. These facts explain the same
  // safety checks used by dispatch; they do not change admission or training.
  const violations = new Map((continuation?.violations ?? []).map(entry => [entry.code, { ...entry }]));
  const violation = (code, at, value, limit, excess = 0) => {
    const key = code, previous = violations.get(key);
    if ((!previous || excess > previous.excess) && (previous || violations.size < 24))
      violations.set(key, { code, at, value: number(value) ? value : null, limit, unit: '°C', excess });
  };
  let recoverySettledHours = 0, recoveredAt = null, previousEnd = null, recoveryFallbackAt=null, indoorTrendCPerHour=null;
  let fullLoad = 0;
  // Heat Normal has delivered minus heat this plan has delivered, in kWh of
  // heat. Recovery repays it; it is not a second, unlimited preheat.
  let withheldHeatKwh = initialWithheldHeatKwh;
  if (continuation) ({ severe, uncertaintyC, elapsed, recoverySettledHours, recoveredAt, previousEnd,
    recoveryFallbackAt, indoorTrendCPerHour, withheldHeatKwh, fullLoad } = continuation);
  const normalHistory=equipment.heatingDemand;
  const normalAuxiliaryKw=number(normalHistory?.normalAuxiliaryKw)&&number(normalHistory.observedThrough)
    &&normalHistory.observedThrough<=(continuation?origin:intervals[0].start)&&origin-normalHistory.observedThrough<=DEMAND_HISTORY_MS
    ?Math.max(0,normalHistory.normalAuxiliaryKw):0;
  // A whole-cycle total follows the heater its own cycle recorded.
  const fullLoadAt = outdoorC => schedule && recoveryHeater !== 'none' && equipment.nativeAuxAllowed !== false
    ? fullLoadShare(number(normalHistory?.observedThrough) && origin - normalHistory.observedThrough <= DEMAND_HISTORY_MS ? normalHistory : null,
      targetC, outdoorC, normalAuxiliaryKw) : 0;
  const trajectory = [];
  // Water and brine are planning constants, so few operating points occur.
  const sources = new Map();
  const sourceAt = supplyC => {
    if (!sources.has(supplyC)) sources.set(supplyC, estimateHeatPumpPerformance({ ...model.performance, supplyC, brineC: equipment.brineC }));
    return sources.get(supplyC);
  };
  let step = 0;
  const coastShare = schedule ? reductionCoastShare(model, schedule.treatmentKey ?? 'reduction-only-v1') : 0;

  // A local native derivative supports at most its own observed span beyond
  // the original endpoint. Afterwards the demand prior owns the forecast.
  // The endpoint clock and phase remain fixed across polls and streamed pages.
  const projectionEnd = key => {
    const point = equipment.nativeProjection?.[key];
    return number(point?.observedAt) && number(point.spanMs) && point.spanMs > 0 && point.spanMs <= HOUR / 2
      && point.observedAt <= origin ? point.observedAt + point.spanMs : null;
  };
  const project = (key, value, trend, hours) => {
    const point = equipment.nativeProjection?.[key], end = projectionEnd(key), at = origin + hours * HOUR;
    return number(value) && number(trend) && end !== null && at <= end
      ? value + trend * (at - point.observedAt) / HOUR : null;
  };
  const projection = (hours, reference = false) => {
    const startingIntegral = reference ? referenceInitialState?.integral ?? null : initialIntegral;
    const rawIntegral = project('integral', startingIntegral, equipment.integralTrendPerHour, hours);
    const integral = rawIntegral === null ? null : clamp(rawIntegral, -5000, 500);
    const supplyShortfallC = !reference || equipment.observedPhase === 'normal'
      ? project('shortfall', equipment.supplyShortfallC, equipment.supplyShortfallTrendPerHour, hours) : null;
    const compressorIntegralDemand = integral !== null && number(c.compressorIntegralA1)
      ? integral <= c.compressorIntegralA1 : null;
    const compressorHysteresisDemand = supplyShortfallC !== null && number(c.compressorHysteresisC)
      ? supplyShortfallC >= c.compressorHysteresisC : null;
    return { integral, supplyShortfallC,
      nativeCompressorDemand: compressorIntegralDemand === true || compressorHysteresisDemand === true ? true
        : compressorIntegralDemand === false && compressorHysteresisDemand === false ? false : null };
  };
  const predict = (before, phase, boost, interval, dt, projected, native = false, dutyLimit = null, dutyFloor = null, repaymentKw = 0) => {
    const stepStart = origin + elapsed * HOUR;
    // Recoveries under the immediate-start policy have their own learned response.
    const startPolicy = !native && phase === 'recovery' && equipment.recoveryStartAvailable === true;
    const treatmentKey = native || !schedule ? 'normal' : phase === 'recovery'
      ? recoveryTreatmentKey(schedule.treatmentKey ?? 'reduction-only-v1', startPolicy) : schedule.treatmentKey ?? 'reduction-only-v1';
    const response = native ? null : planningResponse(model, phase, treatmentKey);
    const phaseStart=phase==='preheat'?schedule?.preheatStart:phase==='reduction'?schedule?.reductionStart:schedule?.reductionEnd;
    const inputs = { outdoorC: interval.outdoorC, solarRadiationWm2: interval.solarRadiationWm2,
      phase, roomBoostC: boost, targetC,
      phaseHours:phase==='normal'?0:Math.max(0,(stepStart+dt*HOUR-(phaseStart??origin))/HOUR),
      supplyC: phase==='preheat'?planningSupplyC(equipment,boost):normalSupplyC,
      brineC: equipment.brineC, floorOverrideMode: !native && phase === 'preheat' && schedule?.floorOverride ? 'on' : 'off',
      treatmentKey,
      fireplaceKgPerHour: fireplaceRate(equipment.fireplaceEvents ?? [], stepStart, stepStart + dt * HOUR),
      responseRatio: phase === 'reduction' && number(c.scenarioReductionScale) ? c.scenarioReductionScale
        : native ? null : response.ratio };
    // Current native integral/target readings describe the currently applied
    // phase only. They are not evidence about an unexecuted tariff threshold.
    const nativeProjection = equipment.observedPhase === phase ? projected
      : { integral: null, supplyShortfallC: null, nativeCompressorDemand: null };
    const nativeCompressorDemand = nativeProjection.nativeCompressorDemand;
    const duty = predictEquipmentDuty(model, before, { ...inputs, nativeCompressorDemand }, dt);
    inputs.compressorDuty = clamp(Math.min(duty.compressorDuty + (c.scenarioDutyShift ?? 0), dutyLimit ?? 1), 0, 1);
    // Without an immediate start the compressor waits for the native integral.
    // A learned recovery response comes from recoveries under the same start
    // policy, so it already contains that wait and is not delayed again.
    let waitHours = 0;
    if (!native && phase === 'recovery' && !startPolicy && response.evidenceHours === null) {
      const delayHours = nativeRecoveryDelayHours({ setpointC: setpointSupplyC, indoorC: targetC,
        integralA1: c.compressorIntegralA1, hysteresisC: c.compressorHysteresisC });
      if (delayHours > 0) { waitHours = delayHours; inputs.compressorDuty *= clamp((inputs.phaseHours - delayHours) / dt, 0, 1); }
    }
    // A learned recovery response describes only the recovery span its episodes
    // covered, typically the start wait. Beyond that span and any modeled wait,
    // the unchanged native settings run at least as hard as Normal would from
    // the cycle's own, colder state.
    if (!native && phase === 'recovery' && number(dutyFloor)) {
      const beyond = clamp((inputs.phaseHours - Math.max(response.evidenceHours ?? 0, waitHours)) / dt, 0, 1);
      inputs.compressorDuty += Math.max(0, Math.min(dutyFloor, dutyLimit ?? 1) - inputs.compressorDuty) * beyond;
    }
    const preliminary = stepThermal(before, inputs, dt);
    const shortage = Math.max(0, targetC - preliminary.indoorC);
    const thresholdRisk = threshold !== null && nativeProjection.integral !== null
      ? clamp((threshold - nativeProjection.integral + 180) / 360, 0, 1) : 0;
    const hysteresisRisk = nativeProjection.supplyShortfallC !== null
      ? clamp((nativeProjection.supplyShortfallC - c.auxHysteresisC + 5) / 10, 0, 1) : 0;
    const capacityRisk = nativeProjection.nativeCompressorDemand === true
      ? Math.max(0, preliminary.compressorDuty - 0.85) * shortage : 0;
    // Do not hold cumulative historical deficit forever after it has recovered.
    const priorScale = phase === 'recovery' ? recoveryHeaterScale : auxiliaryScale;
    const priorRisk = preliminary.compressorDuty < 0.01 || priorScale === 0 ? 0
      : phase === 'recovery'
        ? clamp(Math.max(0, nativeState.indoorC - preliminary.indoorC) * 0.3 + Math.max(0, nativeState.reserveC - preliminary.reserveC) * 0.15, 0.03, 0.8)
      : phase === 'preheat' ? clamp(boost * 0.025, 0, 0.2) : 0;
    const projectedAt=origin+elapsed*HOUR;
    const policy=!native&&phase==='recovery'?recoveryPolicy({
      now:projectedAt,reductionEnd:schedule.reductionEnd,indoorC:before.indoorC,targetC,
      indoorTrendCPerHour,occupancy,equipment:{...equipment,
        indoorUncertaintyC:indoorUncertaintyAt(equipment,elapsed,projectedAt)},config:c,fallbackAt:recoveryFallbackAt,
      holdUntil:schedule.recoveryHoldUntil}):null;
    if (policy&&!policy.recoveryCompressorOnly) recoveryFallbackAt??=projectedAt;
    const compressorRecovery=policy?.recoveryCompressorOnly??false;
    const blocked = equipment.nativeAuxAllowed === false || !native && (phase === 'reduction' || phase === 'preheat') && equipment.h66Available || compressorRecovery;
    const nativeRisk = blocked ? 0 : Math.max(thresholdRisk, hysteresisRisk, capacityRisk);
    const risk = blocked ? 0 : Math.max(nativeRisk, priorRisk);
    const observedNormalAuxKw=!blocked&&(phase==='normal'||phase==='recovery')&&preliminary.compressorDuty>=.01?normalAuxiliaryKw:0;
    const auxCapacityKw = auxiliaryCapacityKw(c.auxRatedKw, c.auxStageKw);
    const auxKw = Math.min(auxCapacityKw, Math.max(observedNormalAuxKw, auxCapacityKw*nativeRisk*auxiliaryScale,
      blocked ? 0 : auxCapacityKw*priorRisk*priorScale)*(c.scenarioAuxScale??1) + (blocked ? 0 : repaymentKw));
    return { ...(auxKw === 0 ? preliminary : stepThermal(before, { ...inputs, auxKw }, dt)), auxKw,
      nativeProjection, auxiliaryRisk:Math.max(risk,observedNormalAuxKw/auxCapacityKw),
      source: sourceAt(inputs.supplyC),
      equipmentBasis: duty.basis, uncertaintyDuty: duty.uncertaintyDuty, recoveryCompressorOnly: compressorRecovery,
      recoveryHoldActive:policy?.recoveryHoldActive ?? false, recoveryHoldUntil:policy?.recoveryHoldUntil ?? null };
  };
  for (const interval of intervals) {
    if (!number(interval.start) || !number(interval.end) || interval.end <= interval.start
      || !number(interval.outdoorC) || !number(interval.price)
      || previousEnd !== null && interval.start !== previousEnd) throw new TypeError('Cycle intervals must be valid and continuous');
    previousEnd = interval.end;
    let time = interval.start;
    while (time < interval.end) {
      const boundaries = [...(schedule ? [schedule.preheatStart, schedule.preheatEnd, schedule.reductionStart, schedule.reductionEnd,
        schedule.recoveryHoldUntil ?? schedule.reductionEnd + c.recoveryHoldMinutes * 60_000] : []),
        ...['integral', 'shortfall'].map(projectionEnd).filter(number)];
      const returnAt = at(occupancy.returnAt);
      if (number(returnAt)) boundaries.push(returnAt);
      const end = Math.min(interval.end, time + STEP, ...boundaries.filter(v => v > time));
      const dt = (end - time) / HOUR;
      const requestedPhase = phaseAt(schedule, time);
      const holdEnded = !schedule || time >= (schedule.recoveryHoldUntil ?? schedule.reductionEnd + c.recoveryHoldMinutes * 60_000);
      const phase = requestedPhase === 'recovery' && recoveredAt !== null && holdEnded ? 'normal' : requestedPhase;
      const roomBoostC = phase === 'preheat' ? schedule.roomBoostC : 0;
      const projected = projection(elapsed + dt);
      // The Normal run of this tape records its steps; the action run reads them.
      const native = schedule && normalSteps ? normalSteps[step++] : predict(nativeState, 'normal', 0, interval, dt,
        referenceInitialState === undefined ? projected : projection(elapsed + dt, true), true);
      if (!schedule) normalSteps?.push(native);
      nativeState = { indoorC: native.indoorC, reserveC: native.reserveC, slabC: native.slabC ?? null };
      // After its evidenced start, recovery runs at least as hard as Normal
      // would from the same, colder state. Its learned extra response only
      // repays heat the cycle withheld: once repaid, extra recovery heat would
      // be unplanned storage credited against later prices without any
      // reduction having caused it.
      // A pump already at full load has nothing left for that repayment or for
      // extra preheat: the electric heater then supplies the repayment.
      let dutyLimit = null, dutyFloor = null, repaymentKw = 0;
      fullLoad = fullLoadAt(interval.outdoorC);
      if (schedule && phase === 'recovery') {
        const normal = predict(state, 'normal', 0, interval, dt, projected, true);
        const heatKw = normal.source.heatKw;
        const nativeHeatKw = native.compressorDuty * native.source.heatKw + native.auxKw;
        dutyLimit = heatKw > 0 ? Math.max(normal.compressorDuty, (Math.max(0, withheldHeatKwh) / dt + nativeHeatKw) / heatKw) : 1;
        dutyFloor = normal.compressorDuty;
        if (fullLoad > 0) {
          dutyLimit = dutyFloor + (1 - fullLoad) * Math.max(0, Math.min(1, dutyLimit) - dutyFloor);
          repaymentKw = fullLoad * Math.max(0, withheldHeatKwh) / dt;
        }
      } else if (phase === 'preheat' && fullLoad > 0) dutyLimit = native.compressorDuty + (1 - fullLoad) * (1 - native.compressorDuty);
      const prediction = schedule ? predict(state, phase, roomBoostC, interval, dt, projected, false, dutyLimit, dutyFloor, repaymentKw) : native;
      if (schedule) withheldHeatKwh += (native.compressorDuty * native.source.heatKw + native.auxKw
        - prediction.compressorDuty * prediction.source.heatKw - prediction.auxKw) * dt;
      indoorTrendCPerHour=(prediction.indoorC-state.indoorC)/dt;
      state = { indoorC: prediction.indoorC, reserveC: prediction.reserveC, slabC: prediction.slabC ?? null };
      elapsed += dt;
      const sourceUncertaintyC = indoorUncertaintyAt(equipment,elapsed,end);
      // A reduction whose learned response shows the pump held off delivers no
      // uncertain heat. An unknown response may still heat like Normal.
      const coastHours = coastShare * hoursWithin(origin, end, schedule?.reductionStart, schedule?.reductionEnd);
      const phaseStart = phase === 'preheat' ? schedule.preheatStart : phase === 'reduction' ? schedule.reductionStart : schedule?.reductionEnd;
      const unproven = phase !== 'normal' && !actionEvidenceReady(model, phase, Math.max(0, (end - phaseStart) / HOUR),
        schedule.treatmentKey ?? 'normal', roomBoostC);
      // Error accumulated over earlier steps persists: a later step with better
      // known inputs (a proven phase, known solar) does not narrow the allowance.
      const previousUncertaintyC = uncertaintyC;
      uncertaintyC = sourceUncertaintyC === null ? null : sourceUncertaintyC + forecastUncertaintyC(model, {
        heatHours: Math.max(0, elapsed - coastHours), coastHours,
        unprovenHours: unproven ? Math.max(0, hoursWithin(origin, end, schedule.preheatStart, Infinity) - coastHours) : 0,
        indoorC: state.indoorC, outdoorC: interval.outdoorC,
        source: prediction.source, solarRadiationWm2: interval.solarRadiationWm2,
        fireplaceKgPerHour: fireplaceRate(equipment.fireplaceEvents ?? [], origin, end) });
      if (uncertaintyC !== null && number(previousUncertaintyC)) uncertaintyC = Math.max(uncertaintyC, previousUncertaintyC);
      const duty = prediction.compressorDuty, auxKw = prediction.auxKw;
      const source = prediction.source;
      // Manufacturer electrical input already includes its test-boundary pumps.
      // DHW production and recirculation are outside this space-heating cost boundary.
      const kw = source.electricalKw * duty * (c.scenarioElectricalScale ?? 1) + auxKw
        + (source.pumpsIncluded ? 0 : c.circulationKw * duty);
      const kwh = kw * dt, cents = kwh * interval.price;
      const spaceHeatingPowerKw = kw;
      spaceHeatingKwh+=spaceHeatingPowerKw*dt;spaceHeatingCostCents+=spaceHeatingPowerKw*dt*interval.price;
      costCents += cents; electricityKwh += kwh; auxiliaryKwh += auxKw * dt;
      absoluteCostCents += Math.abs(cents);
      if (phase === 'recovery') { recoveryCostCents += cents; recoveryEnergyKwh += kwh; recoveryAuxKwh += auxKw * dt; }
      if (phase === 'preheat') preheatCostCents += cents;
      const occupied = occupancy.mode !== 'away' || number(at(occupancy.returnAt)) && end >= at(occupancy.returnAt);
      if (occupied) {
        const delta = state.indoorC - targetC, cost = delta * delta * dt;
        discomfort[delta > 0 ? 'hot' : 'cold'] += cost;
        penalty += cost;
        if (schedule && phase !== 'normal' && sourceUncertaintyC !== null) {
          const lower = targetC - maxDropC, upper = targetC + maxRiseC;
          // Less delivered heat cannot make the house warmer than Normal, and
          // more delivered heat cannot make it colder. Each phase is tested
          // against the limit it pushes towards, and against any limit the
          // predicted room temperature moves towards relative to Normal. An
          // excursion Normal operation would share is not caused by the action.
          // The hard limits apply to the predicted path. Neither model error nor
          // the allowance of a missing room's estimate is added here: the
          // delivered-heat guard re-predicts from each fresh indoor average and
          // ends the treatment before its own stop path crosses a limit. Both
          // widen the reported envelope, and model error the economic stress
          // scenarios. An estimate without an allowance is still refused.
          const actionDeltaC = state.indoorC - nativeState.indoorC;
          if ((phase !== 'preheat' || actionDeltaC < 0) && state.indoorC < lower) {
            severe = true; violation('indoor-drop-limit', end, state.indoorC, lower, lower - state.indoorC);
          }
          if ((phase === 'preheat' || actionDeltaC > 0) && state.indoorC > upper) {
            severe = true; violation('indoor-rise-limit', end, state.indoorC, upper, state.indoorC - upper);
          }
        }
      }
      if (schedule && phase !== 'normal' && uncertaintyC === null) {
        severe = true;
        violation(number(equipment.indoorEstimateValidUntil) && end > equipment.indoorEstimateValidUntil
          ? 'indoor-estimate-expired' : 'indoor-uncertainty-unavailable', end, null, null);
      }
      if (phase === 'preheat' && (!source.withinPlanningRange || !number(equipment.supplyC))) {
        severe = true; violation('preheat-source-range', end, source.supplyC, null);
      }
      if (captureTrajectory) trajectory.push({ at: end, phase, requestedPhase, ...state, integral: prediction.nativeProjection.integral,
        supplyShortfallC: prediction.nativeProjection.supplyShortfallC, nativeCompressorDemand: prediction.nativeProjection.nativeCompressorDemand,
        sourceEstimate: prediction.source, auxiliaryRisk: prediction.auxiliaryRisk, powerKw: kw, spaceHeatingPowerKw, auxiliaryKw: auxKw,
        equipmentBasis: prediction.equipmentBasis, uncertaintyDuty: prediction.uncertaintyDuty,
        recoveryCompressorOnly: prediction.recoveryCompressorOnly,
        recoveryHoldActive: prediction.recoveryHoldActive, recoveryHoldUntil: prediction.recoveryHoldUntil,
        compressorDuty: duty, durationHours: dt, electricityKwh: kwh, costCents: cents, uncertaintyC });
      if (phase === 'recovery') {
        recoverySettledHours = settledAgainst(state, nativeState, sourceUncertaintyC) ? recoverySettledHours + dt : 0;
        if (recoverySettledHours >= 1) recoveredAt = end;
      }
      time = end;
    }
  }
  // Retain physical/accounting state before the optional terminal estimate.
  // A subsequent chunk must never turn a previous tail estimate into spending.
  const lastPrice = intervals.at(-1)?.price ?? continuation?.lastPrice ?? null;
  const next = resumable ? { version: CYCLE_EVALUATION_CONTINUATION_VERSION, binding, finalized: Boolean(includeTail),
    origin, previousEnd, elapsed, state: { ...state }, nativeState: { ...nativeState },
    totals: { costCents, electricityKwh, auxiliaryKwh, recoveryCostCents, preheatCostCents, absoluteCostCents,
      recoveryEnergyKwh, recoveryAuxKwh, spaceHeatingCostCents, spaceHeatingKwh, penalty },
    discomfort: { ...discomfort }, severe, uncertaintyC, recoverySettledHours, recoveredAt, recoveryFallbackAt,
    indoorTrendCPerHour, withheldHeatKwh, fullLoad, lastPrice,
    violations: [...violations.values()].map(entry => ({ ...entry })) } : null;
  // Occupied limits resume at the declared return. When known prices end before
  // it, ordinary heating has only the time in between to bring the room back.
  // The pump does not react to the room, so a deep shortage takes days. This is
  // a forecast rule: a streamed assessment of an observed cycle does not apply it.
  let returnIndoorC = null;
  const returnAt = at(occupancy.returnAt), lowerC = targetC - maxDropC;
  if (includeTail && !resumable && schedule && occupancy.mode === 'away' && number(returnAt) && previousEnd !== null && returnAt > previousEnd) {
    returnIndoorC = state.indoorC;
    if (state.indoorC < lowerC) {
      // The last known day's average weather stands in for the unknown days.
      const known = intervals.filter(row => row.end > previousEnd - 24 * HOUR);
      const hours = known.reduce((sum, row) => sum + row.end - row.start, 0);
      const weather = { outdoorC: known.reduce((sum, row) => sum + row.outdoorC * (row.end - row.start), 0) / hours, solarRadiationWm2: null };
      const until = Math.min(returnAt, previousEnd + RETURN_OUTLOOK_MS);
      let room = { ...state };
      for (let time = previousEnd; time < until && room.indoorC < lowerC;) {
        const dt = Math.min(until - time, HOUR) / HOUR;
        const { indoorC, reserveC, slabC } = predict(room, 'normal', 0, weather, dt, projection(elapsed + dt), true);
        room = { indoorC, reserveC, slabC: slabC ?? null };
        elapsed += dt; time += dt * HOUR;
      }
      returnIndoorC = room.indoorC;
      if (returnIndoorC < lowerC) {
        severe = true; violation('indoor-drop-limit', returnAt, returnIndoorC, lowerC, lowerC - returnIndoorC);
      }
    }
  }
  // Explicitly price an unsettled thermal tail; this is not evidence that recovery completed.
  const heatGap = storedHeatGap(model, nativeState, state);
  const deficitKwh = schedule ? Math.max(0, heatGap.roomKwh) + Math.max(0, heatGap.reserveKwh) : 0;
  const terminalSource = estimateHeatPumpPerformance({ ...model.performance, supplyC: normalSupplyC, brineC: equipment.brineC });
  const slabDebtKwh = Math.max(0, heatGap.slabKwh);
  const terminalKwh = includeTail ? (deficitKwh + slabDebtKwh) * (fullLoad + (1 - fullLoad) / Math.max(1, terminalSource.cop))
    * (c.scenarioElectricalScale ?? 1) : 0;
  // Remaining thermal debt belongs beyond the forecast boundary. Value it at
  // the last available quote, equally for every compared path. Charging it at
  // an earlier peak can erase the very benefit of recovering after that peak.
  // This remains an explicit estimate, not a future quote or realized saving.
  const terminalPrice = Math.max(0, lastPrice ?? 0);
  const terminalCostCents = terminalKwh * terminalPrice;
  costCents += terminalCostCents;
  const uncertaintyCents = Math.max(5, (absoluteCostCents + Math.abs(terminalCostCents)) * (model.energy?.relativeUncertainty ?? 0.5)
    + (equipment.h66Available ? 0 : auxiliaryKwh * terminalPrice * 0.5));
  const result = { costCents, electricityKwh, auxiliaryKwh, recoveryCostCents, recoveryEnergyKwh, recoveryAuxKwh, preheatCostCents,
    penalty, discomfort, score: costCents + penalty * 17.5, severe, endState: state, terminalKwh, terminalCostCents,spaceHeatingCostCents,spaceHeatingKwh,
    uncertaintyCents, trajectory, recoveredAt, ...(returnIndoorC === null ? {} : { returnIndoorC }), nativeEndState: nativeState,
    violations: [...violations.values()].map(({ excess, ...entry }) => entry),
    integralBasis: 'Native trend projection is limited to its observed span and phase; later native demand is estimated',
    auxiliaryBasis: 'Estimated space-heating auxiliary risk; DHW costs need separate observed attribution',
    basis: 'estimated-space-heating-only; matched DHW service is not established', completeRecoveryPredicted: schedule === null || recoveredAt !== null };
  return { result, continuation: next };
}

/** Squared indoor deviation (°C²h) beyond what Normal heating itself would cause. */
function excessDiscomfort(prediction, referencePrediction) {
  return Object.entries(prediction.discomfort).reduce((sum, [direction, value]) =>
    sum + Math.max(0, value - referencePrediction.discomfort[direction]), 0);
}

/** Amount by which a stress case of an accepted plan may exceed a temperature
 * limit. A single sensor step moves the prediction that much and would otherwise
 * change the plan back and forth. The predicted path itself gets no allowance. */
const KEPT_PLAN_TOLERANCE_C = .05;

/** Shared selection, pending-plan and continuation comparison. Scenarios use
 * the same physical error on both independently simulated action paths.
 * `accepted` keeps a planned cycle until it is expected to lose at least the
 * change margin, so noise around break-even cannot cancel and replan it. */
export function economicAdmission({ prediction, referencePrediction, args, schedule, reference = null, settings = {}, continuing = false, accepted = false }) {
  heatingStrategy(settings.savingsStrategy);
  const policy = heatingEconomics(args.config);
  const benefitCents = referencePrediction.costCents - prediction.costCents;
  let lowerBenefitCents = benefitCents;
  let unsafe = prediction.severe;
  const electricalUncertainty = planningElectricalUncertainty(args.model.performance, args.equipment);
  for (const direction of [-1, 1]) {
    const scenario = { ...args, captureTrajectory: false,
      model: { ...args.model, parameters: { ...args.model.parameters,
        hydronicCPerKwh: clamp(hydronicGain(args.model) * (1 - direction * HOUSE_STRESS.relative), ...THERMAL_PARAMETER_BOUNDS.hydronicCPerKwh),
        lossPerHour: clamp(args.model.parameters.lossPerHour * (1 + direction * HOUSE_STRESS.relative), ...THERMAL_PARAMETER_BOUNDS.lossPerHour) } },
      initialState: { ...args.initialState, reserveC: args.initialState.reserveC + direction * HOUSE_STRESS.storedHeatC,
        slabC: (args.initialState.slabC ?? args.initialState.reserveC) + direction * HOUSE_STRESS.storedHeatC },
      config: { ...args.config, scenarioElectricalScale: 1 + direction * electricalUncertainty,
        scenarioAuxScale: 1 + direction * .5, scenarioDutyShift: direction * .08 } };
    const { prediction: action, referencePrediction: normal } = evaluateCyclePair({ ...scenario, schedule }, reference);
    lowerBenefitCents = Math.min(lowerBenefitCents, normal.costCents - action.costCents);
    unsafe ||= action.severe && !(accepted && action.violations.every(entry =>
      number(entry.value) && number(entry.limit) && Math.abs(entry.value - entry.limit) <= KEPT_PLAN_TOLERANCE_C));
  }
  // A floor remains for unrepresented effects; this is a scenario envelope,
  // not a probabilistic confidence bound or a promise of metered savings.
  const uncertaintyCents = Math.max(policy.economicUncertaintyFloorCents, benefitCents - lowerBenefitCents);
  lowerBenefitCents = benefitCents - uncertaintyCents;
  const discomfort = excessDiscomfort(prediction, referencePrediction);
  const activeHours = plan => plan ? Math.max(0, plan.reductionEnd - Math.max(args.intervals[0].start, plan.preheatStart)) / HOUR : 0;
  const extraHours = Math.max(0, activeHours(schedule) - activeHours(reference));
  const minimumCents = continuing ? Math.min(0,policy.minimumHomeBenefitCents) : policy.minimumHomeBenefitCents;
  const discomfortCents = discomfort * policy.homeDiscomfortCentsPerDegreeSquaredHour;
  const burdenCents = policy.cycleHourCostCents * extraHours + (!continuing && schedule && !reference ? policy.cycleStartCostCents : 0);
  const hurdleCents = minimumCents + discomfortCents + burdenCents;
  // Conservative saving net of the comfort and burden preferences. Selection
  // maximises it, so deeper deviation is chosen only where it still pays.
  const netBenefitCents = lowerBenefitCents - discomfortCents - burdenCents;
  return { admitted: !unsafe && lowerBenefitCents > hurdleCents - (accepted ? SCHEDULE_CHANGE_MARGIN_CENTS : 0), benefitCents, lowerBenefitCents, netBenefitCents,
    uncertaintyCents, minimumCents, discomfortCents, burdenCents, hurdleCents, unsafe,
    basis: 'Paired physical stress scenarios; estimated space-heating costs, not measured whole-house savings.' };
}

export function validatedReductionHours(model, schedule = null) {
  const treatmentKey = schedule?.treatmentKey ?? equipmentResponseEstimate(model, 'reduction')?.treatmentKey
    ?? model?.forecastValidation?.treatmentKey ?? 'reduction-only-v1';
  const phase = equipmentResponseEstimate(model, 'reduction', treatmentKey)?.validation
    ?? model?.equipmentResponse?.validation?.phases?.reduction;
  const advance = forecastEvidence(model, { treatmentKey, roomBoostC: schedule?.roomBoostC ?? 0,
    preheatHours: schedule ? (schedule.preheatEnd-schedule.preheatStart)/HOUR : 0 });
  return actionEvidenceReady(model, 'reduction', 0, treatmentKey) && advance.accepted
    && number(phase?.maxDurationHours) && number(advance.maxReductionHours)
    ? Math.min(phase.maxDurationHours, advance.maxReductionHours) : 0;
}

function validatedRoomBoost(model) {
  return actionEvidenceReady(model,'preheat')
    ? model.equipmentResponse.validation.phases.preheat.maxRoomBoostC??0 : 0;
}

function preheatEvidenceReady(model, schedule) {
  const durationHours = (schedule.preheatEnd - schedule.preheatStart) / HOUR;
  return actionEvidenceReady(model, 'preheat', durationHours, schedule.treatmentKey,schedule.roomBoostC)
    && number(schedule.roomBoostC) && schedule.roomBoostC >= 0;
}

function selectedReadiness(readiness, model, schedule) {
  const duration = (schedule.reductionEnd-schedule.reductionStart)/HOUR;
  const responseValidated = actionEvidenceReady(model, 'reduction', duration, schedule.treatmentKey);
  const advance = forecastEvidence(model, { treatmentKey: schedule.treatmentKey, roomBoostC: schedule.roomBoostC ?? 0,
    preheatHours: (schedule.preheatEnd-schedule.preheatStart)/HOUR });
  const advanceValidated = advance.accepted === true && duration <= advance.maxReductionHours;
  const actionValidated = responseValidated && advanceValidated
    && (readiness.fireplaceValidated || !readiness.reasons.includes('awaiting-fireplace-response-evidence'))
    && (schedule.preheatEnd === schedule.preheatStart || preheatEvidenceReady(model, schedule));
  const reasons = readiness.reasons.filter(reason => !['awaiting-held-out-tariff-response',
    'awaiting-frozen-advance-cycle-predictions', 'awaiting-held-out-matching-treatment'].includes(reason));
  if (!responseValidated) reasons.push('awaiting-held-out-tariff-response');
  if (!advanceValidated) reasons.push('awaiting-frozen-advance-cycle-predictions');
  if (!actionValidated) reasons.push('awaiting-held-out-matching-treatment');
  return { ...readiness, responseValidated, advanceValidated, actionValidated, reasons };
}

export function trialEnvelope({ schedule, initialState, targetC, intervals, model, config = {}, occupancy = {}, maxDropC = COMFORT_DEFAULTS.maxDropC,
  maxRiseC = COMFORT_DEFAULTS.maxRiseC, equipment = {}, assessCost = true, costContext }) {
  config = { ...CONTROL_DEFAULTS, ...config };
  const stepThermal = thermalStepper(model);
  if (!cycleForecastCovered(intervals, schedule)) return { available: false, reason: 'forecast-coverage-lost',
    comfortSafe: false, coldSafe: false, hotSafe: false, costExposureCents: null };
  const normalSupplyC = planningSupplyC(equipment);
  const duration = Math.max(0,(schedule.reductionEnd - schedule.reductionStart)/HOUR);
  const weather = intervals.filter(i => i.end > schedule.reductionStart && i.start < schedule.reductionEnd);
  const coldest = Math.min(...weather.map(i => i.outdoorC));
  // A stress scenario, not a confidence interval: no compressor/solar heat during
  // reduction and at least twice the fitted heat loss (bounded by the prior).
  const coolingRate = Math.max(0.04, 2 * (model.parameters?.lossPerHour ?? 0.018))
    * Math.max(0, initialState.indoorC-coldest);
  const sourceUncertaintyC = indoorUncertaintyAt(equipment,(schedule.reductionEnd-intervals[0].start)/HOUR,schedule.reductionEnd);
  const floorC = sourceUncertaintyC === null ? null : initialState.indoorC-coolingRate*duration-0.15-sourceUncertaintyC;
  const occupied = occupancy.mode !== 'away' || number(at(occupancy.returnAt)) && at(occupancy.returnAt) <= schedule.reductionEnd + 2*HOUR;
  // Away leaves the minimum temperature to native pump protection. Occupied
  // comfort returns at the declared return time, including the recovery window.
  const coldSafe = number(floorC) && weather.length > 0 && (!occupied || floorC >= targetC-maxDropC);
  const preheatHours=Math.max(0,(schedule.preheatEnd-schedule.preheatStart)/HOUR);
  let hotSafe = true, hotPeakC = initialState.indoorC, hotPeakAt = intervals[0]?.start ?? null,
    hotStressHours = 0, hotStressReason = null;
  const hasPreheat = preheatHours > 0 || schedule.floorOverride === true || schedule.roomBoostC > 0;
  if (hasPreheat) {
    const start = intervals[0]?.start;
    const invalidFloor = schedule.floorOverride && (!model.floor?.enabled || model.floor.capacityBudgetExceeded
      || !['capacityKwhPerC', 'nativeCapacityKwhPerC', 'exchangeKwPerC'].every(key => number(model.floor[key]) && model.floor[key] > 0)
      || ['partial', 'unknown'].includes(equipment.floorOverrideMode)
      || equipment.floorOverrideAvailable !== true);
    if (invalidFloor || !number(start)) {
      hotSafe = false; hotStressReason = invalidFloor ? 'unavailable-or-uncertain-floor-treatment' : 'missing-hot-stress-weather';
    } else {
      let stressed = { ...initialState, reserveC: initialState.reserveC ?? initialState.indoorC,
        slabC: initialState.slabC ?? initialState.indoorC };
      let native = { ...stressed }, cursor = start, lastExcess = 0, decliningHours = 0;
      const minimumEnd = Math.max(start, schedule.reductionEnd) + 2 * HOUR;
      const slowHours = Math.max(model.parameters.reserveTimeHours,
        model.floor?.enabled ? model.floor.capacityKwhPerC / model.floor.exchangeKwPerC : 0);
      const endLimit = Math.max(minimumEnd, Math.max(start, schedule.preheatEnd) + Math.min(48, Math.max(2, 2 * slowHours)) * HOUR);
      const initialSourceUncertaintyC = indoorUncertaintyAt(equipment,0,start);
      if (occupancy.mode !== 'away' && (!number(initialState.indoorC) || initialSourceUncertaintyC === null
        || initialState.indoorC + 0.15 > targetC + maxRiseC)) {
        hotSafe = false; hotStressReason = 'preheat-stress-indoor-upper-limit';
      }
      for (const interval of intervals) {
        if (interval.start !== cursor || !number(interval.outdoorC)) break;
        const end = Math.min(interval.end, endLimit);
        while (cursor < end) {
          const stepEnd = Math.min(end, cursor + STEP,
            ...[schedule.preheatStart, schedule.preheatEnd].filter(boundary => boundary > cursor));
          const dt = (stepEnd - cursor) / HOUR, charging = cursor >= schedule.preheatStart && cursor < schedule.preheatEnd;
          const supplyC = charging ? planningSupplyC(equipment, schedule.roomBoostC ?? 0) : normalSupplyC;
          const source = estimateHeatPumpPerformance({ ...model.performance, supplyC, brineC: equipment.brineC });
          if (charging && !source.withinPlanningRange) { hotSafe = false; hotStressReason = 'unsupported-preheat-source-temperature'; }
          const inputs = { outdoorC: interval.outdoorC, solarRadiationWm2: interval.solarRadiationWm2,
            fireplaceKgPerHour: fireplaceRate(equipment.fireplaceEvents ?? [], cursor, stepEnd),
            targetC, phase: 'normal', supplyC, brineC: equipment.brineC,
            floorOverrideMode: charging && schedule.floorOverride ? 'on' : 'off', treatmentKey: 'normal',
            ...(charging ? { compressorDuty: 1, auxKw: equipment.nativeAuxAllowed === false || equipment.h66Available ? 0 : auxiliaryCapacityKw(config.auxRatedKw, config.auxStageKw) }
              : { auxKw: 0 }) };
          // Normal demand after release avoids inventing continuous maximum heat.
          // The charged states persist, allowing their delayed indoor peak to emerge.
          const previousIndoorC = stressed.indoorC;
          stressed = stepThermal(stressed, inputs, dt);
          native = stepThermal(native, { ...inputs, supplyC: normalSupplyC,
            compressorDuty: undefined, auxKw: 0, floorOverrideMode: 'off' }, dt);
          hotStressHours += dt;
          const excess = stressed.indoorC - native.indoorC;
          decliningHours = !charging && excess <= lastExcess + 0.001
            && stressed.indoorC <= previousIndoorC + 0.001 ? decliningHours + dt : 0;
          lastExcess = excess;
          if (stressed.indoorC > hotPeakC) { hotPeakC = stressed.indoorC; hotPeakAt = stepEnd; }
          const occupiedAt = occupancy.mode !== 'away' || number(at(occupancy.returnAt)) && at(occupancy.returnAt) <= stepEnd;
          const hotSourceUncertaintyC = indoorUncertaintyAt(equipment,hotStressHours,stepEnd);
          if (hotSourceUncertaintyC === null) {
            hotSafe = false; hotStressReason = 'preheat-stress-indoor-estimate-unavailable';
          } else if (occupiedAt && (!number(stressed.indoorC)
            || stressed.indoorC + 0.15 > targetC + maxRiseC)) {
            hotSafe = false; hotStressReason = 'preheat-stress-indoor-upper-limit';
          }
          cursor = stepEnd;
          // A peak is covered only after at least two post-reduction hours and
          // one full hour without increasing extra warmth relative to native.
          if (cursor >= minimumEnd && decliningHours >= 1) break;
        }
        if (cursor >= endLimit || cursor >= minimumEnd && decliningHours >= 1) break;
      }
      if (cursor < minimumEnd || decliningHours < 1) {
        hotSafe = false; hotStressReason ??= 'delayed-preheat-peak-not-covered';
      }
    }
  }
  const cost = assessCost && coldSafe && hotSafe ? trialCostExposure({ schedule, initialState, targetC, intervals, model, config,
    occupancy, maxDropC, maxRiseC, equipment, costContext }) : { costExposureCents: null, foregoneIncomeCents: null };
  return { available: true, comfortSafe: coldSafe && hotSafe, coldSafe, hotSafe, floorC, ...cost,
    hotPeakC, hotPeakAt, hotStressHours, hotStressReason,
    basis: 'No-heat cold stress plus full compressor/rated permitted AUX during preheat and native demand afterward; weighted indoor limits include source uncertainty, and delayed peaks and fixed slab routing remain estimated.' };
}

/** Complete-cycle incremental exposure. Every physical scenario is applied to
 * both alternatives; ordinary heating is not charged again as trial spending.
 * Unknown reduction response spans unchanged demand through complete suppression.
 * These are engineering scenarios, never calibrated confidence bounds. */
export function trialCostScenarios(args) {
  const electricalUncertainty = planningElectricalUncertainty(args.model.performance, args.equipment);
  return [-1, 0, 1].map(direction => ({ ...args, direction,
    model: { ...args.model, parameters: { ...args.model.parameters,
      hydronicCPerKwh: clamp(hydronicGain(args.model) * (1 - direction * HOUSE_STRESS.relative), ...THERMAL_PARAMETER_BOUNDS.hydronicCPerKwh),
      lossPerHour: clamp(args.model.parameters.lossPerHour * (1 + direction * HOUSE_STRESS.relative), ...THERMAL_PARAMETER_BOUNDS.lossPerHour) } },
    initialState: { ...args.initialState, reserveC: (args.initialState.reserveC ?? args.initialState.indoorC) + direction * HOUSE_STRESS.storedHeatC,
      slabC: number(args.initialState.slabC) ? args.initialState.slabC + direction * HOUSE_STRESS.storedHeatC : null },
    config: { ...args.config, scenarioElectricalScale: 1 + direction * electricalUncertainty,
      scenarioAuxScale: 1 + direction * .5 } }));
}

export function trialCostExposure(args) {
  const floor = args.model.floor;
  if (floor?.enabled && (floor.capacityBudgetExceeded
    || !['capacityKwhPerC', 'nativeCapacityKwhPerC', 'exchangeKwPerC'].every(key => number(floor[key]) && floor[key] > 0)
    || !number(floor.groundLossKwPerC) || floor.groundLossKwPerC < 0))
    return { costExposureCents: null, foregoneIncomeCents: null, costBasis: 'Unavailable: invalid physical floor model.' };
  const context = args.costContext;
  const knownState = state => number(state?.indoorC) && number(state?.reserveC)
    && (!floor?.enabled || number(state?.slabC));
  if (context !== undefined && (!context || context.through !== args.intervals[0]?.start
    || !Array.isArray(context.scenarios) || context.scenarios.length !== 3
    || context.scenarios.some((item, index) => item.direction !== index - 1 || !knownState(item.actualState)
      || !knownState(item.referenceState) || !number(item.actualCostCents) || !number(item.referenceCostCents)
      || !number(item.foregoneIncomeCents) || item.foregoneIncomeCents < 0
      || !number(item.electricalScale) || item.electricalScale <= 0
      || !number(item.auxiliaryScale) || item.auxiliaryScale <= 0)))
    return { costExposureCents: null, foregoneIncomeCents: null, costBasis: 'Unavailable: incomplete or stale full-cycle cost prefix.' };
  let costExposureCents = 0, foregoneIncomeCents = 0;
  for (const original of trialCostScenarios(args)) {
    const prefix = context?.scenarios[original.direction + 1];
    const scenario = prefix ? { ...original, initialState: { ...prefix.actualState, integral: args.initialState.integral },
      referenceInitialState: prefix.referenceState, config: { ...original.config,
        scenarioElectricalScale: prefix.electricalScale, scenarioAuxScale: prefix.auxiliaryScale } } : original;
    for (const scale of [0, 1]) {
      const { prediction: action, referencePrediction: reference } = evaluateCyclePair({ ...scenario,
        config: { ...scenario.config, scenarioReductionScale: scale } }, null, { initialState: prefix?.referenceState ?? scenario.initialState });
      costExposureCents = Math.max(costExposureCents,
        (prefix ? prefix.actualCostCents - prefix.referenceCostCents : 0) + action.costCents - reference.costCents);
      const lost = reference.trajectory.reduce((sum, row) => {
        // Evaluate on each trajectory's real boundaries: schedule and recovery
        // transitions need not align with a market interval or the reference.
        const start = Math.max(row.at - row.durationHours * HOUR, args.schedule.reductionStart);
        const end = Math.min(row.at, args.schedule.reductionEnd);
        if (end <= start) return sum;
        const quote = args.intervals.find(interval => interval.start <= start && interval.end > start);
        if (!quote || quote.price >= 0) return sum;
        const actionKwh = action.trajectory.reduce((energy, step) => energy + step.powerKw
          * Math.max(0, Math.min(step.at, end) - Math.max(step.at - step.durationHours * HOUR, start)) / HOUR, 0);
        return sum + Math.max(0, row.powerKw * (end - start) / HOUR - actionKwh) * -quote.price;
      }, 0);
      foregoneIncomeCents = Math.max(foregoneIncomeCents, (prefix?.foregoneIncomeCents ?? 0) + lost);
    }
  }
  return { costExposureCents: Math.max(costExposureCents, foregoneIncomeCents), foregoneIncomeCents,
    costBasis: 'Maximum additional space-heating cycle cost across paired physical/reduction-response scenarios, including priced thermal debt; not predicted spending.' };
}

/** Recheck the exact promised schedule using current evidence before commanding it. */
export function revalidatePlan({ plan, now, observations, prices, forecast, checkpoint, settings,
  config = {}, thermalState, equipment = {}, trialBudgetRemainingCents = 0, accepted = false }) {
  const c = { ...CONTROL_DEFAULTS, ...config }, model = checkpoint?.model;
  const rejected = reason => ({ valid:false, reason });
  const trialBlock = automaticTrialBlock(c, equipment);
  if (plan?.trial && plan.userTrial?.limits?.maxTrialCostCents === undefined && trialBlock) return rejected(trialBlock);
  if (!plan?.schedule || plan.schedule.reductionEnd <= now) return rejected('scheduled-cycle-expired');
  if (Array.isArray(equipment.fireplaceEvents)) equipment = { ...equipment,
    fireplaceRelevant: fireplaceInfluence(equipment.fireplaceEvents, now, {
      gainCPerKg: model?.parameters?.fireplaceCPerKg, gainUncertaintyCPerKg: fireplaceGainUncertainty(model) }).relevant };
  if ((equipment.externalChangeRevision??0)!==(plan.equipment?.externalChangeRevision??0))
    return rejected('scheduled-cycle-native-settings-changed');
  if (!number(observations.indoor?.value) || observations.indoor.stale
    || !number(observations.indoor.observedAt) || observations.indoor.observedAt > now)
    return rejected('scheduled-cycle-observations-stale');
  const targetC = settings.comfort.targetC ?? checkpoint.baselineC ?? plan.targetC;
  if (!number(targetC)) return rejected('scheduled-cycle-target-unavailable');
  const readiness = learningReadiness(checkpoint,c,equipment), duration = (plan.schedule.reductionEnd-plan.schedule.reductionStart)/HOUR;
  const configuredMaximum = reductionDurationCeiling(c, settings, equipment);
  const roomOptions = preheatRoomOptions(equipment, c);
  if (duration > configuredMaximum || plan.schedule.preheatEnd - plan.schedule.preheatStart > c.maxPreheatHours * HOUR
    || plan.schedule.roomSettingC != null && !roomOptions.some(option =>
      option.roomSettingC === plan.schedule.roomSettingC && option.roomBoostC === plan.schedule.roomBoostC))
    return rejected('scheduled-cycle-outside-current-limits');
  const initialPlanning = readiness.initialReady;
  const preheatTrial = plan.trial && readiness.trialReady
    && plan.schedule.preheatEnd-plan.schedule.preheatStart<=c.maxPreheatHours*HOUR;
  if (plan.schedule.preheatEnd > plan.schedule.preheatStart && (!equipment.preheatAvailable || plan.schedule.floorOverride && !equipment.floorOverrideAvailable || !preheatTrial
    && !initialPlanning && !preheatEvidenceReady(model, plan.schedule)))
    return rejected('scheduled-preheat-evidence-unavailable');
  if (!plan.trial && !initialPlanning && (!readiness.actionValidated || duration > validatedReductionHours(model)
    || !actionEvidenceReady(model, 'reduction', duration, plan.schedule.treatmentKey)))
    return rejected('scheduled-cycle-response-evidence-unavailable');
  const intervals = forecastIntervals(prices,forecast,now);
  if (!cycleForecastCovered(intervals, plan.schedule, now))
    return rejected('scheduled-cycle-forecast-coverage-lost');
  const initialState = { ...homePlanningState(model, observations.indoor.value, intervals[0]?.outdoorC, intervals[0]?.solarRadiationWm2,thermalState),
    integral:equipment.integral };
  const args = { intervals, model, initialState, targetC, occupancy:settings.occupancy,
    maxDropC:settings.comfort.maxDropC, maxRiseC:settings.comfort.maxRiseC ?? COMFORT_DEFAULTS.maxRiseC, config:c, equipment };
  const { prediction, referencePrediction } = evaluateCyclePair({ ...args, schedule: plan.schedule }, plan.reference);
  const benefit = referencePrediction.costCents-prediction.costCents;
  const economics = economicAdmission({ prediction, referencePrediction, args, schedule: plan.schedule, reference: plan.reference, settings, accepted });
  const risk = economics.uncertaintyCents;
  const trialSafety=plan.trial?trialEnvelope({...args,schedule:plan.schedule}):null;
  if(plan.trial&&plan.trialOpportunityCostCents!=null&&(!number(plan.trialOpportunityCostCents)||plan.trialOpportunityCostCents<0))
    return rejected('scheduled-cycle-invalid-trial-allowance');
  const preheatSafety = !plan.trial && plan.schedule.preheatEnd > plan.schedule.preheatStart
    ? trialEnvelope({ ...args, schedule: plan.schedule, assessCost: false }) : null;
  if (preheatSafety && !preheatSafety.hotSafe) return rejected('scheduled-preheat-comfort-uncertain');
  const allowance=plan.trial?Math.max(0,-benefit,trialSafety.costExposureCents,plan.trialOpportunityCostCents??0):0;
  const opportunity = trialOpportunity({ schedule: plan.schedule, baseline: referencePrediction, equipment, initialState, intervals });
  if (plan.trial ? prediction.severe || !readiness.trialReady || !number(trialBudgetRemainingCents) || trialBudgetRemainingCents < 0 || duration > configuredMaximum || !opportunity.useful
    || !trialSafety.comfortSafe || !number(trialSafety.costExposureCents) || allowance > Math.min(c.maxTrialCostCents,trialBudgetRemainingCents)
    : !economics.admitted)
    return rejected('scheduled-cycle-no-longer-admissible');
  return {valid:true,plan:{...plan,...args,generatedAt:now,prediction,referencePrediction,
    readiness:selectedReadiness(readiness,model,plan.schedule),
    trialSafety:plan.trial?trialSafety:null,trialAllowanceCents:plan.trial?allowance:0,
    trialOpportunity:plan.trial?opportunity:null,
    estimatedBenefitCents:benefit,uncertaintyCents:risk,economics}};
}

/** Smallest advantage, in cents, that moves an accepted schedule. Smaller
 * differences come from forecast and measurement noise: over thirteen recorded
 * December days they moved plans back and forth without saving anything. */
export const SCHEDULE_CHANGE_MARGIN_CENTS = 1;
export const sameSchedule = (a, b) => ['preheatStart', 'preheatEnd', 'reductionStart', 'reductionEnd', 'roomBoostC'].every(key => (a[key] ?? 0) === (b[key] ?? 0))
  && Boolean(a.floorOverride) === Boolean(b.floorOverride);

/** `allowTrials: false` limits the search to savings cycles, as when an accepted
 * savings cycle is only being compared with better timings. */
export function chooseCycle({ now, observations, prices, forecast, checkpoint, settings, config = {}, thermalState,
  equipment = {}, trialBudgetRemainingCents = 0, incumbentPlan = null, allowTrials = true }) {
  const c = { ...CONTROL_DEFAULTS, ...config }, model = checkpoint?.model ?? initialAdaptiveModel(c);
  const startupTarget = equipment.observedPhase === 'normal' && settings.occupancy.mode === 'occupied'
    && !(equipment.fireplaceRelevant ?? equipment.fireplaceActive) ? observations.indoor?.value : null;
  const targetC = settings.comfort.targetC ?? checkpoint?.baselineC ?? startupTarget;
  const maxDropC = settings.comfort.maxDropC;
  const normal = reason => ({ action: 'normal', phase: 'normal', reasons: [reason], plan: null,
    comfort: { targetC: targetC ?? null, maxDropC, maxDropApplies: settings.occupancy.mode !== 'away' } });
  if (!number(observations.indoor?.value) || !number(observations.indoor.observedAt)
    || observations.indoor.observedAt > now) return normal('missing-or-stale-indoor');
  if (observations.indoor.stale === true) return normal('missing-or-stale-indoor');
  if (!number(targetC)) return normal('awaiting-normal-temperature-reference');
  if (Array.isArray(equipment.fireplaceEvents)) equipment = { ...equipment,
    fireplaceRelevant: fireplaceInfluence(equipment.fireplaceEvents, now, {
      gainCPerKg: model.parameters?.fireplaceCPerKg, gainUncertaintyCPerKg: fireplaceGainUncertainty(model) }).relevant };
  const intervals = forecastIntervals(prices, forecast, now);
  if (!intervals.length || intervals.at(-1).end - now < 4 * HOUR) return normal('missing-or-incomplete-price-weather-horizon');
  const initialState = { ...homePlanningState(model, observations.indoor.value, intervals[0]?.outdoorC, intervals[0]?.solarRadiationWm2,thermalState),
    integral: equipment.integral };
  const args = { intervals, model, initialState, targetC, occupancy: settings.occupancy,
    maxDropC, maxRiseC: settings.comfort.maxRiseC ?? COMFORT_DEFAULTS.maxRiseC, config: c, equipment };
  const evaluation = schedule => evaluateCycle({ ...args, schedule });
  const baseline = evaluation(null), candidates = [];
  const away = settings.occupancy.mode === 'away';
  const readiness = learningReadiness(checkpoint, c, equipment);
  const trialBlock = allowTrials ? automaticTrialBlock(c, equipment) : null;
  const canTrial = allowTrials && !trialBlock && readiness.trialReady && number(trialBudgetRemainingCents) && trialBudgetRemainingCents >= 0;
  const configuredMaximum = reductionDurationCeiling(c, settings, equipment);
  const testedMaximum = validatedReductionHours(model);
  const economicMaximum = readiness.initialReady ? configuredMaximum : readiness.actionValidated ? Math.min(configuredMaximum, testedMaximum) : 0;
  const trialMaximum = configuredMaximum;
  if (!economicMaximum && !canTrial)
    return { ...normal('awaiting-tariff-response-evidence'), readiness };
  const maxReduction = Math.max(economicMaximum, canTrial ? trialMaximum : 0);
  const durations = [...new Set([0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8, 12, 18, 24, economicMaximum, maxReduction])]
    .filter(d => d > 0 && d <= maxReduction).sort((a,b) => a-b);
  // Published price changes define useful starts without assuming hourly tariffs.
  const preheatTrialReady=canTrial;
  const trialPreheat=c.maxPreheatHours;
  const trialPreheatDurations=[.25,.5,.75,1,1.5,2,3,4,6,c.maxPreheatHours].filter(d=>d<=c.maxPreheatHours);
  const changes = intervals.filter((row, i) => i && row.price !== intervals[i-1].price
    && row.start < intervals.at(-1).end - RECOVERY_OUTLOOK_MS);
  const priceWindows=[...new Set([.25,.5,1,2,maxReduction])].filter(hours=>hours<=maxReduction);
  const priceAverage=(start,hours)=>intervals.reduce((sum,x)=>sum+x.price
    *Math.max(0,Math.min(x.end,start+hours*HOUR)-Math.max(x.start,start))/HOUR,0)/hours;
  const rankings=priceWindows.flatMap(hours=>[false,true].map(contrast=>changes.map(row=>({at:row.start,
    value:priceAverage(row.start,hours)-(contrast?priceAverage(row.start+hours*HOUR,2):0)}))
    .sort((a,b)=>b.value-a.value)));
  const highestPrice=changes.map(row=>({at:row.start,value:priceAverage(row.start,4)}))
    .sort((a,b)=>b.value-a.value).slice(0,24).map(row=>row.at);
  // Keep the largest price windows and a complementary set of short peaks and
  // recovery contrasts. Spread initial slots across hours, then fill unused
  // slots from adjacent changes; this is search allocation, not a control hold.
  const diverseStarts=[];
  for(const separated of [true,false])for(let rank=0;rank<changes.length&&diverseStarts.length<24;rank++)for(const ranking of rankings){
    const candidate=ranking[rank];
    if(candidate&&!diverseStarts.includes(candidate.at)
      &&(!separated||diverseStarts.every(t=>Math.abs(t-candidate.at)>=HOUR)))diverseStarts.push(candidate.at);
    if(diverseStarts.length===24)break;
  }
  const starts = [...new Set([now,...(preheatTrialReady?trialPreheatDurations.map(d=>now+d*HOUR):[]),
    ...highestPrice,...diverseStarts])].sort((a,b)=>a-b);
  const preheatOptions=[], normalRuns=new Map();
  let evaluatedCandidates=0, forecastRejected=0, comfortRejected=0;
  const rejectedExamples = new Map();
  const addCandidate=(schedule,duration)=>{
    // The search compares totals. Only trial opportunities and the chosen plan
    // need trajectories; hundreds of retained ones exhausted a worker's memory.
    const { prediction: result, referencePrediction } = evaluateCyclePair({ ...args, schedule, captureTrajectory: false }, null, { normalRuns });evaluatedCandidates++;
    const trialSafety=trialEnvelope({schedule,initialState,targetC,intervals,model,config:c,
      occupancy:settings.occupancy,maxDropC,maxRiseC:settings.comfort.maxRiseC ?? COMFORT_DEFAULTS.maxRiseC,equipment,assessCost:false});
    const option={schedule,result,referencePrediction,duration,trialSafety,firstActionAt:schedule.preheatStart};
    if (!result.severe)candidates.push(option);
    else {
      comfortRejected++;
      for (const entry of result.violations) {
        const key = entry.code;
        if (!rejectedExamples.has(key) && rejectedExamples.size < 12)
          rejectedExamples.set(key, { ...entry, reductionHours: duration });
      }
    }
    return option;
  };
  // A still-valid pending automatic schedule participates in the same fresh
  // economic and trial-opportunity comparison, even outside the bounded grid.
  let incumbent = null;
  if (incumbentPlan && !incumbentPlan.trial && !incumbentPlan.userTrial
    && Math.min(incumbentPlan.schedule?.preheatStart, incumbentPlan.schedule?.reductionStart) > now) {
    const checked = revalidatePlan({ plan: incumbentPlan, now, observations, prices, forecast,
      checkpoint, settings, config: c, thermalState, equipment, trialBudgetRemainingCents, accepted: true });
    if (checked.valid) incumbent = addCandidate(checked.plan.schedule,
      (checked.plan.schedule.reductionEnd-checked.plan.schedule.reductionStart)/HOUR);
  }
  // Evaluate every reduction first. Expand preheat around promising reductions
  // rather than multiplying the entire grid by every duration/boost combination.
  for (const reductionStart of starts) for (const duration of durations) {
    const reductionEnd=reductionStart+duration*HOUR,delay=(reductionStart-now)/HOUR;
    if (!cycleForecastCovered(intervals, { reductionEnd }, now)) { forecastRejected++; continue; }
    const option=addCandidate({preheatStart:reductionStart,preheatEnd:reductionStart,
      reductionStart,reductionEnd,roomBoostC:0,treatmentKey:'reduction-only-v1'},duration);
    const demandWindow=baseline.trajectory.filter(step=>step.at>reductionStart&&step.at<=reductionEnd+2*HOUR);
    const demandHours=demandWindow.reduce((sum,step)=>sum+step.durationHours,0);
    const continuingDemand=demandHours>0
      &&demandWindow.reduce((sum,step)=>sum+step.compressorDuty*step.durationHours,0)/demandHours>.1
      &&demandWindow.reduce((sum,step)=>sum+(step.compressorDuty>.05?step.durationHours:0),0)>=demandHours*.5;
    if (equipment.preheatAvailable && (!equipment.floorOverrideAvailable || model.floor?.enabled && !model.floor.capacityBudgetExceeded) && (readiness.initialReady||actionEvidenceReady(model,'preheat')||preheatTrialReady)&&delay>0&&continuingDemand)
      preheatOptions.push({...option,delay});
  }
  const ranked=[...preheatOptions].sort((a,b)=>a.result.costCents+Math.min(a.result.penalty,50)
    -b.result.costCents-Math.min(b.result.penalty,50));
  const bestByDuration=new Map(),bestByStart=new Map();
  for(const option of ranked){
    if(!bestByDuration.has(option.duration))bestByDuration.set(option.duration,option);
    if(!bestByStart.has(option.schedule.reductionStart)&&bestByStart.size<8)bestByStart.set(option.schedule.reductionStart,option);
  }
  const expansions=[...new Set([...ranked.slice(0,8),...bestByDuration.values(),...bestByStart.values(),...preheatOptions.filter(o=>
    trialPreheatDurations.some(d=>o.schedule.reductionStart===now+d*HOUR)&&o.duration<=trialMaximum).slice(0,4)])];
  for (const option of expansions) {
    const preheats=[...new Set([...(readiness.initialReady||actionEvidenceReady(model,'preheat')?[.25,.5,.75,1,1.5,2,3,4,6,c.maxPreheatHours]:[]),
      ...(preheatTrialReady?[trialPreheat]:[])])].filter(d=>d<=option.delay&&d<=c.maxPreheatHours);
    for (const requestedRoom of preheatRoomOptions(equipment, c)) for (const preheat of preheats) addCandidate({...option.schedule,
      preheatStart:option.schedule.reductionStart-preheat*HOUR,...requestedRoom,
      floorOverride:equipment.floorOverrideAvailable === true,treatmentKey:equipment.floorOverrideAvailable ? 'room-boost-floor-v1' : 'room-boost-v1'},option.duration);
  }
  const search={method:'reduction-grid-room-boost-preheat-paired-scenario-shortlist',evaluatedCandidates,
    preheatExpansions:expansions.length,limitation:'Bounded candidate search; not a proof of a global optimum.'};
  const diagnostics = { configuredMaximumHours: configuredMaximum, validatedMaximumHours: testedMaximum,
    economicMaximumHours: economicMaximum, trialMaximumHours: trialMaximum,
    forecastRejected, comfortRejected, violations: [...rejectedExamples.values()] };
  const discomfortRate = heatingEconomics(c).homeDiscomfortCentsPerDegreeSquaredHour;
  for (const option of candidates) {
    option.benefit = option.referencePrediction.costCents - option.result.costCents;
    option.nominalNet = option.benefit - discomfortRate * excessDiscomfort(option.result, option.referencePrediction);
    option.risk = 5;
  }
  const qualified = candidates.filter(o => o.duration <= economicMaximum && !o.result.severe
    && (o.schedule.preheatEnd === o.schedule.preheatStart || o.trialSafety.hotSafe)
    && (readiness.initialReady || actionEvidenceReady(model, 'reduction', o.duration, o.schedule.treatmentKey))
    && (readiness.initialReady || o.schedule.preheatEnd === o.schedule.preheatStart || preheatEvidenceReady(model, o.schedule)))
    .sort((a,b) => b.nominalNet - a.nominalNet);
  const assess = option => option.economics ??= economicAdmission({ prediction: option.result, referencePrediction: option.referencePrediction, args, schedule: option.schedule, settings, accepted: option === incumbent });
  // A cycle that starts after the accepted one has recovered does not replace
  // it: both can run, and the later one is planned once the first has ended.
  const kept = incumbent && qualified.includes(incumbent) && assess(incumbent).admitted ? incumbent : null;
  const rivals = kept && number(kept.result.recoveredAt) ? qualified.filter(o => o.firstActionAt < kept.result.recoveredAt) : qualified;
  // Each action family gets space: nominal reduction candidates must not crowd
  // out a preheat cycle with a better result under the paired physical stress.
  // The same bounded shortlist is used for every savings strategy. The best cycle
  // of each length also gets its check: a cool room can fail every long reduction
  // under stress while a shorter one is safe and still pays.
  const economicShortlist=[...rivals.filter(o=>o.schedule.roomBoostC===0).slice(0,16),
    ...rivals.filter(o=>o.schedule.roomBoostC>0).slice(0,16)];
  const lengths = new Set();
  for (const option of rivals) {
    const key = `${option.duration}:${option.schedule.roomBoostC > 0}`;
    if (option.duration < 1 || lengths.has(key)) continue;
    lengths.add(key);
    if (!economicShortlist.includes(option)) economicShortlist.push(option);
  }
  if (incumbent && qualified.includes(incumbent) && !economicShortlist.includes(incumbent)) economicShortlist.push(incumbent);
  const assessed = economicShortlist.map(option => {
    assess(option);
    option.risk = option.economics.uncertaintyCents;
    return option;
  }).filter(option => option.economics.admitted);
  diagnostics.evidenceRejected = candidates.length - qualified.length;
  diagnostics.economicsAssessed = economicShortlist.length;
  diagnostics.economicsRejected = diagnostics.economicsAssessed - assessed.length;
  diagnostics.economicsAdmitted = assessed.length;
  const best = assessed.length?Math.max(...assessed.map(o => o.economics.netBenefitCents)):0;
  const retainedFraction = heatingStrategy(settings.savingsStrategy).retainedBenefitFraction;
  const retainedBenefit=best>=0?best*retainedFraction:best-Math.abs(best)*(1-retainedFraction);
  let chosen = assessed.filter(o => o.economics.netBenefitCents >= retainedBenefit)
    .sort((a,b) => a.economics.discomfortCents - b.economics.discomfortCents
      || (a.duration + (a.schedule.preheatEnd-a.schedule.preheatStart)/HOUR)
      - (b.duration + (b.schedule.preheatEnd-b.schedule.preheatStart)/HOUR))[0];
  if (kept && chosen.economics.netBenefitCents - kept.economics.netBenefitCents < SCHEDULE_CHANGE_MARGIN_CENTS
    && kept.economics.discomfortCents - chosen.economics.discomfortCents < SCHEDULE_CHANGE_MARGIN_CENTS) chosen = kept;
  let trial = false;
  if (canTrial) {
    const cheapLearning=intervals[0].price<=c.learningPriorityPriceCents;
    const economicStart=chosen?Math.min(chosen.schedule.preheatStart,chosen.schedule.reductionStart):null;
    const expensiveOpportunity=chosen&&intervals.some(row=>row.end>chosen.schedule.reductionStart
      &&row.start<chosen.schedule.reductionEnd&&row.price>c.learningPriorityPriceCents);
    const small = candidates.filter(o => o.firstActionAt === now && o.duration <= trialMaximum
      && (!o.schedule.roomBoostC || o.schedule.preheatEnd-o.schedule.preheatStart<=trialPreheat*HOUR)
      && o.trialSafety.comfortSafe && !o.result.severe);
    for (const option of small) {
      const { prediction, referencePrediction: pairedBaseline } = evaluateCyclePair({ ...args, schedule: option.schedule });
      option.opportunity = trialOpportunity({ schedule: option.schedule,baseline:pairedBaseline, equipment, initialState, intervals });
      option.information=trialInformation({schedule:option.schedule,prediction,baseline:pairedBaseline,opportunity:option.opportunity,
        noiseC:thermalUncertaintyC(model,6)});
      const phase=option.schedule.roomBoostC>0?'preheat':'reduction';
      option.responseEpisodes=equipmentResponseEstimate(model,phase,option.schedule.treatmentKey)?.trainingEpisodes??0;
    }
    const useful = small.filter(option => option.opportunity.useful)
      .sort((a, b) => {
        const need=option=>option.responseEpisodes-(option.schedule.roomBoostC>0&&option.responseEpisodes===0?.25:0);
        return need(a)-need(b)||b.information.score-a.information.score||a.result.score-b.result.score||a.duration-b.duration;
      });
    const expanding = economicMaximum > 0 ? useful.filter(option => option.duration > economicMaximum
      || option.schedule.roomBoostC > validatedRoomBoost(model)) : [];
    const trialOptions = [...expanding, ...useful.filter(option => !expanding.includes(option))]
      .filter(option=>!chosen||option.benefit>=chosen.benefit||cheapLearning
        &&(!expensiveOpportunity||number(option.result.recoveredAt)&&option.result.recoveredAt<=economicStart));
    diagnostics.trialCandidates = small.length;
    diagnostics.usefulTrialCandidates = useful.length;
    diagnostics.trialCostAssessed = 0;
    let selectedTrial;
    // Cost scenarios run only for a bounded immediate shortlist, never for the
    // entire schedule grid. The shared rule also owns dispatch and continuation.
    for (const option of trialOptions.slice(0, 16)) {
      option.trialSafety = { ...option.trialSafety, ...trialCostExposure({ ...args, schedule: option.schedule }) };
      diagnostics.trialCostAssessed++;
      const fitsBefore=chosen&&number(option.result.recoveredAt)&&option.result.recoveredAt<=economicStart;
      option.opportunityCostCents=chosen&&!fitsBefore?Math.max(0,chosen.benefit-option.benefit):0;
      if (number(option.trialSafety.costExposureCents) && Math.max(option.trialSafety.costExposureCents, -option.benefit,option.opportunityCostCents)
        <= Math.min(c.maxTrialCostCents, trialBudgetRemainingCents)) { selectedTrial = option; break; }
    }
    diagnostics.trialBlockedReason = !small.length ? 'trial-comfort-or-forecast-limited'
      : !useful.length ? 'no-useful-space-heating-window'
        : !selectedTrial ? 'trial-incremental-cost-exceeds-allowance' : null;
    if (selectedTrial && (!chosen || selectedTrial.benefit>=chosen.benefit
      ||cheapLearning)) {chosen=selectedTrial;trial=true;}
  }
  if (!chosen) return { ...normal(trialBlock ?? diagnostics.trialBlockedReason ?? 'normal-operation-preferred'), readiness,
    diagnostics, evaluation: { baselineCostCents: baseline.costCents, candidates: candidates.length, search } };
  const reference = null, { prediction, referencePrediction: referenceResult } = evaluateCyclePair({ ...args, schedule: chosen.schedule });
  const phase = phaseAt(chosen.schedule, now);
  return { action: phase === 'reduction' ? 'reduction' : 'normal', phase,
    reasons: [trial ? 'bounded-learning-trial' : chosen.economics.lowerBenefitCents<0?'reviewed-experimental-cycle':'predicted-full-cycle-benefit'],
    comfort: { targetC, maxDropC, maxDropApplies: !away }, diagnostics,
    plan: { algorithmVersion: LEARNING_ALGORITHM, generatedAt: now, horizonEnd: intervals.at(-1).end, schedule: chosen.schedule, reference,
      referenceLabel: 'continuous normal operation',
      initialState, targetC, model, intervals, equipment, config: c, occupancy: { ...settings.occupancy },
      maxDropC, maxRiseC: settings.comfort.maxRiseC ?? COMFORT_DEFAULTS.maxRiseC,
      savingsStrategy: settings.savingsStrategy,
      trial, trialAllowanceCents: trial ? Math.max(0, -chosen.benefit, chosen.trialSafety.costExposureCents,chosen.opportunityCostCents??0) : 0,
      trialOpportunityCostCents:trial?chosen.opportunityCostCents??0:0,
      trialInformation:trial?chosen.information:null,
      trialSafety: trial ? chosen.trialSafety : null, readiness:selectedReadiness(readiness,model,chosen.schedule),
      search, diagnostics, economics: chosen.economics ?? null,
      trialOpportunity: trial ? chosen.opportunity : null,
      prediction, referencePrediction: referenceResult,
      estimatedBenefitCents: referenceResult.costCents - prediction.costCents,
      uncertaintyCents: chosen.risk, evidence: 'Estimated complete-cycle comparison; unexecuted reference is modelled.' } };
}
