/** Small empirical temperature model. Priors permit bounded operation before every
 * actuator is observed; validation never turns assumed electricity into a meter. */
import { HEAT_PUMP_PERFORMANCE, estimateHeatPumpPerformance, estimateHydronicHeat, heatPumpHeatKw } from '../domain/heat-pump-performance.js';
import { updateComfortLearning, validComfortLearning, validComfortReference, goodQuality, hasEstimatedIndoor } from './learning.js';
import { fireplaceBurnGroups, fireplaceAffectsLearning, fireplaceUnmodelled, FIREPLACE_RELEVANCE } from '../domain/fireplace.js';
import { initialHomeState, initialActionResponse, DEFAULT_HOME_MODEL, DEFAULT_HOME_ENERGY, validHomeModelEstimate } from '../domain/home-model.js';
import { indoorAvailability, TRIAL_TEMPERATURE_GAP_MS } from '../domain/temperature-coverage.js';
import { auxiliaryCapacityKw } from '../domain/telemetry.js';
/** AUX capacity is the power of its highest stage; absent ratings stay absent. */
const auxCapacityKw = config => Number.isFinite(config.auxRatedKw) ? auxiliaryCapacityKw(config.auxRatedKw, config.auxStageKw) : config.auxRatedKw;

const HOUR = 3_600_000;
export const MAX_THERMAL_INPUT_GAP_MS = 10 * 60_000;
const MAX_SAMPLES = 1536;
const REFIT_RECORDS = 12;
export const MIN_PHASE_EPISODES = 3;
const MIN_ACTION_HOURS = 0.2;
const finite = Number.isFinite;
const time = value => typeof value === 'number' ? value : Date.parse(value);
const clamp = (value, minimum, maximum) => Math.min(maximum, Math.max(minimum, value));
const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
const PHASES = ['normal', 'preheat', 'reduction', 'recovery'];
const SLOW_HEAT_FRACTION = 1;
export const THERMAL_PARAMETER_BOUNDS = Object.freeze({
  lossPerHour: [0.001, 0.12], hydronicCPerKwh: [0.005, 0.6], solarCPerHourPerKwM2: [0, 2.5],
  memoryExchangePerHour: [0.005, 0.4], reserveTimeHours: [2, 72],
  fireplaceCPerKg: [0, 1],
});
const BOUNDS = THERMAL_PARAMETER_BOUNDS;
const MAX_NATIVE_CAPACITY = Math.max(1000,
  BOUNDS.memoryExchangePerHour[1] * BOUNDS.reserveTimeHours[1] / BOUNDS.hydronicCPerKwh[0]);
const DEFAULTS = Object.freeze(Object.fromEntries(Object.keys(BOUNDS).map(key=>[key,
  key==='fireplaceCPerKg'?.15:DEFAULT_HOME_MODEL[key]])));

function positive(value, fallback, maximum = 30) {
  return finite(value) && value > 0 && value <= maximum ? value : fallback;
}
const optionalPower = (value, fallback) => finite(value) && value >= 0 && value <= 1 ? value : fallback;

function floorPriors(input, parameters) {
  if (!input || !(input.capacityKwhPerC > 0)) return { enabled: false,
    basis: 'selected-slab capacity not configured; effective building reserve' };
  const capacityKwhPerC = clamp(input.capacityKwhPerC, 0.1, 100);
  const inheritedCapacity = parameters.memoryExchangePerHour * parameters.reserveTimeHours / parameters.hydronicCPerKwh;
  // Allocate selected concrete from the effective reserve at initialization.
  // Fixed physical capacities are not enlarged each time the response gain fits.
  const nativeCapacityKwhPerC = positive(input.nativeCapacityKwhPerC,
    Math.max(0.5, inheritedCapacity - capacityKwhPerC), 1000);
  return { enabled: true, capacityKwhPerC, nativeCapacityKwhPerC,
    exchangeKwPerC: positive(input.exchangeKwPerC, capacityKwhPerC / 12, 100),
    groundLossKwPerC: finite(input.groundLossKwPerC) ? clamp(input.groundLossKwPerC, 0, 10) : 0,
    groundC: finite(input.groundC) ? clamp(input.groundC, -5, 25) : 10,
    openAllocationFraction: clamp(finite(input.openAllocationFraction) ? input.openAllocationFraction : 0.4, 0, 1),
    closedAllocationFraction: clamp(finite(input.closedAllocationFraction) ? input.closedAllocationFraction : 0.05, 0, 1),
    basis: 'fixed uncertain physical priors; selected capacity subtracted from seeded native reserve',
    capacityBudgetExceeded: capacityKwhPerC >= inheritedCapacity && !finite(input.nativeCapacityKwhPerC),
    storageParameterFitted: false };
}

export function initialAdaptiveModel(config = {}) {
  const starting={...DEFAULT_HOME_MODEL,...config.homeModel};
  const parameters = { ...DEFAULTS };
  for (const [name, bounds] of Object.entries(BOUNDS)) {
    const candidate = config.thermalPriors?.[name] ?? starting[name];
    if (finite(candidate)) parameters[name] = clamp(candidate, ...bounds);
  }
  return { version: 4, parameters, initialModel: {
    ...starting, reductionRatio: starting.reductionRatio ?? .25,
    preheatRatio: starting.preheatRatio ?? 1,
    internalCPerHour: starting.internalCPerHour ?? 0,
    basis: starting.trainingDigest ? 'historically-trained-initial-estimate' : starting.calibrationId?'calibrated-initial-estimate':'engineering-initial-estimate',
  }, performance: { ...HEAT_PUMP_PERFORMANCE, modelConfirmed: config.heatPumpModelConfirmed === true },
    floor: floorPriors(config.floorThermalPriors, parameters), uncertaintyCPerHour: 0.15, trainedAt: null,
    validation: null, uncertainty: null, equipmentResponse: { phases: {}, validation: null }, energy: {
      compressorKw: positive(config.heatPumpCompressorKw, DEFAULT_HOME_ENERGY.compressorKw),
      auxiliaryKw: positive(auxCapacityKw(config), DEFAULT_HOME_ENERGY.auxiliaryKw),
      circulationKw: optionalPower(config.circulationKw, DEFAULT_HOME_ENERGY.circulationKw),
      dhwrKw: optionalPower(config.dhwrKw, DEFAULT_HOME_ENERGY.dhwrKw),
      nominalConfiguration: { compressorKw: positive(config.heatPumpCompressorKw, DEFAULT_HOME_ENERGY.compressorKw),
        auxiliaryKw: positive(auxCapacityKw(config), DEFAULT_HOME_ENERGY.auxiliaryKw), circulationKw: optionalPower(config.circulationKw, DEFAULT_HOME_ENERGY.circulationKw),
        dhwrKw: optionalPower(config.dhwrKw, DEFAULT_HOME_ENERGY.dhwrKw) },
      relativeUncertainty: 0.6, recoveryMultiplier: 1.5, auxiliaryRiskScale: 1, basis: 'estimated', episodes: 0,
      measuredEpisodes: 0, recoveryHours: null, recoveryEnergyKwh: null,
      recoveryCalibrationEpisodes: 0, auxiliaryCalibrationEpisodes: 0,
    }, provenance: { method: 'observed routed hydronic energy with one shared gain and fixed thermal allocation',
      status: 'prior-estimates', reserve: 'effective temperature memory; not measured slab temperature or capacity',
      loss: 'above-ground envelope loss when an explicit ground path is configured; otherwise effective total loss; fresh priors, never converted old fits',
      heating: 'shared C per estimated thermal kWh; compressor uses DHP-H10 B0 map, AUX approximately unity electrical-to-water conversion; neither is metered heat',
      preheat: 'requested boost affects equipment response; no unmeasured additional heat credit',
      heatAllocation: { slowFraction: SLOW_HEAT_FRACTION, basis: 'fixed structural assumption; not identified slab capacity' },
      solar: 'calibrated starting response to global radiation; runtime radiation forecasts remain distinct from observations',
      fireplace: 'pooled logged fuel response; fixed delayed release curve and provisional effective degrees C per kg; not delivered heat or kWh',
      electricity: 'nominal or calibrated estimates unless an episode explicitly carries metered energy' } };
}

function validFloor(floor){
  if(floor==null)return true;
  if(typeof floor!=='object'||Array.isArray(floor))return false;
  if(floor.enabled===false)return true;
  return floor.enabled===true&&finite(floor.capacityKwhPerC)&&floor.capacityKwhPerC>=.1&&floor.capacityKwhPerC<=100
    &&finite(floor.nativeCapacityKwhPerC)&&floor.nativeCapacityKwhPerC>=.1&&floor.nativeCapacityKwhPerC<=MAX_NATIVE_CAPACITY
    &&finite(floor.exchangeKwPerC)&&floor.exchangeKwPerC>0&&floor.exchangeKwPerC<=100
    &&finite(floor.groundLossKwPerC)&&floor.groundLossKwPerC>=0&&floor.groundLossKwPerC<=10
    &&finite(floor.groundC)&&floor.groundC>=-5&&floor.groundC<=25
    &&[floor.openAllocationFraction,floor.closedAllocationFraction].every(value=>finite(value)&&value>=0&&value<=1);
}

function validModel(model) {
  return model?.version === 4 && Object.entries(BOUNDS).every(([key, bounds]) =>
    finite(model.parameters?.[key]) && model.parameters[key] >= bounds[0] && model.parameters[key] <= bounds[1])
    && finite(model.uncertaintyCPerHour) && model.uncertaintyCPerHour >= 0.02 && model.uncertaintyCPerHour <= 1
    &&validFloor(model.floor)&&validHomeModelEstimate(model.initialModel);
}

export function thermalEvidenceReady(model) {
  return model?.validation?.accepted === true && model.validation.kind === 'conditional-thermal'
    && ['lossPerHour', 'hydronicCPerKwh'].every(name => model.validation.parameterEvidence?.[name]?.status === 'identified')
    && model.validation.samples >= 3;
}

export function fireplaceEvidenceReady(model) {
  const evidence = model?.validation?.fireplace;
  return thermalEvidenceReady(model) && evidence?.accepted === true
    && evidence.trainingBurns >= 3 && evidence.validationBurns >= 3
    && model.validation.parameterEvidence?.fireplaceCPerKg?.status === 'identified';
}

/** Structural gain-error allowance; thermal checks are not a probability bound
 * and cannot establish observed electricity displacement. */
export function fireplaceGainUncertainty(model) {
  const gain = model?.parameters?.fireplaceCPerKg ?? DEFAULTS.fireplaceCPerKg;
  return fireplaceEvidenceReady(model) ? Math.max(0.02, gain * 0.5) : Math.max(0.15, gain);
}

export function actionEvidenceReady(model, phase, durationHours = null, treatmentKey = null,roomBoostC=null) {
  if (!thermalEvidenceReady(model)) return false;
  if (phase === 'normal') return true;
  const estimate=equipmentResponseEstimate(model,phase,treatmentKey);
  const evidence = estimate?.validation??model.equipmentResponse?.validation?.phases?.[phase];
  if (treatmentKey && evidence?.treatmentKey !== treatmentKey) return false;
  return estimate?.trainingEpisodes >= MIN_PHASE_EPISODES
    && evidence?.accepted === true && evidence.episodes >= MIN_PHASE_EPISODES
    && (!finite(durationHours) || durationHours <= evidence.maxDurationHours)
    && (phase!=='preheat'||!finite(roomBoostC)||finite(evidence.maxRoomBoostC)&&roomBoostC<=evidence.maxRoomBoostC);
}

export function equipmentResponseEstimate(model,phase,treatmentKey=null) {
  const group=model?.equipmentResponse?.treatments?.[phase];
  const matched=treatmentKey&&group&&Object.hasOwn(group,treatmentKey)&&group[treatmentKey];
  if(matched)return matched;
  const summary=model?.equipmentResponse?.phases?.[phase];
  return !treatmentKey||summary?.treatmentKey===treatmentKey?summary:null;
}

/** Extra compressor share per °C that the indoor average lies below the target.
 * The heat pump follows outdoor temperature and has no room sensor: a cooler
 * house only takes more heat from the same water temperature. A fixed structural
 * estimate from recorded operation (0.10–0.17), not a thermostat gain; the extra
 * running observed after a reduction is learned separately as its response. */
export const ROOM_DEMAND_PER_C = 0.15;

/** Expected interval runtime, not a compressor start/stop command. Native demand
 * may only be supplied for the currently observed phase and a short horizon. */
export function predictEquipmentDuty(model, state, inputs = {}, dtHours = 0.25) {
  const p = model?.parameters ?? DEFAULTS;
  const phase = PHASES.includes(inputs.phase) ? inputs.phase : 'normal';
  const boost = phase === 'preheat' ? clamp(finite(inputs.roomBoostC) ? inputs.roomBoostC : 0, 0, 5) : 0;
  const targetC = finite(inputs.targetC) ? inputs.targetC : 21;
  const indoorC = finite(state?.indoorC) ? state.indoorC : targetC;
  const outdoorC = finite(inputs.outdoorC) ? inputs.outdoorC : indoorC;
  const sourceKw = p.hydronicCPerKwh * heatPumpHeatKw(Object.hasOwn(inputs, 'supplyC') ? inputs.supplyC : model?.performance?.supplyC);
  const initial = model.initialModel;
  const thermalDuty = (p.lossPerHour * (targetC - outdoorC) - (initial?.internalCPerHour ?? 0)
    - p.solarCPerHourPerKwM2 * Math.max(0, inputs.solarRadiationWm2 ?? 0) / 1000) / sourceKw;
  const weatherDuty = finite(initial?.dutyPerDegree)&&initial.dutyPerDegree>0
    ? initial.dutyPerDegree * Math.max(0, (initial.balanceTemperatureC ?? targetC) - outdoorC) : thermalDuty;
  // A historical outdoor/runtime curve concerns its own occupied temperature
  // and source regime. It can nudge, but cannot replace, today's heat balance.
  // Otherwise a different weighted room target creates persistent forecast drift.
  const demandPrior = thermalDuty + clamp(weatherDuty - thermalDuty, -.02, .02);
  // A raised ROOM setting is a native request and keeps the pump running.
  const normalDuty = clamp(demandPrior + ROOM_DEMAND_PER_C * (targetC - indoorC) + 0.25 * boost / sourceKw, 0, 1);
  const estimate = equipmentResponseEstimate(model,phase,inputs.treatmentKey);
  const checked = actionEvidenceReady(model, phase, inputs.phaseHours??dtHours, inputs.treatmentKey,boost);
  if (typeof inputs.nativeCompressorDemand === 'boolean' && dtHours <= 1) return {
    compressorDuty: Number(inputs.nativeCompressorDemand), basis: 'current-native-demand; interval estimate',
    uncertaintyDuty: 1, actionEvidence: checked ? 'checked' : 'unvalidated' };
  // Reduction changes the native request, not the compressor's physical capacity.
  // Initial response estimates remain explicitly unvalidated until observed.
  const ratio = finite(inputs.responseRatio) ? Math.max(0, inputs.responseRatio)
    : finite(estimate?.ratio) ? Math.max(0, estimate.ratio) : initialActionResponse(model, phase);
  return { compressorDuty: clamp(normalDuty * ratio, 0, 1),
    basis: estimate ? 'episode-calibrated requested-mode response' : 'initial requested-mode estimate; not validated',
    uncertaintyDuty: checked ? Math.max(0.1, estimate?.validation?.intervalMaeDuty
      ?? model.equipmentResponse?.validation?.phases?.[phase]?.intervalMaeDuty ?? 0.1) : 1,
    actionEvidence: checked ? 'checked' : estimate ? 'observed-unchecked' : 'prior' };
}

/** Engineering variation of the house in paired scenarios and temperature bands:
 * the share by which heat response and loss, and the amount by which stored heat,
 * may differ from the model. */
export const HOUSE_STRESS = Object.freeze({ relative: 0.15, storedHeatC: 0.5 });
/** Smallest observed error of a forecast from a measured start, as in thermalErrorEnvelope. */
const START_READING_C = 0.15;

/** Empirical trajectory-error envelope in degrees C. This is not a confidence
 * probability. Beyond checked horizons, uncertainty grows rather than saturates.
 * The trajectory envelope and each separately sourced allowance are combined
 * in quadrature: they describe independent error sources, and a linear sum
 * would assume every source reaches its own worst case in the same direction.
 * `source` is the heat pump estimate for these inputs, when already known. */
export function thermalUncertaintyC(model, hours, inputs = {}, source = estimateHeatPumpPerformance({ ...model?.performance, ...inputs })) {
  const duration = Math.max(0, finite(hours) ? hours : 0);
  const points = model?.uncertainty?.points ?? [];
  let base;
  if (points.length) {
    const next = points.find(point => point.hours >= duration);
    const last = points.at(-1);
    base = next ? next.errorC : last.errorC + (duration - last.hours) * Math.max(0.05, model.uncertainty.extrapolationCPerHour);
    // Horizons before the first sampled point use the engineering floor. An
    // allowance never shrinks with horizon, so later horizons keep at least the
    // floor reached at that first point.
    base = Math.max(base, 0.25 + 0.15 * Math.sqrt(Math.min(duration, points[0].hours)));
  } else base = finite(model.initialModel?.trajectoryErrorC)
    ? Math.max(.25, model.initialModel.trajectoryErrorC * Math.sqrt(duration / 6))
    : 0.25 + 0.15 * Math.sqrt(duration);
  const phase = inputs.phase ?? 'normal';
  const unknownAction = phase !== 'normal' && !actionEvidenceReady(model, phase,
    inputs.phaseHours??duration, inputs.treatmentKey,inputs.roomBoostC) && !finite(inputs.compressorDuty);
  const missingSolar = !finite(inputs.solarRadiationWm2);
  const fireplace = finite(inputs.fireplaceKgPerHour) ? Math.max(0, inputs.fireplaceKgPerHour) : 0;
  const fireAllowance = fireplace * duration * fireplaceGainUncertainty(model);
  const sourceAllowance = (model?.parameters?.hydronicCPerKwh ?? DEFAULTS.hydronicCPerKwh)
    * source.heatKw * source.relativeUncertainty * Math.sqrt(duration) * 0.25;
  // Stored heat and its uncertainty persist when the valve override ends.
  const floorAllowance = model?.floor?.enabled ? 0.15 * Math.sqrt(duration) : 0;
  return Math.hypot(base, sourceAllowance, floorAllowance, unknownAction ? 0.1 * Math.sqrt(duration) : 0,
    missingSolar ? 0.08 * Math.sqrt(duration) : 0, fireAllowance);
}

/** How far the measured indoor average may lie from a forecast, in degrees C,
 * on either side of the predicted path. That path already contains the cooling
 * of a reduction, so this says nothing about warming against cooling from now.
 * `heatHours` are the forecast hours in which the pump may deliver heat and
 * `coastHours` those in which it is known to be held off. The running error of
 * thermalUncertaintyC grows only with the former: without delivered heat there
 * is no output or runtime to misjudge. While coasting, only the house's heat
 * loss and stored heat can differ, by the same amounts as in the economic
 * stress scenarios. Solar and fireplace errors accrue in both. */
export function forecastUncertaintyC(model, { heatHours, coastHours = 0, unprovenHours = 0, indoorC, outdoorC,
  solarRadiationWm2, fireplaceKgPerHour, source, supplyC, brineC }) {
  const p = model?.parameters ?? DEFAULTS, hours = heatHours + coastHours;
  const running = { phase: 'normal', solarRadiationWm2: 0 };
  source ??= estimateHeatPumpPerformance({ ...model?.performance, supplyC, brineC });
  const start = thermalUncertaintyC(model, 0, running, source), end = thermalUncertaintyC(model, heatHours, running, source);
  return Math.hypot(START_READING_C, Math.sqrt(Math.max(0, end * end - start * start)),
    0.1 * Math.sqrt(unprovenHours),
    HOUSE_STRESS.storedHeatC * -Math.expm1(-p.memoryExchangePerHour * coastHours),
    HOUSE_STRESS.relative * p.lossPerHour * Math.abs(indoorC - outdoorC) * coastHours,
    finite(solarRadiationWm2) ? 0 : 0.08 * Math.sqrt(hours),
    (finite(fireplaceKgPerHour) ? Math.max(0, fireplaceKgPerHour) : 0) * hours * fireplaceGainUncertainty(model));
}

/** reserveC is an absolute latent building-temperature proxy with an initial hypothesis.
 * Thermal fitting requires observed inputs; equipment forecasts have separate
 * evidence. No artificial indoor upper temperature cap is applied. */
export function predictThermalStep(model, state, inputs, dtHours) {
  return integrateThermalStep(model, state, inputs, dtHours);
}

/** predictThermalStep for repeated steps of one model that its caller does not
 * mutate meanwhile, such as one plan simulation. The model is checked on the
 * first step, exactly as predictThermalStep checks it, instead of on every step.
 * Only the propagated state and runtime are returned: a simulation derives its
 * own uncertainty over the whole horizon and reads no per-step evidence. */
export function thermalStepper(model) {
  let checked = false;
  return (state, inputs, dtHours) => {
    if (!checked) {
      if (!validModel(model)) throw new TypeError('Valid thermal model, temperatures and a bounded positive duration required');
      checked = true;
    }
    const core = integrateThermalCore(model, state, inputs, dtHours, null);
    return { indoorC: core.indoorC, reserveC: core.reserveC, ...(core.floor ? { slabC: core.slabC } : {}),
      compressorDuty: core.dutyHours / dtHours };
  };
}

function integrateThermalStep(model, state, inputs, dtHours, bound = null) {
  if (!validModel(model)) throw new TypeError('Valid thermal model, temperatures and a bounded positive duration required');
  return thermalStepResult(model, inputs, dtHours, integrateThermalCore(model, state, inputs, dtHours, bound));
}

/** The temperature state alone, for fitting and evaluation loops that validate
 * the model once and read only the propagated temperatures. Arithmetic is the
 * same as integrateThermalStep. */
function advanceThermalState(model, state, inputs, dtHours, bound = null) {
  const core = integrateThermalCore(model, state, inputs, dtHours, bound);
  return { indoorC: core.indoorC, reserveC: core.reserveC, ...(core.floor ? { slabC: core.slabC } : {}) };
}

function integrateThermalCore(model, state, inputs, dtHours, bound) {
  if (!finite(state?.indoorC) || !finite(inputs?.outdoorC)
    || !finite(dtHours) || dtHours <= 0 || dtHours > 72) throw new TypeError('Valid thermal model, temperatures and a bounded positive duration required');
  const p = model.parameters;
  const solarKnown = finite(inputs.solarRadiationWm2) && inputs.solarRadiationWm2 >= 0 && inputs.solarRadiationWm2 <= 2000;
  const solar = solarKnown ? inputs.solarRadiationWm2 / 1000 * p.solarCPerHourPerKwM2 : 0;
  const observedDuty = finite(inputs.compressorDuty) ? clamp(inputs.compressorDuty, 0, 1) : null;
  const auxiliaryKw = finite(inputs.auxKw) ? clamp(inputs.auxKw, 0, 20) : 0;
  const fireplace = finite(inputs.fireplaceKgPerHour) ? clamp(inputs.fireplaceKgPerHour, 0, 20) * p.fireplaceCPerKg : 0;
  const internal=model.initialModel?.internalCPerHour??0;
  let indoorC = state.indoorC, reserveC = finite(state.reserveC) ? state.reserveC : indoorC;
  const floor = model.floor?.enabled ? model.floor : null;
  const allocation = floor ? (inputs.floorOverrideMode === 'on'
    ? floor.openAllocationFraction : floor.closedAllocationFraction) : 0;
  const allocationUnknown = floor && bound !== null && inputs.floorOverrideMode === 'unknown';
  const lowAllocation = allocationUnknown ? Math.min(floor.openAllocationFraction, floor.closedAllocationFraction) : allocation;
  const highAllocation = allocationUnknown ? Math.max(floor.openAllocationFraction, floor.closedAllocationFraction) : allocation;
  // The passive update has nonnegative state weights. Bound each heat path
  // independently so even a change of routing inside the gap is enclosed.
  const native = 1 - (bound === 'upper' ? lowAllocation : highAllocation);
  const slabAllocation = bound === 'upper' ? highAllocation : lowAllocation;
  let slabC = finite(state.slabC) ? state.slabC : indoorC;
  const initialSlabC = slabC;
  const initialReserveC = reserveC;
  let dutyHours = 0, heatC = 0, hydronicKwh = 0, slabInputKwh = 0, groundLossKwh = 0,
    envelopeLossKwh = 0, otherHeatKwh = 0;
  // Each passive row must retain a nonnegative self-weight. Include the
  // room-side slab exchange as well as both storage rows; large capacities
  // do not slow the room's response. Fluxes use the same old state, preserving
  // energy exactly without temperature clipping. These terms do not change
  // within one step, so they are evaluated once.
  const fastestRate = Math.max(p.lossPerHour + p.memoryExchangePerHour
    + (floor ? p.hydronicCPerKwh * floor.exchangeKwPerC : 0),
    floor ? p.memoryExchangePerHour / (floor.nativeCapacityKwhPerC * p.hydronicCPerKwh)
      : 1 / p.reserveTimeHours,
    floor ? (floor.exchangeKwPerC + floor.groundLossKwPerC) / floor.capacityKwhPerC : 0);
  // Equivalent to estimateHeatPumpPerformance({ ...model.performance, ...inputs }).heatKw
  // without copying the inputs for every step.
  const sourceHeatKw = heatPumpHeatKw(Object.hasOwn(inputs, 'supplyC') ? inputs.supplyC : model.performance?.supplyC);
  const reserveRatio = floor ? floor.nativeCapacityKwhPerC * p.hydronicCPerKwh
    : p.memoryExchangePerHour * p.reserveTimeHours;
  const rates = (room, reserve, slab) => {
    const duty = observedDuty ?? predictEquipmentDuty(model, { indoorC: room, reserveC: reserve }, inputs, dtHours).compressorDuty;
    const heat = p.hydronicCPerKwh * (sourceHeatKw * duty + auxiliaryKw);
    const loss = p.lossPerHour * (room - inputs.outdoorC);
    const exchange = p.memoryExchangePerHour * (reserve - room);
    const slabExchangeKw = floor ? floor.exchangeKwPerC * (slab - room) : 0;
    const slabGroundKw = floor ? floor.groundLossKwPerC * (slab - floor.groundC) : 0;
    return { duty, heat, loss, slabGroundKw,
      room: -loss + (1 - SLOW_HEAT_FRACTION) * heat * native
        + solar + fireplace + internal + exchange + slabExchangeKw * p.hydronicCPerKwh,
      reserve: (-exchange + SLOW_HEAT_FRACTION * heat * native) / reserveRatio,
      slab: floor ? (slabAllocation * heat / p.hydronicCPerKwh - slabExchangeKw - slabGroundKw) / floor.capacityKwhPerC : 0 };
  };
  for (let remaining = dtHours; remaining > 1e-9;) {
    const dt = Math.min(0.25, 0.1 / fastestRate, remaining);
    // SSP Heun is an average of two passive Euler updates. The complete-row
    // bound keeps both stages positive; averaging their physical fluxes retains
    // the same energy identity while reducing partition/timestep error.
    const first = rates(indoorC, reserveC, slabC);
    const second = rates(indoorC + first.room * dt, reserveC + first.reserve * dt, slabC + first.slab * dt);
    indoorC += (first.room + second.room) * dt / 2;
    reserveC += (first.reserve + second.reserve) * dt / 2;
    slabC += (first.slab + second.slab) * dt / 2;
    const heat = (first.heat + second.heat) / 2;
    dutyHours += (first.duty + second.duty) * dt / 2;
    heatC += heat * dt;
    hydronicKwh += heat / p.hydronicCPerKwh * dt;
    slabInputKwh += allocation * heat / p.hydronicCPerKwh * dt;
    groundLossKwh += (first.slabGroundKw + second.slabGroundKw) * dt / 2;
    envelopeLossKwh += (first.loss + second.loss) / p.hydronicCPerKwh * dt / 2;
    otherHeatKwh += (solar + fireplace + internal) / p.hydronicCPerKwh * dt;
    remaining -= dt;
  }
  return { indoorC, reserveC, slabC, floor, initialSlabC, initialReserveC, dutyHours, heatC, hydronicKwh,
    slabInputKwh, groundLossKwh, envelopeLossKwh, otherHeatKwh, solar, fireplace, solarKnown };
}

function thermalStepResult(model, inputs, dtHours, core) {
  const { indoorC, reserveC, slabC, floor, initialSlabC, initialReserveC, dutyHours, heatC, hydronicKwh,
    slabInputKwh, groundLossKwh, envelopeLossKwh, otherHeatKwh, solar, fireplace, solarKnown } = core;
  const phase = PHASES.includes(inputs.phase) ? inputs.phase : 'normal';
  const phaseCoverage = model.validation?.phaseSamples?.[phase] ?? 0;
  const checkedPhase = phase === 'normal' ? thermalEvidenceReady(model)
    : (model.validation?.phaseThermalEpisodes?.[phase] ?? 0) >= MIN_PHASE_EPISODES;
  return { indoorC, reserveC, ...(floor ? { slabC, slabChangeC: slabC - initialSlabC } : {}),
    hydronicKwh, slabInputKwh, nativeInputKwh: hydronicKwh - slabInputKwh, groundLossKwh,
    envelopeLossKwh, otherHeatKwh,
    uncertaintyC: thermalUncertaintyC(model, dtHours, inputs),
    compressorDuty: dutyHours / dtHours, usefulHeatCPerHour: heatC / dtHours,
    solarCPerHour: solar, fireplaceCPerHour: fireplace, reserveChangeC: reserveC - initialReserveC,
    solarKnown, phaseEvidence: checkedPhase ? 'checked' : phaseCoverage >= 12 ? 'observed-unchecked' : 'prior',
    actionEvidence: actionEvidenceReady(model, phase,inputs.phaseHours??dtHours,inputs.treatmentKey,inputs.roomBoostC) ? 'checked' : 'unvalidated' };
}

/** Engineering bounds under the current thermal model. No value derived here
 * supplies an observation, a power total or command authority. */
export function advanceThermalBounds(model, bounds, inputs, durationHours, missing) {
  if (!validModel(model)) throw new TypeError('Valid thermal model, temperatures and a bounded positive duration required');
  return advanceValidatedBounds(model, bounds, inputs, durationHours, missing);
}

function advanceValidatedBounds(model, { lower, upper }, inputs, durationHours, missing) {
  const step = (state, bound, high) => {
    const next = integrateThermalCore(model, state, missing ? { ...inputs,
      compressorDuty: inputs.compressorDuty ?? (high ? 1 : 0),
      auxKw: inputs.auxKw ?? (high ? 20 : 0),
      supplyC: inputs.supplyC ?? (high ? 30 : 50),
      solarRadiationWm2: inputs.solarRadiationWm2 ?? (high ? 2000 : 0),
    } : inputs, durationHours, bound);
    return { indoorC: next.indoorC, reserveC: next.reserveC,
      ...(next.floor && finite(next.slabC) ? { slabC: next.slabC } : {}) };
  };
  return { lower: step(lower, 'lower', false), upper: step(upper, 'upper', true) };
}

function validSample(sample) {
  return finite(time(sample?.timestamp)) && finite(sample.indoorC) && sample.indoorC > 2 && sample.indoorC < 40
    && !hasEstimatedIndoor(sample)
    && Object.values(sample.indoorSensors ?? {}).every(sensor => !(sensor.weight > 0) || sensor.reportCoverageComplete !== false)
    && finite(sample.outdoorC) && sample.outdoorC >= -60 && sample.outdoorC <= 50
    && (PHASES.includes(sample.phase) || sample.phase === 'mixed' && Array.isArray(sample.inputSegments)
      && sample.inputSegments.length > 0 && sample.inputSegments.every(segment => PHASES.includes(segment.phase)))
    && (['occupied', 'away'].includes(sample.regime) || sample.regime === 'mixed' && Array.isArray(sample.inputSegments)
      && sample.inputSegments.every(segment => ['occupied', 'away'].includes(segment.regime)))
    && goodQuality(sample.quality) && sample.valid !== false;
}

/** Copy a checkpoint for the next update. Retained samples are never modified
 * after they are recorded, so the copy shares them and copies only the arrays
 * and archive records that an update extends. Deep-copying every sample on every
 * journal record made full replays quadratic in retained history. */
function copyCheckpoint(input) {
  if (typeof input === 'string') return JSON.parse(input);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return structuredClone(input);
  const { samples, episodeArchive, ...rest } = input;
  const copied = structuredClone(rest);
  if (samples !== undefined) copied.samples = Array.isArray(samples) ? [...samples] : structuredClone(samples);
  if (episodeArchive !== undefined) copied.episodeArchive = Array.isArray(episodeArchive)
    ? episodeArchive.map(entry => {
      if (!entry || typeof entry !== 'object' || !Array.isArray(entry.samples)) return structuredClone(entry);
      const { samples: episodeSamples, ...episode } = entry;
      return { ...structuredClone(episode), samples: [...episodeSamples] };
    }) : structuredClone(episodeArchive);
  return copied;
}

function checkpoint(input, config) {
  let copied;
  try { copied = copyCheckpoint(input); } catch { copied = null; }
  if (copied && (copied.version !== 1 || copied.model?.version !== 4
    || Object.hasOwn(copied, 'sensorComfortReferences')
    || copied.comfortReference != null && !validComfortReference(copied.comfortReference)
    || copied.comfortLearning != null && !validComfortLearning(copied.comfortLearning)))
    throw new TypeError('Unsupported Home checkpoint; start with fresh current learning state.');
  if (!copied || !Array.isArray(copied.samples)) copied = {
    version: 1, cursor: null, samples: [], model: initialAdaptiveModel(config), baselineC: null,
    health: { status: 'prior-estimates', acceptedFits: 0, rejectedFits: 0 }, sinceFit: 0,
  };
  if (!validModel(copied.model)) {
    copied.model = initialAdaptiveModel(config);
    copied.state = null;
    copied.samples = []; copied.episodeArchive = []; copied.episodeIds = []; copied.sinceFit = 0;
    copied.cursor = null;
    copied.health = { status: 'prior-estimates', reason: 'invalid-checkpoint-model', acceptedFits: 0, rejectedFits: 0 };
  }
  const defaults = initialAdaptiveModel(config);
  const savedEnergy = copied.model.energy ?? {};
  copied.model.energy = { ...defaults.energy, ...savedEnergy,
    compressorKw: positive(savedEnergy.compressorKw, defaults.energy.compressorKw),
    auxiliaryKw: positive(savedEnergy.auxiliaryKw, defaults.energy.auxiliaryKw),
    circulationKw: optionalPower(savedEnergy.circulationKw, defaults.energy.circulationKw),
    dhwrKw: optionalPower(savedEnergy.dhwrKw, defaults.energy.dhwrKw),
    relativeUncertainty: finite(savedEnergy.relativeUncertainty) ? clamp(savedEnergy.relativeUncertainty, 0.2, 1.5) : defaults.energy.relativeUncertainty,
    recoveryMultiplier: finite(savedEnergy.recoveryMultiplier) ? clamp(savedEnergy.recoveryMultiplier, 0.75, 4) : defaults.energy.recoveryMultiplier,
    auxiliaryRiskScale: finite(savedEnergy.auxiliaryRiskScale) ? clamp(savedEnergy.auxiliaryRiskScale, 0.2, 4) : 1,
  };
  const nominal = { ...defaults.energy.nominalConfiguration, ...savedEnergy.nominalConfiguration };
  // The effective AUX capacity includes any installation limit on the rating.
  for (const [value, field, maximum] of [[config.heatPumpCompressorKw, 'compressorKw', 30],
    [auxCapacityKw(config), 'auxiliaryKw', 30],
    [config.circulationKw, 'circulationKw', 1], [config.dhwrKw, 'dhwrKw', 1]]) {
    if (finite(value) && value >= (maximum === 1 ? 0 : 0.01) && value <= maximum) {
      if (value !== nominal[field]) copied.model.energy[field] = value;
      nominal[field] = value;
    }
  }
  copied.model.energy.nominalConfiguration = nominal;
  copied.model.provenance = { ...defaults.provenance, ...copied.model.provenance };
  copied.health ??= { status: 'prior-estimates', acceptedFits: 0, rejectedFits: 0 };
  // Preserve chronological barriers, but do not let corrupt saved records invent a sequence.
  let previous = -Infinity;
  copied.samples = copied.samples.filter(sample => {
    const at = time(sample?.timestamp);
    if (!finite(at) || at <= previous) return false;
    previous = at; return true;
  }).slice(-MAX_SAMPLES);
  if (!finite(time(copied.cursor))) copied.cursor = copied.samples.at(-1)?.timestamp ?? null;
  const lastSample = copied.samples.at(-1);
  if (copied.state && (!validSample(lastSample) || time(copied.state.observedAt) !== time(lastSample.timestamp)
    || !finite(copied.state.reserveC) || copied.state.reserveC < -20 || copied.state.reserveC > 80)) copied.state = null;
  copied.episodeArchive = Array.isArray(copied.episodeArchive) ? copied.episodeArchive.filter(entry =>
    typeof entry?.id === 'string' && finite(time(entry.startedAt)) && finite(time(entry.endedAt))
    && time(entry.endedAt) > time(entry.startedAt) && Array.isArray(entry.phases) && Array.isArray(entry.samples)) : [];
  if (!finite(copied.baselineC) || copied.baselineC < 12 || copied.baselineC > 28) copied.baselineC = null;
  copied.sinceFit = Number.isSafeInteger(copied.sinceFit) && copied.sinceFit >= 0 ? copied.sinceFit : 0;
  return copied;
}

export function restoreAdaptiveCheckpoint(input, config = {}) {
  const cp = checkpoint(input, config);
  cp.health.usableSamples = cp.samples.filter(validSample).length;
  cp.health.retainedRecords = cp.samples.length;
  return cp;
}

function sampleInputs(sample, targetC) {
  return { outdoorC: sample.outdoorC, solarRadiationWm2: sample.solarRadiationWm2,
    fireplaceKgPerHour: sample.fireplaceKgPerHour ?? 0, fireplaceActive: sample.fireplaceActive,
    fireplaceKnown: sample.fireplaceKnown,
    supplyC: sample.supplyC ?? null, brineC: sample.brineC ?? null,
    floorOverrideMode: sample.floorOverrideMode ?? 'off', treatmentKey: sample.treatmentKey ?? 'native',
    phase: sample.phase, roomBoostC: sample.roomBoostC, targetC: finite(sample.targetC) ? sample.targetC : targetC,
    compressorDuty: Object.hasOwn(sample, 'thermalCompressorDuty') ? sample.thermalCompressorDuty : sample.compressorDuty,
    auxKw: Object.hasOwn(sample, 'thermalAuxKw') ? sample.thermalAuxKw : sample.auxKw };
}

function intervalSegments(a, b, targetC) {
  // A measurement change can occur between sparse samples. Never fit or
  // propagate a temperature jump across that boundary, even after settling.
  if ((a.measurementEpochAt ?? null) !== (b.measurementEpochAt ?? null)) return [];
  const from = time(a.timestamp), to = time(b.timestamp);
  if (Array.isArray(b.inputSegments) && b.windowStart === from) {
    let cursor = from;
    const segments = [];
    for (const segment of b.inputSegments) {
      if (segment.start !== cursor || !(segment.end > segment.start) || segment.end > to) return [];
      segments.push({ ...segment,
        fireplaceKnown: segment.fireplaceKnown ?? b.fireplaceKnown,
        fireplaceActive: segment.fireplaceActive ?? b.fireplaceActive,
        compressorDuty: Object.hasOwn(segment, 'thermalCompressorDuty') ? segment.thermalCompressorDuty : segment.compressorDuty,
        auxKw: Object.hasOwn(segment, 'thermalAuxKw') ? segment.thermalAuxKw : segment.auxKw,
        targetC: finite(segment.targetC) ? segment.targetC : targetC });
      cursor = segment.end;
    }
    return cursor === to ? segments : [];
  }
  const interval = sampleInputs(a, targetC);
  return [{ ...interval, start: from, end: to,
    episodeId: b.windowStart === from ? b.episodeId : a.episodeId }];
}

function usableInputs(segment, observedOnly) {
  return PHASES.includes(segment.phase) && finite(segment.outdoorC) && segment.outdoorC >= -60 && segment.outdoorC <= 50
    && goodQuality(segment.quality)
    && (!finite(segment.compressorDuty) || segment.compressorDuty >= 0 && segment.compressorDuty <= 1)
    && (!finite(segment.auxKw) || segment.auxKw >= 0 && segment.auxKw <= 20)
    && (!finite(segment.solarRadiationWm2) || segment.solarRadiationWm2 >= 0 && segment.solarRadiationWm2 <= 2000)
    && (segment.fireplaceKgPerHour === undefined || finite(segment.fireplaceKgPerHour)
      && segment.fireplaceKgPerHour >= 0 && segment.fireplaceKgPerHour <= 20)
    && (!observedOnly || finite(segment.compressorDuty) && finite(segment.auxKw)
      && finite(segment.solarRadiationWm2) && !['partial', 'unknown'].includes(segment.floorOverrideMode));
}

function checkedModel(model) {
  if (!validModel(model)) throw new TypeError('Valid thermal model, temperatures and a bounded positive duration required');
  return model;
}

// Both helpers require a model already checked by validModel.
function thermalInterval(model, state, segments) {
  let predicted = state;
  for (const segment of segments)
    predicted = advanceThermalState(model, predicted, segment, (segment.end - segment.start) / HOUR);
  return predicted;
}

function boundedThermalInterval(model, bounds, segments, missing) {
  for (const [index, segment] of segments.entries())
    bounds = advanceValidatedBounds(model, bounds, segment, (segment.end - segment.start) / HOUR, missing[index]);
  return bounds;
}

function midpoint({ lower, upper }) {
  return Object.fromEntries(Object.keys(lower).map(key => [key, (lower[key] + upper[key]) / 2]));
}

function hasFireplace(sample) {
  return fireplaceAffectsLearning(sample);
}

function observedBurns(rows) {
  return fireplaceBurnGroups(rows.filter(row => row.segments.every(segment => segment.fireplaceKnown === true))
    .flatMap(row => row.fireplaceIgnitions ?? []));
}

function genuineEndpoint(previous, next) {
  const members = Object.entries(next?.indoorSensors ?? {}).filter(([, value]) => value.weight > 0);
  if (!members.length || !members.every(([, value]) => finite(time(value.observedAt)))) return true;
  return members.some(([name, value]) => !finite(time(previous?.indoorSensors?.[name]?.observedAt))
    || time(value.observedAt) > time(previous.indoorSensors[name].observedAt));
}

function endpointWeight(previous, next) {
  const members=Object.entries(next?.indoorSensors??{}).filter(([,sensor])=>sensor.weight>0);
  if (!members.length || members.some(([,sensor])=>!finite(time(sensor.observedAt)))) return 1;
  const total=members.reduce((sum,[,sensor])=>sum+sensor.weight,0);
  return members.reduce((sum,[name,sensor])=>sum+(!finite(time(previous?.indoorSensors?.[name]?.observedAt))
    || time(sensor.observedAt)>time(previous.indoorSensors[name].observedAt)?sensor.weight:0),0)/total;
}

// Infer the unmeasured initial reserve from an exclusively preceding six-hour
// observation prefix. The prefix is never scored as independent validation.
const thermalWarmupHours = () => 6;

function recordedIndoorGap(sample, from, to) {
  const sensors = Object.values(sample.indoorSensors ?? {}).filter(sensor => sensor.weight > 0);
  if (!Array.isArray(sample.inputSegments) || sample.windowStart !== from || !(to > from)
    || hasEstimatedIndoor(sample) || sensors.some(sensor => sensor.measurementEligible === false)
    || !sensors.some(sensor => sensor.reportCoverageComplete === false && Array.isArray(sensor.reportIntervals))) return null;
  const covered = indoorAvailability(sample, from, to).sort((a, b) => a.start - b.start);
  let cursor = from, missing = 0;
  for (const span of covered) {
    missing += Math.max(0, span.start - cursor);
    cursor = Math.max(cursor, span.end);
  }
  return missing + to - cursor;
}

/** Integrate the original heat-input windows between genuine new observations.
 * A held room report is control context, not a new independent fitting target. */
export function thermalObservationIntervals(samples, targetC = 21) {
  const result = [];
  let anchor = null, previous = null, pending = [], indoorGapMs = 0, ignitions = new Map();
  for (const sample of samples) {
    const valid = validSample(sample);
    if (!valid) {
      const from = time(previous?.timestamp), to = time(sample.timestamp);
      const gap = anchor && recordedIndoorGap(sample, from, to);
      const segments = gap > 0 && indoorGapMs + gap <= TRIAL_TEMPERATURE_GAP_MS
        ? intervalSegments(previous, sample, targetC) : [];
      if (segments.length && segments.every(segment => usableInputs(segment, false))) {
        pending.push(...segments); previous = sample; indoorGapMs += gap;
        continue;
      }
      result.push(sample); anchor = null; previous = null; pending = []; indoorGapMs = 0; ignitions.clear(); continue;
    }
    if (!anchor) { result.push(sample); anchor = sample; previous = sample; continue; }
    const segments = intervalSegments(previous, sample, targetC);
    if (!segments.length || (time(sample.timestamp) - time(previous.timestamp)) / HOUR > 2) {
      result.push({ timestamp: sample.timestamp, valid: false });
      result.push(sample); anchor = sample; previous = sample; pending = []; indoorGapMs = 0; ignitions.clear(); continue;
    }
    pending.push(...segments);
    for (const ignition of sample.fireplaceIgnitions ?? []) {
      const litAt = time(ignition.litAt);
      if (ignition.id != null && finite(litAt) && litAt >= time(anchor.timestamp)
        && litAt < time(sample.timestamp)) ignitions.set(ignition.id, ignition);
    }
    previous = sample;
    if (!genuineEndpoint(anchor, sample)) continue;
    result.push({ ...sample, fireplaceIgnitions: [...ignitions.values()], windowStart: time(anchor.timestamp), inputSegments: pending,
      ...(indoorGapMs ? { unscoredIndoorGap: true } : {}),
      observationIntervalHours: (time(sample.timestamp) - time(anchor.timestamp)) / HOUR });
    anchor = sample; pending = []; indoorGapMs = 0; ignitions.clear();
  }
  if (pending.length && validSample(previous)) result.push({ ...previous, fireplaceIgnitions: [...ignitions.values()], windowStart: time(anchor.timestamp), inputSegments: pending,
    ...(indoorGapMs ? { unscoredIndoorGap: true } : {}),
    temperatureObservationFresh: false });
  return result;
}

/** Observation intervals and their input segments for one sample set. A fit
 * evaluates the same samples many times; preparing them once keeps every
 * evaluation identical while avoiding repeated interval reconstruction. The
 * prepared view is read-only and describes exactly the samples it was built from. */
function prepareThermalObservations(samples, targetC) {
  const intervals = thermalObservationIntervals(samples, targetC);
  const segments = new Array(intervals.length).fill(null);
  return { samples, targetC, intervals,
    segmentsAt(i) {
      return segments[i] ??= validSample(intervals[i - 1]) && validSample(intervals[i])
        ? intervalSegments(intervals[i - 1], intervals[i], targetC) : [];
    } };
}

/** Score every observed point in chronological rollouts. A gap closes an eligible
 * fragment. Complete short episodes have their own duration; normal blocks need
 * six hours. Neither raw phase rows nor excluded fragments establish evidence.
 * Without rollout, each row predicts one interval from the measured start; with
 * forecastHours, rows instead continue a forecast from a measured start for up
 * to that many hours, the horizon over which plans use the model.
 * excludeFireplace: true leaves out every interval with relevant fire heat;
 * 'unmodelled' only those the release curve cannot represent (onset, unknown
 * rate). Either ends the prediction there, as a gap does.
 * Warmup picks the best-fitting stored-heat start for each continuous run;
 * initialChoices replays earlier picks so that results stay continuous in the
 * coefficients while they are being fitted. */
export function evaluateThermalModel(model, samples, { targetC = 21, scoreFrom = 0,
  rollout = true, observedOnly = true, completeEpisodes = [], excludeFireplace = false, requireWarmup = false,
  prepared = null, forecastHours = 0, initialChoices = null } = {}) {
  const scoreAt = time(samples[scoreFrom]?.timestamp);
  const view = prepared?.samples === samples && prepared.targetC === targetC
    ? prepared : prepareThermalObservations(samples, targetC);
  samples = view.intervals;
  scoreFrom = finite(scoreAt) ? samples.findIndex(sample => time(sample.timestamp) >= scoreAt) : 0;
  if (scoreFrom < 0) scoreFrom = samples.length;
  const completed = new Map(completeEpisodes.map(episode => [episode.id, episode]));
  let state = null, bounds = null, gapMs = 0, block = null, warmupHours = 0, initialCandidates = null;
  // Hours since the current forecast started from a measured temperature.
  let forecastElapsed = Infinity;
  // Validate once, when the first interval is propagated, as the per-step check did.
  let checked = false;
  const valid = () => { if (!checked) { checkedModel(model); checked = true; } return model; };
  const requiredWarmupHours = requireWarmup ? thermalWarmupHours(model) : 0;
  const excludedFire = excludeFireplace === 'unmodelled' ? fireplaceUnmodelled : excludeFireplace ? hasFireplace : null;
  const squaredRates = [], predictions = [], blocks = [], excluded = [], chosenStarts = [];
  const finish = reason => {
    if (!block) return;
    const episode = completed.get(block.episodeId);
    // A later gap cannot erase an already complete continuous episode. An
    // interior gap splits the block, so neither fragment can cover both edges.
    const wholeEpisode = episode && block.start <= time(episode.startedAt) && block.end >= time(episode.endedAt);
    if (block.initializationSupported && (block.coveredHours >= 6 && !block.episodeId || wholeEpisode && block.coveredHours >= 0.25)) {
      blocks.push({ ...block, completeEpisode: Boolean(wholeEpisode),
        maeC: block.absoluteDegreeHours / block.scoredHours,
        persistenceMaeC: block.persistenceDegreeHours / block.scoredHours });
    } else excluded.push({ id: block.id, hours: block.hours, reason: !block.initializationSupported
      ? 'insufficient-causal-thermal-warmup' : block.episodeId ? 'incomplete-episode' : 'short-fragment' });
    block = null;
  };
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i], dt = (time(b.timestamp) - time(a.timestamp)) / HOUR;
    const segments = view.segmentsAt(i);
    const missing = segments.map(segment => !usableInputs(segment, observedOnly));
    let missingMs = 0;
    const bounded = segments.every((segment, index) => {
      if (!missing[index]) { gapMs = 0; return true; }
      const duration = segment.end - segment.start;
      missingMs += duration;
      gapMs += duration;
      return gapMs <= MAX_THERMAL_INPUT_GAP_MS && segment.floorOverrideMode !== 'partial' && usableInputs(segment, false);
    });
    const unscored = missingMs > 0 || b.unscoredIndoorGap === true;
    if (!segments.length || segments.length > 2048 || dt < 1 / 12 || dt > 24 || Math.abs((b.indoorC - a.indoorC) / dt) > 2
      || excludedFire && (excludedFire(a) || excludedFire(b) || segments.some(excludedFire))
      || !bounded) {
      finish('gap'); state = bounds = null; initialCandidates = null; warmupHours = gapMs = 0; forecastElapsed = Infinity; continue;
    }
    if (!state) {
      state = initialHomeState(model, a.indoorC, segments[0].outdoorC, segments[0].solarRadiationWm2);
      initialCandidates = [-2,-1,0,1,2].map(offset => ({ error: 0,
        state: { ...state, reserveC: state.reserveC + offset, slabC: (state.slabC ?? state.reserveC) + offset } }));
    }
    if (warmupHours < requiredWarmupHours && initialCandidates) {
      // A long genuine endpoint interval remains complete original evidence;
      // it is not a raw acquisition gap. Do not use its endpoint to initialize
      // a prediction of that same endpoint.
      for (const candidate of initialCandidates) {
        candidate.state.indoorC = a.indoorC;
        if (missingMs || candidate.bounds) {
          const pair = candidate.bounds ?? { lower: { ...candidate.state }, upper: { ...candidate.state } };
          pair.lower.indoorC = pair.upper.indoorC = a.indoorC;
          candidate.bounds = boundedThermalInterval(valid(), pair, segments, missing);
          candidate.state = midpoint(candidate.bounds);
        } else candidate.state = thermalInterval(valid(), candidate.state, segments);
        if (!unscored) candidate.error += Math.abs(candidate.state.indoorC - b.indoorC) * dt;
      }
      warmupHours += unscored ? 0 : dt;
      const complete = warmupHours >= requiredWarmupHours, replayed = complete ? initialChoices?.[chosenStarts.length] : undefined;
      const best = Number.isInteger(replayed) && initialCandidates[replayed] ? initialCandidates[replayed]
        : initialCandidates.reduce((best, item) => item.error < best.error ? item : best);
      state = { ...best.state };
      bounds = best.bounds ?? null;
      if (complete) { chosenStarts.push(initialCandidates.indexOf(best)); initialCandidates = null; }
      continue;
    }
    const scoring = i - 1 >= scoreFrom;
    const ids = [...new Set(segments.map(segment => segment.episodeId).filter(Boolean))];
    const episodeId = ids.length === 1 ? ids[0] : null;
    const group = episodeId ? `episode:${episodeId}` : `day:${Math.floor(time(a.timestamp) / (24 * HOUR))}`;
    if (rollout && scoring && block && group !== block.id) finish('boundary');
    if (unscored && block?.episodeId) finish('gap');
    const restart = rollout ? !scoring || !block
      : !scoring || !(forecastHours > 0) || forecastElapsed >= forecastHours - 1e-9;
    if (restart) {
      state.indoorC = a.indoorC;
      if (bounds) bounds.lower.indoorC = bounds.upper.indoorC = a.indoorC;
      forecastElapsed = 0;
    }
    if (rollout && scoring && !block && !unscored) block = { id: group, episodeId, start: time(a.timestamp), end: time(a.timestamp),
      hours: 0, coveredHours: 0, scoredHours: 0, absoluteDegreeHours: 0, persistenceDegreeHours: 0, maxErrorC: 0,
      persistenceStartC: a.indoorC, errors: [], phaseHours: {}, initialState: { ...state },
      initializationSupported: warmupHours >= requiredWarmupHours, warmupHours };
    const before = { ...state };
    if (missingMs || bounds) {
      bounds = boundedThermalInterval(valid(), bounds ?? { lower: state, upper: state }, segments, missing);
      state = midpoint(bounds);
    } else state = thermalInterval(valid(), state, segments);
    forecastElapsed += dt;
    if (unscored) continue;
    warmupHours += dt;
    if (!scoring || b.temperatureObservationFresh === false) continue;
    const errorC = rollout && bounds ? Math.max(Math.abs(b.indoorC - bounds.lower.indoorC), Math.abs(b.indoorC - bounds.upper.indoorC))
      : Math.abs(b.indoorC - state.indoorC);
    const weight = endpointWeight(a,b);
    if (!rollout) {
      if (warmupHours < requiredWarmupHours) continue;
      // One-interval rows score a rate; forecast rows score the error at its
      // elapsed horizon, scaled so each horizon contributes comparably.
      const scale = forecastHours > 0 ? Math.sqrt(forecastElapsed) : dt;
      squaredRates.push({ value:(errorC / scale) ** 2, weight });
      predictions.push({ predictedC: state.indoorC, actualC: b.indoorC, dt, scale, elapsedHours: forecastElapsed, segments,
        indoorC: a.indoorC, reserveC: before.reserveC, episodeId, timestamp: b.timestamp, weight,
        initializationSupported: warmupHours >= requiredWarmupHours,
        fireplaceIgnitions: (b.windowStart === time(a.timestamp) ? b : a).fireplaceIgnitions ?? [] });
    } else {
      block.end = time(b.timestamp);
      block.hours = (block.end - block.start) / HOUR;
      block.coveredHours += dt;
      block.scoredHours += dt*weight;
      block.absoluteDegreeHours += errorC * dt*weight;
      block.persistenceDegreeHours += Math.abs(b.indoorC - block.persistenceStartC) * dt*weight;
      block.maxErrorC = Math.max(block.maxErrorC, errorC);
      block.errors.push({ hours: block.hours, errorC });
      for (const segment of segments) block.phaseHours[segment.phase] = (block.phaseHours[segment.phase] ?? 0)
        + (segment.end - segment.start) / HOUR;
      if (!episodeId && block.hours >= 24) finish('duration');
    }
  }
  finish('end');
  const hours = blocks.reduce((sum, block) => sum + block.scoredHours, 0);
  const weights=squaredRates.reduce((sum,row)=>sum+row.weight,0);
  return { mse: weights ? squaredRates.reduce((sum,row)=>sum+row.value*row.weight,0)/weights : Infinity, predictions,
    maeC: hours ? blocks.reduce((sum, block) => sum + block.absoluteDegreeHours, 0) / hours : Infinity,
    maxErrorC: blocks.length ? Math.max(...blocks.map(block => block.maxErrorC)) : Infinity,
    persistenceMaeC: hours ? blocks.reduce((sum, block) => sum + block.persistenceDegreeHours, 0) / hours : Infinity,
    samples: blocks.length, horizons: blocks.map(block => block.hours), blocks, excluded, state, initialChoices: chosenStarts,
    lastEndpointFresh: samples.at(-1)?.temperatureObservationFresh !== false };
}

const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);
function independentVariation(vector, others) {
  const norm = dot(vector, vector);
  if (norm < 1e-12) return 0;
  const basis = [];
  for (const other of others) {
    let residual = [...other];
    for (const unit of basis) { const projection = dot(residual, unit); residual = residual.map((value, i) => value - projection * unit[i]); }
    const length = Math.sqrt(dot(residual, residual));
    if (length > 1e-8) basis.push(residual.map(value => value / length));
  }
  let residual = [...vector];
  for (const unit of basis) { const projection = dot(residual, unit); residual = residual.map((value, i) => value - projection * unit[i]); }
  return clamp(dot(residual, residual) / norm, 0, 1);
}

function parameterEvidence(model, samples, targetC, episodes, excludeFireplace = false, prepared = null) {
  const baseline = evaluateThermalModel(model, samples, { targetC, rollout: false, excludeFireplace, requireWarmup: true, prepared });
  const rows = baseline.predictions;
  const independentIntervals=rows.reduce((sum,row)=>sum+(row.weight??1),0);
  const days = new Set(rows.map(row => Math.floor(time(row.timestamp) / (24 * HOUR))));
  const sunlitDays = new Set(rows.filter(row => row.segments.some(segment => segment.solarRadiationWm2 > 50))
    .map(row => Math.floor(time(row.timestamp) / (24 * HOUR))));
  const names = ['lossPerHour', 'hydronicCPerKwh', 'solarCPerHourPerKwM2', 'fireplaceCPerKg'];
  const burns = observedBurns(rows).length;
  const fireFreeSamples = rows.filter(row => row.segments.every(segment => !hasFireplace(segment)
    && segment.fireplaceKnown === true)).length;
  const vectors = {}, inputVectors = {}, evidence = {};
  for (const name of names) {
    const perturbed = structuredClone(model), value = model.parameters[name];
    const changed = clamp(value + Math.max(name === 'fireplaceCPerKg' ? 0.05 : 0.001, value * 0.1), ...BOUNDS[name]);
    perturbed.parameters[name] = changed === value ? value * 0.9 : changed;
    const predictions = evaluateThermalModel(perturbed, samples, { targetC, rollout: false, excludeFireplace, requireWarmup: true, prepared }).predictions;
    vectors[name] = predictions.map((row, i) => (row.predictedC - rows[i].predictedC) / row.dt * Math.sqrt(rows[i].weight ?? 1));
    inputVectors[name] = rows.map(row => row.segments.reduce((sum, segment) => {
      const value = name === 'lossPerHour' ? row.indoorC - segment.outdoorC
        : name === 'hydronicCPerKwh' ? estimateHydronicHeat(segment, model.performance).hydronicKw
          : name === 'solarCPerHourPerKwM2' ? segment.solarRadiationWm2 / 1000
            : name === 'fireplaceCPerKg' ? segment.fireplaceKgPerHour ?? 0 : segment.auxKw;
      return sum + value * (segment.end - segment.start) / HOUR;
    }, 0) / row.dt * Math.sqrt(row.weight ?? 1));
    const sensitivity = independentIntervals ? Math.sqrt(dot(vectors[name], vectors[name]) / independentIntervals) : 0;
    const reason = independentIntervals < 96 || days.size < 3 ? 'fewer-than-three-days-of-observed-heat-input'
      : name === 'solarCPerHourPerKwM2' && sunlitDays.size < 3 ? 'fewer-than-three-sunlit-days'
          : name === 'fireplaceCPerKg' && (burns < 3 || !thermalEvidenceReady(model))
            ? 'fireplace-requires-validated-house-response-and-three-separated-burns'
          : sensitivity < 0.002 ? 'insensitive-to-available-inputs' : null;
    evidence[name] = { status: reason ? 'fixed' : 'candidate', reason, sensitivityCPerHour: sensitivity,
      coefficientChange: perturbed.parameters[name] - value, perturbation: 'bounded coefficient perturbation',
      observedIntervals: rows.length, independentIntervals, observedDays: days.size,
      ...(name === 'fireplaceCPerKg' ? { burns, fireFreeSamples,
        coreAnchor: thermalEvidenceReady(model) ? 'previously-validated-house-response' : 'unavailable' } : {}) };
  }
  const eligible = names.filter(name => evidence[name].status === 'candidate');
  for (const name of eligible) {
    // A fire cannot acquire evidence merely because a confounding solar or
    // compressor coefficient is fixed rather than currently eligible for fitting.
    const others = names.filter(other => other !== name); // Fixed uncertain peers can still confound identification.
    const variation = Math.min(independentVariation(vectors[name], others.map(other => vectors[other])),
      independentVariation(inputVectors[name], others.map(other => inputVectors[other])));
    evidence[name].independentVariation = variation;
    evidence[name].status = variation >= 0.01 ? 'identified' : 'fixed';
    evidence[name].reason = variation >= 0.01 ? null : 'confounded-with-other-heat-inputs';
  }
  for (const name of ['memoryExchangePerHour', 'reserveTimeHours']) evidence[name] = {
    status: 'fixed', reason: 'unmeasured-slow-state; fixed-structural-prior', observedIntervals: rows.length };
  return { evidence, rows, sunlitDays: sunlitDays.size, fireFreeSamples, burns };
}

function responseTotals(model, rows, episodes) {
  const allowed = new Set(episodes.map(episode => episode.id)), totals = new Map();
  for (const row of rows) for (const segment of row.segments) {
    // DHW routing removes the opportunity for space heating independently of
    // the requested treatment. Keep it in the thermal input history, but never
    // learn that its zero routed space heat proves tariff suppression.
    if(segment.auxRoute==='dhw'||fireplaceAffectsLearning(segment))continue;
    const id = segment.episodeId ?? row.episodeId;
    if (!allowed.has(id)) continue;
    const treatmentKey = segment.treatmentKey ?? 'native';
    const key = `${id}:${segment.phase}:${treatmentKey}`, hours = (segment.end - segment.start) / HOUR;
    const nominal = predictEquipmentDuty({ ...model, equipmentResponse: null },
      { indoorC: row.indoorC, reserveC: row.reserveC }, { ...segment, responseRatio: 1 }, hours).compressorDuty;
    const total = totals.get(key) ?? { id, phase: segment.phase, treatmentKey, hours: 0, dutyHours: 0, nominalDutyHours: 0,
      maxRoomBoostC: 0, intervals: [] };
    total.hours += hours; total.dutyHours += segment.compressorDuty * hours; total.nominalDutyHours += nominal * hours;
    total.maxRoomBoostC = Math.max(total.maxRoomBoostC, finite(segment.roomBoostC) ? segment.roomBoostC : 0);
    total.intervals.push({ hours, nominalDuty: nominal, observedDuty: segment.compressorDuty });
    totals.set(key, total);
  }
  return [...totals.values()];
}

export function fitEquipmentResponse(model, trainingRows, holdoutRows, trainingEpisodes, holdoutEpisodes) {
  const training = responseTotals(model, trainingRows, trainingEpisodes);
  const validation = responseTotals(model, holdoutRows, holdoutEpisodes);
  const phases = {}, checked = {}, treatments = Object.create(null);
  for (const phase of PHASES.filter(phase => phase !== 'normal')) {
    const keys=[...new Set([...training,...validation].filter(row=>row.phase===phase).map(row=>row.treatmentKey))];
    treatments[phase]=Object.create(null);
    for(const treatmentKey of keys){
      const rows = training.filter(row => row.phase === phase && row.treatmentKey === treatmentKey
        && row.nominalDutyHours >= 0.05 && row.hours >= MIN_ACTION_HOURS);
      if (!rows.length) continue;
      // This is a ratio to estimated Normal demand, not a physical duty.
      // It can exceed two when observed demand contradicts a small prior.
      // Only the resulting compressor duty is bounded to [0, 1].
      const ratios = rows.map(row => Math.max(0, row.dutyHours / row.nominalDutyHours));
      // The configured estimate starts an empty model. Once representative
      // covered episodes exist, use their equal-weight response estimates.
      // Fixed seed weight must not invent suppression after unchanged demand,
      // or discard a real partial response. Confidence is checked separately.
      const ratio = mean(ratios);
      const trainingDurations = rows.map(row => row.hours).sort((a, b) => b - a);
      const estimate = { ratio, treatmentKey, trainingEpisodes: rows.length, basis: 'episode-weighted ratio to normal-demand prior',
        minDurationHours: Math.min(...rows.map(row => row.hours)), maxDurationHours: trainingDurations[2] ?? 0,
        maxRoomBoostC: rows.map(row => row.maxRoomBoostC).sort((a, b) => b - a)[2] ?? 0 };
      const later = validation.filter(row => row.phase === phase && row.treatmentKey === treatmentKey
        && row.hours >= MIN_ACTION_HOURS && row.nominalDutyHours >= 0.05);
      const errors = later.map(row => (row.intervals.reduce((sum, interval) => sum
        + clamp(interval.nominalDuty * ratio, 0, 1) * interval.hours, 0) - row.dutyHours) / row.hours);
      const intervalErrors = later.map(row => row.intervals.reduce((sum, interval) => sum
        + Math.abs(clamp(interval.nominalDuty * ratio, 0, 1) - interval.observedDuty) * interval.hours, 0) / row.hours);
      const baselineErrors = later.map(row => Math.abs(row.nominalDutyHours - row.dutyHours) / row.hours);
      const maeDuty = errors.length ? mean(errors.map(Math.abs)) : null, biasDuty = errors.length ? mean(errors) : null;
      const evidence = { treatmentKey, episodes: later.length, maeDuty, biasDuty,
        // Ratios are relative to the normal duty these house terms predict.
        houseResponse: { lossPerHour: model.parameters.lossPerHour, hydronicCPerKwh: model.parameters.hydronicCPerKwh },
        metric: 'episode mean duty error; interval error reported separately for timing uncertainty',
        intervalMaeDuty: intervalErrors.length ? mean(intervalErrors) : null,
        accepted: rows.length >= MIN_PHASE_EPISODES && later.length >= MIN_PHASE_EPISODES
          && maeDuty <= 0.2 && Math.abs(biasDuty) <= 0.15 && maeDuty <= mean(baselineErrors) * 0.95 + 0.01,
        minDurationHours: later.length ? Math.min(...later.map(row => row.hours)) : null,
        maxRoomBoostC: later.length >= 3 ? Math.min(estimate.maxRoomBoostC,
          later.map(row => row.maxRoomBoostC).sort((a, b) => b - a)[2]) : 0,
        maxDurationHours: later.length >= 3
          ? Math.min(estimate.maxDurationHours, later.map(row => row.hours).sort((a, b) => b - a)[2]) : 0 };
      treatments[phase][treatmentKey]={...estimate,validation:evidence};
    }
    const latest=keys.map(key=>treatments[phase][key]).filter(Boolean).at(-1);
    if(latest){const {validation,...estimate}=latest;phases[phase]=estimate;checked[phase]=validation;}
  }
  return { phases,treatments, validation: { kind: 'held-out-conditional-equipment-response',
    conditionalOn: ['recorded indoor temperature', 'recorded outdoor temperature', 'requested phase and boost'],
    limitation: 'Does not validate full planner trajectories, auxiliary forecasts or economic benefit', phases: checked } };
}

export function thermalErrorEnvelope(validation) {
  const points = [];
  let previous = START_READING_C;
  for (const hours of [0.25, 0.5, 1, 2, 4, 8, 12, 24]) {
    const maxima = validation.blocks.filter(block => block.hours >= hours)
      .map(block => block.errors.filter(error => error.hours <= hours).map(error => error.errorC))
      .filter(errors => errors.length > 0).map(errors => Math.max(...errors));
    if (maxima.length < 3) continue;
    // A conservative observed envelope plus a measurement allowance; no claimed
    // probability level from a handful of correlated records.
    previous = Math.max(previous, Math.max(...maxima) + 0.1);
    points.push({ hours, errorC: previous, blocks: maxima.length, basis: 'sampled-endpoints-within-horizon' });
  }
  return points.length ? { kind: 'observed-trajectory-envelope', points,
    extrapolationCPerHour: Math.max(0.05, validation.maxErrorC / Math.max(1, Math.max(...validation.horizons))),
    limitation: 'Sampled endpoints only; shorter unsupported horizons inherit a later bound plus the engineering floor, not measured support or between-sample guarantees' } : null;
}

/** Learned thermal coefficients. The storage terms remain structural priors. */
export const LEARNED_THERMAL_PARAMETERS = Object.freeze(['lossPerHour', 'hydronicCPerKwh', 'solarCPerHourPerKwM2', 'fireplaceCPerKg']);
/** House loss and heat-pump response are positive scale factors whose
 * uncertainty is multiplicative, so they are learned as logarithms of their
 * ratio to the current values. Solar and fireplace responses may honestly be
 * zero and are learned linearly, relative to their starting values. */
const LOG_LEARNED_PARAMETERS = new Set(['lossPerHour', 'hydronicCPerKwh']);
/** Starting uncertainty of each learned coefficient in those units. A house can
 * differ from the shared calibration by about a factor of two either way (0.7
 * in log units); the fireplace response starts as 0.15 ± 0.15 °C/kg. */
const PRIOR_RELATIVE_SD = Object.freeze({ lossPerHour: 0.7, hydronicCPerKwh: 0.7, solarCPerHourPerKwM2: 0.6, fireplaceCPerKg: 1 });
const POSTERIOR_BASIS = 'log-house-terms-relative-heat-inputs';
/** Largest change (log ratio, about 10%) in predicted normal duty over which a
 * checked action response is retained without fresh episodes. */
const MAX_RETAINED_DUTY_SCALE_CHANGE = Math.log(1.1);
/** A learned coefficient is identified once this house's observations have
 * contributed at least three times the starting information, halving its
 * starting uncertainty: it is then determined by this house, not by the shared
 * calibration. It must also have varied independently of the other heat inputs
 * in at least one learning window; otherwise a misjudged peer could be absorbed
 * into it. Planning margins come from measured prediction errors instead. */
const identifiedRelativeSd = name => PRIOR_RELATIVE_SD[name] / 2;
/** Information gathered from observations decays towards the starting prior with
 * this time constant, so a lasting change in the house can still be learned. */
const POSTERIOR_MEMORY_DAYS = 120;
/** Learning scores forecasts from measured starts over this horizon. */
const FIT_FORECAST_HOURS = 6;
/** A step must reduce the posterior objective by this relative amount. */
const MIN_FIT_GAIN = 1e-9;
/** Linearly learned coefficients are scaled by their starting values; a
 * starting value near zero uses 5% of the allowed range instead. */
const priorScale = (prior, key) => Math.max(Math.abs(prior.parameters[key]), 0.05 * (BOUNDS[key][1] - BOUNDS[key][0]));

/** Starting posterior: the configured starting coefficients and their prior
 * information, in the learning units above. */
function initialThermalPosterior(prior) {
  const keys = LEARNED_THERMAL_PARAMETERS;
  return { keys: [...keys], basis: POSTERIOR_BASIS, through: null, updates: 0,
    independent: Object.fromEntries(keys.map(key => [key, false])),
    information: keys.map((a, i) => keys.map((b, j) => i === j ? 1 / PRIOR_RELATIVE_SD[a] ** 2 : 0)),
    priorInformation: keys.map((a, i) => keys.map((b, j) => i === j ? 1 / PRIOR_RELATIVE_SD[a] ** 2 : 0)) };
}

function validPosterior(posterior) {
  const n = LEARNED_THERMAL_PARAMETERS.length, square = matrix => Array.isArray(matrix) && matrix.length === n
    && matrix.every(row => Array.isArray(row) && row.length === n && row.every(finite));
  return posterior && posterior.basis === POSTERIOR_BASIS
    && LEARNED_THERMAL_PARAMETERS.every((key, i) => posterior.keys?.[i] === key)
    && square(posterior.information) && square(posterior.priorInformation)
    && LEARNED_THERMAL_PARAMETERS.every(key => typeof posterior.independent?.[key] === 'boolean')
    && (posterior.through === null || finite(time(posterior.through)));
}

/** Older observation information fades towards the starting prior. */
function agedInformation(posterior, untilMs) {
  const since = time(posterior.through);
  const keep = finite(since) ? Math.exp(-Math.max(0, untilMs - since) / (POSTERIOR_MEMORY_DAYS * 24 * HOUR)) : 1;
  return posterior.information.map((row, i) => row.map((value, j) =>
    posterior.priorInformation[i][j] + (value - posterior.priorInformation[i][j]) * keep));
}

/** Marginal standard deviation of each learned coefficient, relative to its
 * starting value. */
function posteriorSpread(posterior) {
  const n = posterior.keys.length;
  return Object.fromEntries(posterior.keys.map((key, i) => {
    const column = solveSmall(posterior.information, Array.from({ length: n }, (_, j) => j === i ? 1 : 0));
    return [key, column && column[i] > 0 ? Math.sqrt(column[i]) : Infinity];
  }));
}

/** Solve a small symmetric positive-definite system by Gaussian elimination. */
function solveSmall(matrix, vector) {
  const n = vector.length, a = matrix.map((row, i) => [...row, vector[i]]);
  for (let column = 0; column < n; column++) {
    let pivot = column;
    for (let row = column + 1; row < n; row++) if (Math.abs(a[row][column]) > Math.abs(a[pivot][column])) pivot = row;
    if (!(Math.abs(a[pivot][column]) > 1e-300)) return null;
    [a[column], a[pivot]] = [a[pivot], a[column]];
    for (let row = column + 1; row < n; row++) {
      const factor = a[row][column] / a[column][column];
      for (let k = column; k <= n; k++) a[row][k] -= factor * a[column][k];
    }
  }
  const x = new Array(n).fill(0);
  for (let row = n - 1; row >= 0; row--) {
    let sum = a[row][n];
    for (let k = row + 1; k < n; k++) sum -= a[row][k] * x[k];
    x[row] = sum / a[row][row];
  }
  return x.every(finite) ? x : null;
}

/** Evidence discount for correlated forecast errors. Errors accumulate along a
 * forecast, and an unmodelled daily pattern links the forecasts of one day, so
 * rows are far from independent. With enough days, the discount compares the
 * naive information with a day-clustered (sandwich) estimate and keeps the
 * larger discount in any direction. With few days, each day counts as at most
 * one independent observation. Never below one. */
function evidenceInflation(rows, residual, columns, noise) {
  const k = columns.length, days = new Map();
  rows.forEach((row, i) => {
    const day = Math.floor(time(row.timestamp) / (24 * HOUR));
    const score = days.get(day) ?? new Array(k).fill(0);
    for (let c = 0; c < k; c++) score[c] += columns[c][i] * residual[i];
    days.set(day, score);
  });
  const clusters = [...days.values()], count = clusters.length;
  const fallback = Math.max(1, rows.length / Math.max(1, count));
  if (count < k + 2) return fallback;
  // Naive information H/noise against robust H S^-1 H: the discount is the
  // largest eigenvalue of H^-1 S / noise, found by power iteration.
  const hessian = columns.map(a => columns.map(b => dot(a, b)));
  const correction = count / (count - 1);
  const spread = columns.map((_, a) => columns.map((__, b) =>
    correction * clusters.reduce((sum, score) => sum + score[a] * score[b], 0)));
  let vector = new Array(k).fill(1 / Math.sqrt(k)), ratio = 0;
  for (let iteration = 0; iteration < 50; iteration++) {
    const next = solveSmall(hessian, spread.map(row => dot(row, vector)));
    if (!next) return fallback;
    const norm = Math.sqrt(dot(next, next));
    if (!(norm > 0)) return 1;
    ratio = norm;
    vector = next.map(value => value / norm);
  }
  return Math.max(1, ratio / noise);
}

/** Bayesian update of the learned coefficients from observations not used
 * before. Each coefficient group is refined by damped Gauss-Newton on 6-hour
 * forecast errors from measured starts plus the carried information about the
 * current coefficients. The data's own information, discounted for correlated
 * forecast errors, is then added to the carried information. Unobserved
 * directions keep their current values; nothing is learned twice. */
function updateThermalPosterior(model, prior, samples, posterior, { targetC, prepared, scoreFrom, firePresent, groups }) {
  const keys = LEARNED_THERMAL_PARAMETERS;
  const scale = keys.map(key => priorScale(prior, key));
  // Learning units: log ratio for house terms, scaled difference for heat inputs.
  const logUnits = keys.map(key => LOG_LEARNED_PARAMETERS.has(key));
  const unitOffset = (i, value, from) => logUnits[i] ? Math.log(value / from) : (value - from) / scale[i];
  const unitSize = (i, value) => logUnits[i] ? value : scale[i];
  const unitStep = (i, value, delta) => logUnits[i] ? value * Math.exp(delta) : value + delta * scale[i];
  let current = structuredClone(model), evaluations = 0;
  const information = posterior.information.map(row => [...row]);
  const centre = keys.map(key => model.parameters[key]);
  // The best-fitting stored-heat start of each run is a discrete choice. It is
  // selected at the current coefficients and then held for derivatives and trial
  // steps, so a flip between starts never appears as a steep coefficient effect.
  let starts = null;
  const run = (candidate, fireplace, initialChoices) => {
    evaluations++;
    return evaluateThermalModel(candidate, samples, { targetC, scoreFrom, rollout: false, forecastHours: FIT_FORECAST_HOURS,
      excludeFireplace: firePresent && !fireplace || 'unmodelled', requireWarmup: true, prepared, initialChoices });
  };
  const select = (candidate, fireplace) => { const result = run(candidate, fireplace, null); starts = result.initialChoices; return result.predictions; };
  const evaluate = (candidate, fireplace) => run(candidate, fireplace, starts).predictions;
  const summary = [];
  for (const group of groups.filter(group => group.length)) {
    const fireplace = group.includes('fireplaceCPerKg');
    const index = group.map(key => keys.indexOf(key));
    let rows = select(current, fireplace);
    if (rows.length < 8) { summary.push({ group, rows: rows.length, skipped: 'too-few-new-forecast-rows' }); continue; }
    const residualOf = list => list.map(row => (row.actualC - row.predictedC) / row.scale * Math.sqrt(row.weight ?? 1));
    // The noise level is fixed for this update from the current coefficients.
    // Evidence weight: inverse noise variance, discounted for correlated errors
    // within one forecast. It is estimated at the coefficients being judged.
    const evidenceAt = (list, columns) => {
      const residual = residualOf(list);
      const noise = Math.max(1e-6, residual.reduce((sum, value) => sum + value * value, 0) / list.length);
      const inflation = columns ? evidenceInflation(list, residual, columns, noise) : list.length;
      return { noise, inflation, scale: 1 / (noise * inflation) };
    };
    const priorBlock = index.map(i => index.map(j => information[i][j]));
    const offset = values => index.map((i, k) => unitOffset(i, values[k], centre[i]));
    // Columns depend only on the candidate, the rows and the held starts. The
    // loop replaces rather than mutates them, so a repeated request for the
    // same objects (iteration 0 after selection, or after a final failed
    // iteration) reuses the identical columns instead of re-evaluating them.
    let lastColumns = null;
    const columnsAt = (candidate, list) => {
      if (lastColumns?.candidate === candidate && lastColumns.list === list && lastColumns.starts === starts)
        return lastColumns.columns;
      const columns = computeColumns(candidate, list);
      lastColumns = { candidate, list, starts, columns };
      return columns;
    };
    const computeColumns = (candidate, list) => {
      const columns = [];
      for (const [k, key] of group.entries()) {
        const [lower, upper] = BOUNDS[key], value = candidate.parameters[key];
        // Columns are derivatives with respect to the coefficient in learning units.
        let step = Math.max(Math.abs(value) * 0.01, (upper - lower) * 1e-4);
        if (value + step > upper) step = -step;
        const perturbed = structuredClone(candidate);
        perturbed.parameters[key] = value + step;
        const shifted = evaluate(perturbed, fireplace);
        if (shifted.length !== list.length) return null;
        columns.push(list.map((row, i) => -(shifted[i].predictedC - row.predictedC) / row.scale
          * Math.sqrt(row.weight ?? 1) * unitSize(index[k], value) / step));
      }
      return columns;
    };
    let jacobian = columnsAt(current, rows);
    if (!jacobian) return null;
    let evidence = evidenceAt(rows, jacobian);
    // A start far from the truth inflates the noise estimate and would understate
    // the data; re-estimate it at the solution and refine again if it changed.
    for (let pass = 0; pass < 3; pass++) {
      if (pass) { rows = select(current, fireplace); jacobian = columnsAt(current, rows); if (!jacobian) return null; }
      const evidenceScale = evidence.scale;
      const objective = (list, values) => {
        const residual = residualOf(list), u = offset(values);
        return residual.reduce((sum, value) => sum + value * value, 0) * evidenceScale
          + u.reduce((sum, a, k) => sum + a * u.reduce((inner, b, l) => inner + priorBlock[k][l] * b, 0), 0);
      };
      let values = group.map(key => current.parameters[key]), score = objective(rows, values), damping = 1e-3;
      for (let iteration = 0; iteration < 8; iteration++) {
        jacobian = columnsAt(current, rows);
        if (!jacobian) return null;
        const residual = residualOf(rows), u = offset(values);
        const normal = group.map((_, k) => group.map((__, l) => dot(jacobian[k], jacobian[l]) * evidenceScale + priorBlock[k][l]));
        const gradient = group.map((_, k) => dot(jacobian[k], residual) * evidenceScale
          + u.reduce((sum, value, l) => sum + priorBlock[k][l] * value, 0));
        let improved = false;
        for (let attempt = 0; attempt < 6 && !improved; attempt++, damping *= 8) {
          const delta = solveSmall(normal.map((row, k) => row.map((value, l) => value + (k === l ? damping * normal[k][k] : 0))),
            gradient.map(value => -value));
          if (!delta) break;
          const trial = structuredClone(current);
          group.forEach((key, k) => { trial.parameters[key] = clamp(unitStep(index[k], current.parameters[key], delta[k]), ...BOUNDS[key]); });
          if (group.every(key => trial.parameters[key] === current.parameters[key])) break;
          const trialRows = evaluate(trial, fireplace);
          if (trialRows.length !== rows.length) continue;
          const trialValues = group.map(key => trial.parameters[key]), trialScore = objective(trialRows, trialValues);
          if (score - trialScore > score * MIN_FIT_GAIN) {
            current = trial; rows = trialRows; values = trialValues; score = trialScore;
            improved = true; damping = Math.max(1e-6, damping / 64);
          }
        }
        if (!improved) break;
      }
      jacobian = columnsAt(current, rows);
      if (!jacobian) return null;
      const updated = evidenceAt(rows, jacobian);
      const settled = Math.abs(updated.scale / evidence.scale - 1) < 0.2;
      evidence = updated;
      if (settled) break;
    }
    // Carried information plus this update's evidence, at the updated values.
    index.forEach((i, k) => index.forEach((j, l) => {
      information[i][j] = priorBlock[k][l] + dot(jacobian[k], jacobian[l]) * evidence.scale;
    }));
    summary.push({ group, rows: rows.length, noise: evidence.noise, inflation: evidence.inflation });
  }
  return { model: current, information, evaluations, summary };
}

/** Updates the house coefficients and, when its evidence allows, the fireplace
 * response. Wood heat is the less certain input: a fireplace update that fails
 * its checks must not hold back the house coefficients, which are then updated
 * alone while the fireplace keeps its current response. */
export function fitAdaptiveModel(cp, config = {}) {
  const joint = fitThermalUpdate(cp, config);
  if (joint.accepted || joint.parameterEvidence?.fireplaceCPerKg?.status !== 'identified') return joint;
  return fitThermalUpdate(cp, config, { fireplaceRejection: joint.reason });
}

function fitThermalUpdate(cp, config, { fireplaceRejection = null } = {}) {
  const byTime = new Map([...(cp.episodeArchive ?? []).flatMap(entry => entry.samples), ...cp.samples]
    .map(sample => [time(sample.timestamp), sample]));
  const samples = [...byTime.values()].sort((a, b) => time(a.timestamp) - time(b.timestamp));
  // The recent observation window moves even if action episodes stop arriving.
  // Archived episodes still have to lie wholly on the eligible side of the split.
  const recent = cp.samples.length ? cp.samples : samples;
  const boundary = time(recent[Math.floor(recent.length * 0.7)]?.timestamp);
  let split = samples.findIndex(sample => time(sample.timestamp) >= boundary);
  const splitDay = Math.floor(time(samples[split]?.timestamp) / (24 * HOUR));
  while (split > 0 && (Math.floor(time(samples[split - 1].timestamp) / (24 * HOUR)) === splitDay
    || samples[split]?.episodeId && samples[split - 1].episodeId === samples[split].episodeId)) split--;
  if (split < 32) return { accepted: false, reason: 'collecting-temperature-intervals' };
  // A supplied calibration may have used data beyond this fold's training
  // prefix. Its contributing history cannot provide an independent check.
  // Ordinary rechecks still revoke retained evidence when corrections disagree.
  // This provenance boundary never gates initial operation.
  const calibrationThrough=time(cp.model.initialModel?.trainingThrough??config.homeModel?.trainingThrough);
  const validateAfter = Math.max(time(samples[split - 1].timestamp) + 12 * HOUR,
    finite(calibrationThrough)?calibrationThrough+1:-Infinity);
  const scoreFrom = samples.findIndex((sample, i) => i >= split && time(sample.timestamp) >= validateAfter);
  if (scoreFrom < 0) return { accepted: false, reason: 'collecting-later-validation' };
  const training = samples.slice(0, split), prior = initialAdaptiveModel(config);
  const trainingEnd = time(training.at(-1).timestamp);
  const actionEpisodes = cp.episodeArchive ?? [];
  const earlierEpisodes = actionEpisodes.filter(episode => time(episode.endedAt) <= trainingEnd);
  const trainingScored = evaluateThermalModel(cp.model, training, { completeEpisodes: earlierEpisodes, requireWarmup: true });
  const completeTrainingIds = new Set(trainingScored.blocks.filter(block => block.completeEpisode).map(block => block.episodeId));
  const trainingEpisodes = earlierEpisodes.filter(episode => completeTrainingIds.has(episode.id));
  const phaseEpisodes = Object.fromEntries(PHASES.map(phase => [phase,
    trainingEpisodes.filter(episode => episode.phases.includes(phase)).length]));
  const targetC = cp.baselineC ?? (finite(config.targetC) ? config.targetC : 21);
  const preparedTraining = prepareThermalObservations(training, targetC);
  const preparedSamples = prepareThermalObservations(samples, targetC);
  const diagnostics = parameterEvidence(cp.model, training, targetC, trainingEpisodes, false, preparedTraining);
  const firePresent = samples.some(hasFireplace);
  // Uncertain internal heat must not be absorbed into the house-loss or heat-pump
  // response coefficients. Their objective and evidence use fire-free/negligible
  // intervals. An established anchor can identify wood from varying daily loads
  // without manufacturing a new multi-day no-fire requirement.
  if (firePresent) {
    const clean = parameterEvidence(cp.model, training, targetC, trainingEpisodes, true, preparedTraining);
    for (const name of Object.keys(diagnostics.evidence)) if (name !== 'fireplaceCPerKg')
      diagnostics.evidence[name] = clean.evidence[name];
  }
  // House coefficients learn cumulatively from every new observation; their
  // carried information keeps one short window from overriding earlier evidence.
  // The fireplace response also needs a validated house response and three
  // separated burns in the current window.
  const posterior = validPosterior(cp.model.posterior) ? cp.model.posterior : initialThermalPosterior(prior);
  const coreKeys = LEARNED_THERMAL_PARAMETERS.filter(name => name !== 'fireplaceCPerKg');
  // House coefficients are identified by accumulated evidence. The current
  // window's own check explains why it adds little, but cannot revoke earlier
  // evidence.
  const windowEvidence = Object.fromEntries(coreKeys.map(name => [name, diagnostics.evidence[name]]));
  const houseEvidence = value => {
    const spread = posteriorSpread(value);
    return Object.fromEntries(coreKeys.map(name => {
      const relativeSd = spread[name], window = windowEvidence[name], independent = value.independent[name];
      const identified = relativeSd <= identifiedRelativeSd(name) && independent;
      return [name, { ...window, status: identified ? 'identified' : 'accumulating',
        reason: identified ? null : window?.status === 'fixed' && window.reason ? window.reason
          : relativeSd > identifiedRelativeSd(name) ? 'starting-uncertainty-not-yet-halved' : 'awaiting-independent-input-variation',
        independentlyObserved: independent,
        relativeSd, priorRelativeSd: PRIOR_RELATIVE_SD[name], identifiedRelativeSd: identifiedRelativeSd(name),
        units: LOG_LEARNED_PARAMETERS.has(name) ? 'log-ratio' : 'relative-to-starting-value', basis: 'cumulative-posterior',
        currentWindowEvidence: { status: window?.status ?? null, reason: window?.reason ?? null } }];
    }));
  };
  // Until an update is accepted, evidence describes the coefficients in use.
  Object.assign(diagnostics.evidence, houseEvidence({ ...posterior, information: agedInformation(posterior, trainingEnd) }));
  if (fireplaceRejection && diagnostics.evidence.fireplaceCPerKg?.status === 'identified')
    diagnostics.evidence.fireplaceCPerKg = { ...diagnostics.evidence.fireplaceCPerKg, status: 'fixed',
      reason: 'fireplace-update-not-accepted', fireplaceRejection };
  const tunable = [...coreKeys, ...(diagnostics.evidence.fireplaceCPerKg?.status === 'identified' ? ['fireplaceCPerKg'] : [])];
  const assessmentOptions = { targetC, scoreFrom, completeEpisodes: cp.episodeArchive, requireWarmup: true,
    excludeFireplace: firePresent && !fireplaceEvidenceReady(cp.model) || 'unmodelled', prepared: preparedSamples };
  const assessed = evaluateThermalModel(cp.model, samples, assessmentOptions);
  const earlyIncumbent = assessed.samples >= 3 ? { validation: { ...cp.model.validation,
    accepted: assessed.maeC <= 0.35 && assessed.maxErrorC <= 0.75, kind: 'conditional-thermal',
    samples: assessed.samples, maeC: assessed.maeC, maxErrorC: assessed.maxErrorC,
    persistenceMaeC: assessed.persistenceMaeC, checkedFrom:samples[scoreFrom].timestamp,checkedThrough: samples.at(-1).timestamp,
    assessment: 'retained-coefficients-on-current-holdout' }, uncertainty: thermalErrorEnvelope(assessed) } : null;
  // Only observations after the carried posterior are new evidence. Earlier
  // retained samples still warm up the slow heat state.
  const newFrom = posterior.through === null ? 0
    : training.findIndex(sample => time(sample.timestamp) > time(posterior.through));
  if (newFrom < 0) return { accepted: false, reason: 'no-new-training-observations', incumbent: earlyIncumbent, parameterEvidence: diagnostics.evidence };
  // House coefficients are updated on fire-free intervals; the fireplace response
  // on all intervals with the house held fixed, so uncertain wood heat is never
  // absorbed into house loss or heat-pump response.
  const carried = agedInformation(posterior, trainingEnd);
  const update = updateThermalPosterior(cp.model, prior, training, { ...posterior, information: carried }, {
      targetC, prepared: preparedTraining, scoreFrom: newFrom, firePresent,
      groups: [coreKeys, tunable.filter(name => name === 'fireplaceCPerKg')] });
  if (!update || update.summary.every(group => group.skipped)) {
    // Name the cause: without any observed heat input nothing can be learned,
    // however good the temperatures are.
    const observedInputs = training.slice(newFrom).some(sample => usableInputs(sampleInputs(sample, targetC), true));
    return { accepted: false, reason: observedInputs ? 'no-usable-temperature-intervals' : 'insufficient-independent-observed-inputs',
      incumbent: earlyIncumbent, parameterEvidence: diagnostics.evidence };
  }
  let candidate = update.model;
  // Coefficients informed by this update: it added information or moved them.
  const fitted = tunable.filter(name => {
    const i = LEARNED_THERMAL_PARAMETERS.indexOf(name);
    return update.information[i][i] - carried[i][i] > 0.01 * posterior.priorInformation[i][i]
      || candidate.parameters[name] !== cp.model.parameters[name];
  });
  candidate.posterior = { ...posterior, information: update.information, through: training.at(-1).timestamp,
    updates: posterior.updates + 1, independent: Object.fromEntries(LEARNED_THERMAL_PARAMETERS.map(key =>
      [key, posterior.independent[key] || windowEvidence[key]?.status === 'identified'])) };
  const validationOptions = { targetC, scoreFrom, completeEpisodes: cp.episodeArchive, requireWarmup: true,
    excludeFireplace: firePresent && !tunable.includes('fireplaceCPerKg') && !fireplaceEvidenceReady(cp.model) || 'unmodelled',
    prepared: preparedSamples };
  let validation = evaluateThermalModel(candidate, samples, validationOptions);
  if (validation.samples < 3) return { accepted: false, reason: 'collecting-later-validation', parameterEvidence: diagnostics.evidence };
  const previous = evaluateThermalModel(cp.model, samples, validationOptions);
  const incumbent = { validation: { ...cp.model.validation, kind: 'conditional-thermal',
    accepted: previous.samples >= 3 && previous.maeC <= 0.35 && previous.maxErrorC <= 0.75,
    samples: previous.samples, maeC: previous.maeC, maxErrorC: previous.maxErrorC,
    persistenceMaeC: previous.persistenceMaeC, checkedFrom:samples[scoreFrom].timestamp,checkedThrough: samples.at(-1).timestamp,
    assessment: 'retained-coefficients-on-current-holdout' }, uncertainty: thermalErrorEnvelope(previous) };
  // Acceptance compares the candidate with the model that planning would
  // otherwise keep using, within absolute error limits. Holding the starting
  // temperature is reported but is not a planning alternative: in a house held
  // near its target it wins in Normal operation while predicting nothing about
  // a reduction, so it must not keep the starting estimates in control forever.
  if (validation.maeC > 0.35 || validation.maxErrorC > 0.75
    || validation.maeC > previous.maeC * 1.05 + 0.02)
    return { accepted: false, reason: incumbent.validation.accepted ? 'retained-better-predictions' : 'current-holdout-failed',
      incumbent, parameterEvidence: diagnostics.evidence,
      validation: { accepted: false, kind: 'conditional-thermal', maeC: validation.maeC,
        maxErrorC: validation.maxErrorC, previousMaeC: previous.maeC, previousMaxErrorC: previous.maxErrorC, samples: validation.samples } };
  const holdoutRows = evaluateThermalModel(candidate, samples, { targetC, scoreFrom, rollout: false, requireWarmup: true,
    prepared: preparedSamples }).predictions;
  const trainingBurns = observedBurns(diagnostics.rows);
  const validationBurns = observedBurns(holdoutRows).filter(burn =>
    !trainingBurns.some(previousBurn => Math.abs(burn.startedAt - previousBurn.startedAt) < 24 * HOUR));
  if (tunable.includes('fireplaceCPerKg') && validationBurns.length < 3)
    return { accepted: false, reason: 'collecting-three-later-fireplace-burns', incumbent, parameterEvidence: diagnostics.evidence };
  const scoredIds = new Set(validation.blocks.filter(block => block.completeEpisode).map(block => block.episodeId));
  const heldoutEpisodes = actionEpisodes.filter(episode => scoredIds.has(episode.id));
  const fireEpisodeIds = new Set([...diagnostics.rows, ...holdoutRows].filter(row => row.segments.some(hasFireplace))
    .flatMap(row => [row.episodeId, ...row.segments.map(segment => segment.episodeId)]).filter(Boolean));
  const cleanTrainingEpisodes = trainingEpisodes.filter(episode => !fireEpisodeIds.has(episode.id));
  const cleanHeldoutEpisodes = heldoutEpisodes.filter(episode => !fireEpisodeIds.has(episode.id));
  candidate.equipmentResponse = fitEquipmentResponse(candidate, diagnostics.rows, holdoutRows,
    cleanTrainingEpisodes, cleanHeldoutEpisodes);
  // A checked action response is a ratio to the normal duty predicted by the
  // house terms it was checked with. With no fresh clean episodes of a phase,
  // retain it while the house terms still predict nearly the same normal
  // duty; a larger change needs fresh episodes.
  const normalDutyScale = parameters => parameters.lossPerHour / parameters.hydronicCPerKwh;
  for (const phase of PHASES.filter(phase => phase !== 'normal')) {
    const checkedWith = cp.model.equipmentResponse?.validation?.phases?.[phase]?.houseResponse ?? cp.model.parameters;
    if (!actionEvidenceReady(cp.model, phase)
      || Math.abs(Math.log(normalDutyScale(candidate.parameters) / normalDutyScale(checkedWith))) > MAX_RETAINED_DUTY_SCALE_CHANGE
      || [...cleanTrainingEpisodes, ...cleanHeldoutEpisodes].some(episode => episode.phases.includes(phase))) continue;
    candidate.equipmentResponse.phases[phase] = structuredClone(cp.model.equipmentResponse.phases[phase]);
    candidate.equipmentResponse.validation.phases[phase] = {
      ...structuredClone(cp.model.equipmentResponse.validation.phases[phase]), fitStatus: 'retained-unchanged' };
  }
  const phaseSamples = Object.fromEntries(PHASES.map(phase => [phase,
    diagnostics.rows.filter(row => row.segments.some(segment => segment.phase === phase)).length]));
  // Current-window identification controls what may change. Prior identification
  // of an unchanged coefficient remains valid even when daily fires leave no new
  // clean intervals; retaining it must never make that coefficient tunable here.
  Object.assign(diagnostics.evidence, houseEvidence(candidate.posterior));
  const retainedEvidence = structuredClone(diagnostics.evidence), retainedCoreParameters = [];
  // A learned coefficient this update did not inform keeps its accumulated
  // evidence, which remains the authority for its current uncertainty.
  if (thermalEvidenceReady(cp.model)) for (const [name, evidence] of Object.entries(retainedEvidence)) {
    if (name === 'fireplaceCPerKg' || fitted.includes(name) || evidence.basis !== 'cumulative-posterior'
      || candidate.parameters[name] !== cp.model.parameters[name] || evidence.status !== 'identified') continue;
    const previousEvidence = cp.model.validation.parameterEvidence?.[name] ?? {};
    retainedEvidence[name] = { ...evidence, fitStatus: 'retained-unchanged',
      retainedFrom: previousEvidence.retainedFrom ?? cp.model.trainedAt };
    retainedCoreParameters.push(name);
  }
  // Cumulative updates move the house coefficients only as far as new evidence
  // supports, so a checked fireplace response stays valid while it is unchanged.
  const retainedFireplace = !tunable.includes('fireplaceCPerKg')
    && candidate.parameters.fireplaceCPerKg === cp.model.parameters.fireplaceCPerKg && fireplaceEvidenceReady(cp.model);
  if (retainedFireplace) retainedEvidence.fireplaceCPerKg = {
    ...cp.model.validation.parameterEvidence.fireplaceCPerKg, fitStatus: 'retained-unchanged',
    retainedFrom: cp.model.validation.parameterEvidence.fireplaceCPerKg.retainedFrom ?? cp.model.trainedAt,
    currentWindowEvidence: diagnostics.evidence.fireplaceCPerKg };
  candidate.trainedAt = samples.at(-1).timestamp;
  candidate.uncertainty = thermalErrorEnvelope(validation);
  candidate.uncertaintyCPerHour = clamp(validation.maxErrorC / Math.max(1, Math.min(...validation.horizons)), 0.04, 0.6);
  candidate.validation = { accepted: true, kind: 'conditional-thermal', chronological: true, samples: validation.samples,
    maeC: validation.maeC, maxErrorC: validation.maxErrorC, persistenceMaeC: validation.persistenceMaeC,
    previousMaeC: previous.maeC, horizonHours: Math.min(...validation.horizons),
    maximumHorizonHours: Math.max(...validation.horizons),
    metric: 'duration-weighted trajectory temperature error in degrees C', embargoHours: 12,
    trainThrough: samples[split - 1].timestamp, validateFrom: samples[scoreFrom].timestamp,
    phaseSamples, phaseEpisodes, fittedParameters: fitted, parameterEvidence: retainedEvidence,
    phaseThermalEpisodes: Object.fromEntries(PHASES.map(phase => [phase,
      validation.blocks.filter(block => block.completeEpisode && block.phaseHours[phase] > 0).length])),
    phaseValidationSamples: Object.fromEntries(PHASES.map(phase => [phase,
      validation.blocks.filter(block => block.phaseHours[phase] > 0).length])),
    excludedValidationBlocks: validation.excluded, solarSamples: diagnostics.rows.length,
    sunlitSamples: diagnostics.rows.filter(row => row.segments.some(segment => segment.solarRadiationWm2 > 50)).length,
    sunlitValidationSamples: holdoutRows.filter(row => row.segments.some(segment => segment.solarRadiationWm2 > 50)).length,
    fireplaceFreeSamples: Math.max(diagnostics.fireFreeSamples, cp.model.validation?.fireplaceFreeSamples ?? 0),
    fireplace: retainedFireplace ? { ...cp.model.validation.fireplace, fitStatus: 'retained-unchanged' }
      : { accepted: tunable.includes('fireplaceCPerKg') && validationBurns.length >= 3,
      trainingBurns: trainingBurns.length, validationBurns: validationBurns.length,
      coreAnchor: { kind: thermalEvidenceReady(cp.model) ? 'previously-validated-house-response' : 'unavailable',
        trainedAt: cp.model.trainedAt, retainedParameters: retainedCoreParameters },
      currentKnownCleanTrainingIntervals: diagnostics.fireFreeSamples,
      cleanRateThresholdKgPerHour: FIREPLACE_RELEVANCE.cleanRateKgPerHour,
      excludedFromHouseFit: firePresent, responseShape: 'fixed-2h-rise-18h-release-120h-horizon',
      basis: 'effective temperature response per logged kg; no delivered-energy claim' },
    limitation: 'Thermal evidence is conditional on observed space-heating inputs; action response and full-cycle economics require separate validation' };
  candidate.lastAcceptedValidation = structuredClone(candidate.validation);
  candidate.provenance.status = thermalEvidenceReady(candidate) ? 'checked-conditional-thermal-estimates' : 'partial-thermal-evidence';
  const reconstruction = evaluateThermalModel(candidate, samples, { targetC, rollout: false, observedOnly: false,
    prepared: preparedSamples });
  const reconstructed = reconstruction.state;
  return { accepted: true, model: candidate, state: reconstructed
    ? { indoorC: reconstruction.lastEndpointFresh ? samples.at(-1).indoorC : reconstructed.indoorC,
      reserveC: reconstructed.reserveC, slabC: reconstructed.slabC ?? null, observedAt: samples.at(-1).timestamp } : null };
}

export function updateAdaptiveLearning(input, sample, { now = Date.now(), config = {} } = {}) {
  const nowAt = time(now);
  if (!finite(nowAt)) throw new TypeError('A valid current time is required');
  return appendAdaptiveSample(checkpoint(input, config), sample, { nowAt, config });
}

/** Historical pages avoid cloning/refitting the same checkpoint for every row. */
export function updateAdaptiveLearningBatch(input, samples, { now = Date.now(), config = {} } = {}) {
  if (!Array.isArray(samples) || samples.length > 512) throw new RangeError('Adaptive history needs a bounded page of at most 512 records');
  const nowAt = time(now);
  if (!finite(nowAt)) throw new TypeError('A valid current time is required');
  const cp = checkpoint(input, config), previousCursor = cp.cursor;
  for (const sample of samples) appendAdaptiveSample(cp, sample, { nowAt, config }, false);
  return cp.cursor === previousCursor ? cp : finishAdaptiveUpdate(cp, { nowAt, config });
}

function appendAdaptiveSample(cp, sample, { nowAt, config }, finish = true) {
  const at = time(sample?.timestamp);
  if (!finite(at) || at > nowAt || cp.cursor !== null && at <= time(cp.cursor)) return cp;
  const acceptedSample = validSample(sample);
  const normalized = acceptedSample ? { timestamp: new Date(at).toISOString(), indoorC: sample.indoorC,
    outdoorC: sample.outdoorC, solarRadiationWm2: finite(sample.solarRadiationWm2)
      && sample.solarRadiationWm2 >= 0 && sample.solarRadiationWm2 <= 2000 ? sample.solarRadiationWm2 : null,
    supplyC: sample.supplyC ?? null, brineC: sample.brineC ?? null,
    floorOverrideMode: sample.floorOverrideMode ?? 'off', treatmentKey: sample.treatmentKey ?? 'native',
    phase: sample.phase, roomBoostC: clamp(finite(sample.roomBoostC) ? sample.roomBoostC : 0, 0, 5),
    targetC: finite(sample.targetC) ? sample.targetC : null, regime: sample.regime, quality: sample.quality ?? [],
    heating: sample.heating ?? null, compressorDuty: finite(sample.compressorDuty) ? clamp(sample.compressorDuty, 0, 1) : null,
    powerKw: finite(sample.powerKw) && sample.powerKw >= 0 && sample.powerKw <= 30 ? sample.powerKw : null,
    auxKw: finite(sample.auxKw) && sample.auxKw >= 0 && sample.auxKw <= 20 ? sample.auxKw : null,
    thermalCompressorDuty: Object.hasOwn(sample, 'thermalCompressorDuty')
      ? finite(sample.thermalCompressorDuty) ? clamp(sample.thermalCompressorDuty, 0, 1) : null
      : finite(sample.compressorDuty) ? clamp(sample.compressorDuty, 0, 1) : null,
    thermalAuxKw: Object.hasOwn(sample, 'thermalAuxKw')
      ? finite(sample.thermalAuxKw) ? clamp(sample.thermalAuxKw, 0, 20) : null
      : finite(sample.auxKw) ? clamp(sample.auxKw, 0, 20) : null,
    energyBasis: ['measured', 'estimated'].includes(sample.energyBasis) ? sample.energyBasis : 'unknown',
    preheat: sample.phase === 'preheat' || sample.preheat === true,
    recovering: sample.phase === 'recovery' || sample.recovering === true,
    actualModeKnown: sample.actualModeKnown === true,
    ...(sample.fireplaceKgPerHour !== undefined ? { fireplaceKgPerHour: sample.fireplaceKgPerHour } : {}),
    ...(sample.fireplaceActive !== undefined ? { fireplaceActive: sample.fireplaceActive === true } : {}),
    ...(sample.fireplaceKnown !== undefined ? { fireplaceKnown: sample.fireplaceKnown === true } : {}),
    ...(sample.fireplaceEpisodeId ? { fireplaceEpisodeId: sample.fireplaceEpisodeId } : {}),
    ...(sample.fireplaceIgnitions?.length ? { fireplaceIgnitions: structuredClone(sample.fireplaceIgnitions) } : {}),
    episodeId: sample.episodeId ?? null,
    ...(sample.electricalContext ? { electricalContext: structuredClone(sample.electricalContext) } : {}),
    ...(sample.inputSegments ? { inputSegments: structuredClone(sample.inputSegments), windowStart: sample.windowStart } : {}),
  } : { timestamp: new Date(at).toISOString(), valid: false, quality: ['invalid-observation'],
    phase: sample.phase ?? null, regime: sample.regime ?? null, roomBoostC: sample.roomBoostC ?? null,
    preheat: sample.preheat === true, recovering: sample.recovering === true,
    ...(hasEstimatedIndoor(sample) ? { indoorEstimated: true } : {}),
    ...(sample.inputSegments ? { inputSegments: structuredClone(sample.inputSegments), windowStart: sample.windowStart } : {}) };
  if (sample.indoorSensors) normalized.indoorSensors = structuredClone(sample.indoorSensors);
  if (sample.measurementEpochAt !== undefined) normalized.measurementEpochAt = sample.measurementEpochAt;
  const previous = cp.samples.at(-1);
  cp.samples.push(normalized);
  cp.samples = cp.samples.slice(-MAX_SAMPLES);
  cp.cursor = normalized.timestamp;
  for (const episode of cp.episodeArchive) {
    const lastAt = time(episode.samples.at(-1)?.timestamp);
    if ((!finite(lastAt) || lastAt < (episode.observationTailUntil ?? time(episode.endedAt))) && (!finite(lastAt) || at > lastAt)) {
      // Cycle completion can precede the end of its final recording window.
      // Retain that window only when committed, including an invalid endpoint
      // as a barrier. Never reconstruct it from the current controller context.
      episode.samples.push(structuredClone(normalized));
    }
  }
  if (acceptedSample) {
    const dt = previous ? (at - time(previous.timestamp)) / HOUR : Infinity;
    const segments = validSample(previous) && dt >= 1 / 12 && dt <= 2
      ? intervalSegments(previous, normalized, cp.baselineC ?? 21) : [];
    const predicted = segments.length && segments.every(segment => usableInputs(segment, false))
      ? thermalInterval(checkedModel(cp.model), cp.state ?? initialHomeState(cp.model, previous.indoorC, sample.outdoorC, sample.solarRadiationWm2), segments)
      : initialHomeState(cp.model, sample.indoorC, sample.outdoorC, sample.solarRadiationWm2);
    const refreshed = genuineEndpoint(cp.lastObservedEndpoint ?? previous, normalized);
    cp.state = { indoorC: refreshed || !finite(predicted.indoorC) ? sample.indoorC : predicted.indoorC,
      reserveC: predicted.reserveC, slabC: predicted.slabC ?? null, observedAt: normalized.timestamp };
    if (refreshed) cp.lastObservedEndpoint = { indoorSensors: structuredClone(normalized.indoorSensors ?? {}) };
  } else cp.state = null;
  // Reference adaptation consumes each committed sample in the same order in
  // live operation, replay and batched historical processing. A page boundary
  // cannot skip exclusions or earn a larger temperature adjustment.
  cp.comfortLearning = updateComfortLearning(cp.comfortLearning, normalized, { reference: cp.comfortReference });
  cp.comfortReference = cp.comfortLearning.reference;
  cp.baselineC = cp.comfortReference?.targetC ?? cp.baselineC;
  cp.sinceFit++;
  return finish ? finishAdaptiveUpdate(cp, { nowAt, config }) : cp;
}

/** Response evidence uses observed input windows, irrespective of who requested
 * the treatment. It does not claim complete recovery, savings or an advance forecast. */
function refreshObservedResponse(cp) {
  const episodes = [...cp.episodeArchive].sort((a,b) => a.endedAt-b.endedAt);
  if (!episodes.length) return;
  const samples = [...new Map([...episodes.flatMap(row=>row.samples),...cp.samples].map(row=>[time(row.timestamp),row])).values()]
    .sort((a,b)=>time(a.timestamp)-time(b.timestamp));
  const rows=[];
  for (let i=1;i<samples.length;i++) {
    const a=samples[i-1], b=samples[i];
    if (!validSample(a)||!validSample(b)||time(b.timestamp)-time(a.timestamp)>2*HOUR) continue;
    const segments=intervalSegments(a,b,cp.baselineC??21);
    if (!segments.length||!segments.every(segment=>usableInputs(segment,true))) continue;
    rows.push({indoorC:a.indoorC,reserveC:initialHomeState(cp.model,a.indoorC,a.outdoorC,a.solarRadiationWm2).reserveC,
      segments, timestamp:b.timestamp});
  }
  // Immediate adaptation uses every covered treatment. Independent validation
  // belongs to fitAdaptiveModel's chronological split: the current thermal
  // model may already have seen these recent temperatures, so this refresh
  // cannot manufacture a fresh held-out response check.
  const fitted=fitEquipmentResponse(cp.model,rows,[],episodes,[]);
  if (!Object.keys(fitted.phases).length) return;
  const previous=cp.model.equipmentResponse;
  for(const phase of PHASES.filter(phase=>phase!=='normal')){
    const group=Object.assign(Object.create(null),previous?.treatments?.[phase]);
    const summary=previous?.phases?.[phase];
    if(summary?.treatmentKey&&!Object.hasOwn(group,summary.treatmentKey))group[summary.treatmentKey]={...summary,
      validation:previous.validation?.phases?.[phase]};
    for(const [key,estimate]of Object.entries(fitted.treatments[phase]??{})){
      const earlier=group[key];
      group[key]={...estimate,validation:earlier?.validation?.accepted===true&&earlier.ratio===estimate.ratio
        ?{...earlier.validation,fitStatus:'retained-unchanged'}:estimate.validation};
    }
    fitted.treatments[phase]=group;
    const latestKey=fitted.phases[phase]?.treatmentKey??summary?.treatmentKey;
    const latest=latestKey&&group[latestKey];
    if(latest){const {validation,...estimate}=latest;fitted.phases[phase]=estimate;fitted.validation.phases[phase]=validation;}
  }
  cp.model.equipmentResponse=fitted;
}

function finishAdaptiveUpdate(cp, { nowAt, config }) {
  const valid = cp.samples.filter(validSample);
  cp.health = { ...cp.health, processedThrough: cp.cursor, usableSamples: valid.length,
    retainedRecords: cp.samples.length, solarSamples: valid.filter(row => finite(row.solarRadiationWm2)).length,
    phaseSamples: Object.fromEntries(PHASES.map(phase => [phase, valid.filter(row => row.phase === phase).length])),
    evidence: valid.some(row => !row.actualModeKnown) ? 'includes-requested-modes' : 'observed-modes',
    electricityBasis: cp.model.energy?.basis ?? 'estimated' };
  if (cp.sinceFit >= REFIT_RECORDS) {
    cp.sinceFit = 0;
    const result = fitAdaptiveModel(cp, config);
    cp.health.lastFitAt = new Date(nowAt).toISOString();
    if (result.accepted) {
      cp.model = result.model;
      cp.state = result.state;
      cp.health = { ...cp.health, status: 'learning', reason: null, acceptedFits: (cp.health.acceptedFits ?? 0) + 1 };
    } else {
      if (result.incumbent && cp.model.validation) {
        if (cp.model.validation?.accepted && !cp.model.lastAcceptedValidation)
          cp.model.lastAcceptedValidation = structuredClone(cp.model.validation);
        cp.model.validation = result.incumbent.validation;
        cp.model.uncertainty = result.incumbent.uncertainty;
        cp.model.provenance.status = thermalEvidenceReady(cp.model)
          ? 'checked-conditional-thermal-estimates' : 'current-holdout-failed';
      }
      cp.health = { ...cp.health, status: result.incumbent?.validation.accepted === false
        ? 'current-holdout-failed' : cp.model.validation ? 'retained-previous' : 'prior-estimates',
        reason: result.reason, rejectedFits: (cp.health.rejectedFits ?? 0) + 1,
        rejectedValidation: result.validation ?? null };
    }
    if (result.parameterEvidence) cp.health.parameterEvidence = result.parameterEvidence;
    refreshObservedResponse(cp);
  }
  return cp;
}

/** Forecast checks apply only to comparable executed treatments. The bounded
 * records retain the original errors; simulation never contributes evidence. */
function summarizeForecastRecords(records) {
  const temperatureMaeC = records.length ? mean(records.map(record => record.temperatureMaeC)) : null;
  const energyRelativeError = records.length ? mean(records.map(record => record.energyRelativeError)) : null;
  const costRelativeError = records.length ? mean(records.map(record => record.costRelativeError)) : null;
  const minimumTemperatureErrorC = records.length ? Math.max(...records.map(record => record.minimumTemperatureErrorC)) : null;
  const accepted = records.length >= 3 && temperatureMaeC <= 0.5 && energyRelativeError <= 0.5 && costRelativeError <= 0.5
    && minimumTemperatureErrorC <= 0.75;
  const durations = records.map(record => record.reductionHours).sort((a, b) => b - a);
  return { kind: 'frozen-advance-forecast', episodes: records.length, accepted,
    temperatureMaeC, energyRelativeError, costRelativeError, minimumTemperatureErrorC,
    maxReductionHours: accepted ? durations[2] : 0,
    limitation: 'Recorded component energy may use nominal powers; forecast accuracy is not proof of counterfactual savings' };
}

export function forecastEvidence(model, { treatmentKey = null, roomBoostC = 0, preheatHours = 0 } = {}) {
  const evidence = model?.forecastValidation;
  if (!treatmentKey) return evidence ?? { accepted: false, episodes: 0, maxReductionHours: 0 };
  const records = (evidence?.records ?? []).filter(record => record.treatmentKey === treatmentKey
    && record.roomBoostC >= roomBoostC && record.preheatHours >= preheatHours);
  return { ...summarizeForecastRecords(records), treatmentKey };
}

function updateForecastValidation(model, episode) {
  const value = episode.forecastValidation;
  if (value?.eligible !== true || value.adjusted === true || value.basis !== 'frozen-advance-forecast'
    || !['temperatureMaeC', 'minimumTemperatureErrorC', 'energyRelativeError', 'costRelativeError', 'reductionHours']
      .every(key => finite(value[key])) || value.temperatureMaeC < 0 || value.energyRelativeError < 0 || value.costRelativeError < 0
    || value.reductionHours <= 0 || value.reductionHours > 72) return false;
  const treatmentKey = episode.treatmentKey ?? 'native';
  const records = [...(model.forecastValidation?.records ?? []).filter(record => record.id !== episode.id), {
    id: episode.id, endedAt: episode.endedAt, treatmentKey,
    roomBoostC: finite(value.roomBoostC) ? value.roomBoostC : 0,
    preheatHours: finite(value.preheatHours) ? value.preheatHours : 0,
    temperatureMaeC: value.temperatureMaeC,
    minimumTemperatureErrorC: Math.abs(value.minimumTemperatureErrorC), energyRelativeError: value.energyRelativeError,
    costRelativeError: value.costRelativeError,
    costAbsoluteErrorCents: finite(value.costAbsoluteErrorCents) ? value.costAbsoluteErrorCents : null,
    reductionHours: value.reductionHours, recoveryCostErrorCents: finite(value.recoveryCostErrorCents) ? value.recoveryCostErrorCents : null,
  }].slice(-30);
  model.forecastValidation = { records, ...summarizeForecastRecords(records.filter(record => record.treatmentKey === treatmentKey)), treatmentKey };
  return true;
}

export function updateAdaptiveEpisode(input, episode, { config = {}, forecastCurrent = true } = {}) {
  const cp = checkpoint(input, config);
  if (episode?.responseComplete === true && episode.complete === false) {
    if (typeof episode.id !== 'string' || !episode.id || !finite(time(episode.startedAt)) || !finite(time(episode.endedAt))
      || time(episode.endedAt) <= time(episode.startedAt) || !Array.isArray(episode.phases) || !episode.phases.length
      || episode.phases.some(phase => !PHASES.includes(phase)) || typeof episode.treatmentKey !== 'string'
      || cp.episodeIds?.includes(episode.id)) return cp;
    const start = time(episode.startedAt), end = time(episode.endedAt);
    cp.episodeArchive.push({ id: episode.id, startedAt: start, endedAt: end,
      treatmentKey: episode.treatmentKey, phases: [...episode.phases], responseOnly: true,
      observationTailUntil: end + 2 * HOUR,
      samples: structuredClone(cp.samples.filter(row => time(row.timestamp) >= start - 6 * HOUR && time(row.timestamp) <= end + 2 * HOUR)) });
    cp.episodeArchive = cp.episodeArchive.slice(-24);
    cp.episodeIds = [...(cp.episodeIds ?? []), episode.id].slice(-256);
    refreshObservedResponse(cp);
    return cp;
  }
  if (episode?.complete !== true || episode.recoveryComplete !== true || typeof episode.id !== 'string'
    || !episode.id || !finite(time(episode.endedAt)) || !['measured', 'estimated'].includes(episode.energyBasis)) return cp;
  cp.episodeIds ??= [];
  if (cp.episodeIds.includes(episode.id) || finite(time(cp.lastEpisodeAt)) && time(episode.endedAt) <= time(cp.lastEpisodeAt)) return cp;
  const energy = { ...cp.model.energy }, priorCount = energy.episodes ?? 0;
  const alpha = 1 / Math.min(20, priorCount + 2);
  const blend = (previous, value) => finite(previous) ? previous + alpha * (value - previous) : value;
  let useful = forecastCurrent && updateForecastValidation(cp.model, episode);
  if ((episode.compressorEnergyMeasured === true || episode.compressorEnergyBasis === 'measured')
    && finite(episode.compressorKwh) && episode.compressorKwh >= 0 && finite(episode.compressorRunHours)
    && episode.compressorRunHours >= 0.25 && episode.compressorRunHours <= 168) {
    const kw = episode.compressorKwh / episode.compressorRunHours;
    if (kw >= 0.1 && kw <= 15) { energy.compressorKw = blend(energy.compressorKw, kw); useful = true; }
  }
  if (finite(episode.recoveryHours) && episode.recoveryHours >= 0 && episode.recoveryHours <= 168) {
    energy.recoveryHours = blend(energy.recoveryHours, episode.recoveryHours); useful = true;
  }
  if (finite(episode.recoveryEnergyKwh) && episode.recoveryEnergyKwh >= 0 && episode.recoveryEnergyKwh <= 2000) {
    energy.recoveryEnergyKwh = blend(energy.recoveryEnergyKwh, episode.recoveryEnergyKwh); useful = true;
  }
  // Store attribution separately. DHW auxiliary energy still belongs in total
  // episode cost even when its useful incidental heat contributes to room heating.
  for (const key of ['spaceHeatingAuxKwh', 'dhwAuxKwh']) if (finite(episode[key]) && episode[key] >= 0 && episode[key] <= 2000) {
    energy[key] = blend(energy[key], episode[key]); useful = true;
  }
  const measured = episode.energyBasis === 'measured' && finite(episode.actualEnergyKwh) && episode.actualEnergyKwh >= 0;
  // Match recovery components before changing their multipliers. Otherwise extra
  // AUX would be attributed twice: to compressor recovery and to auxiliary risk.
  const recoveryFeedback = episode.auxiliaryObserved === true
    && (measured || episode.compressorActivityObserved === true);
  if (forecastCurrent && recoveryFeedback && finite(episode.recoveryEnergyKwh) && finite(episode.recoveryAuxKwh)
    && finite(episode.predictedRecoveryEnergyKwh) && finite(episode.predictedRecoveryAuxKwh)) {
    const actual = episode.recoveryEnergyKwh - episode.recoveryAuxKwh;
    const expected = episode.predictedRecoveryEnergyKwh - episode.predictedRecoveryAuxKwh;
    if (actual >= 0 && expected >= 0.25 && episode.recoveryAuxKwh >= 0 && episode.predictedRecoveryAuxKwh >= 0) {
      const frozen = finite(episode.frozenRecoveryMultiplier) ? clamp(episode.frozenRecoveryMultiplier, 0.75, 4) : energy.recoveryMultiplier;
      const correction = clamp(frozen * actual / expected, 0.75, 4);
      const weight = measured ? alpha : Math.min(alpha, 0.2);
      energy.recoveryMultiplier = clamp(energy.recoveryMultiplier + weight * (correction - energy.recoveryMultiplier), 0.75, 4);
      energy.recoveryCalibrationEpisodes = (energy.recoveryCalibrationEpisodes ?? 0) + 1;
      energy.recoveryCalibrationBasis = measured ? 'measured-component-energy' : 'observed-runtime-with-nominal-power';
      useful = true;
    }
  }
  if (forecastCurrent && episode.auxiliaryObserved === true && episode.auxiliaryRouteKnown === true
    && finite(episode.spaceHeatingAuxKwh) && episode.spaceHeatingAuxKwh >= 0
    && finite(episode.predictedSpaceHeatingAuxKwh) && episode.predictedSpaceHeatingAuxKwh >= 0) {
    const expected = episode.predictedSpaceHeatingAuxKwh;
    if (expected >= 0.05 || episode.spaceHeatingAuxKwh >= 0.05) {
      const frozen = finite(episode.frozenAuxiliaryRiskScale) ? clamp(episode.frozenAuxiliaryRiskScale, 0.2, 4) : energy.auxiliaryRiskScale;
      const correction = clamp(frozen * episode.spaceHeatingAuxKwh / Math.max(0.05, expected), 0.2, 4);
      energy.auxiliaryRiskScale = clamp(blend(energy.auxiliaryRiskScale, correction), 0.2, 4);
      energy.auxiliaryCalibrationEpisodes = (energy.auxiliaryCalibrationEpisodes ?? 0) + 1;
      energy.auxiliaryCalibrationBasis = 'observed-stages-and-routing; nominal-stage-energy';
      if (expected < 0.05 && episode.spaceHeatingAuxKwh >= 0.05)
        energy.relativeUncertainty = Math.max(0.6, energy.relativeUncertainty);
      useful = true;
    }
  }
  if (!useful) return cp;
  if (finite(time(episode.startedAt)) && time(episode.startedAt) < time(episode.endedAt)) {
    const warmupHours = thermalWarmupHours(cp.model);
    const warmupFrom = time(episode.startedAt) - warmupHours * HOUR;
    const precedingIndex = cp.samples.findLastIndex(sample => time(sample.timestamp) <= warmupFrom);
    // Periodic rooms may report the first genuine endpoint after recovery has
    // ended. Retain up to two hours of original input windows for that endpoint.
    const hasReportClocks = cp.samples.some(sample => Object.values(sample.indoorSensors ?? {})
      .some(sensor => sensor.weight > 0 && finite(time(sensor.observedAt))));
    const observationTailUntil = time(episode.endedAt) + (hasReportClocks ? 2 * HOUR : 0);
    const coveringIndex = cp.samples.findIndex(sample => time(sample.timestamp) >= observationTailUntil);
    // Preserve the full windows crossing both off-grid cycle boundaries and
    // every invalid endpoint between them. The trailing endpoint may arrive in
    // appendAdaptiveSample after this completion record has been processed.
    const rows = structuredClone(cp.samples.slice(Math.max(0, precedingIndex),
      coveringIndex < 0 ? cp.samples.length : coveringIndex + 1));
    const archive = [...(cp.episodeArchive ?? []), { id: episode.id, startedAt: time(episode.startedAt), endedAt: time(episode.endedAt),
      warmupHours, warmupFrom, observationTailUntil, treatmentKey: episode.treatmentKey ?? 'native',
      phases: [...new Set(episode.phases ?? rows.map(sample => sample.phase))],
      auxiliaryObserved: episode.auxiliaryObserved === true && (episode.spaceHeatingAuxKwh ?? 0) > 0,
      // Keep exact input windows. Point thinning would apply a fifteen-minute
      // duty/configuration to the longer gap and corrupt thermal attribution.
      samples: rows }];
    // Retain early independent examples as well as recent cycles. Historical
    // journal entries are never deleted by this bounded fitting cache.
    const anchors = new Set(PHASES.flatMap(phase => archive.filter(row => row.phases.includes(phase)).slice(0, 3).map(row => row.id)));
    cp.episodeArchive = archive.filter(row => anchors.has(row.id) || archive.indexOf(row) >= archive.length - 12);
  }
  energy.episodes = priorCount + 1;
  energy.measuredEpisodes = (energy.measuredEpisodes ?? 0) + Number(measured);
  energy.basis = energy.measuredEpisodes >= 3 && measured ? 'calibrated-estimate' : 'estimated';
  if (forecastCurrent && finite(episode.predictedEnergyKwh) && episode.predictedEnergyKwh > 0.1
    && finite(episode.actualEnergyKwh) && episode.actualEnergyKwh >= 0 && episode.energyBasis === 'measured') {
    const relativeError = Math.abs(episode.actualEnergyKwh - episode.predictedEnergyKwh) / episode.predictedEnergyKwh;
    energy.relativeUncertainty = clamp(Math.max(relativeError * 1.5,
      blend(energy.relativeUncertainty, relativeError * 1.5)), energy.measuredEpisodes >= 6 ? 0.2 : 0.4, 1.5);
  }
  cp.model.energy = energy;
  cp.health.electricityBasis = energy.basis;
  cp.episodeIds.push(episode.id);
  cp.episodeIds = cp.episodeIds.slice(-256);
  cp.lastEpisodeAt = episode.endedAt;
  return cp;
}
