import { predictThermalStep } from '../control/adaptive-learning.js';
import { estimateHeatPumpPerformance } from '../domain/heat-pump-performance.js';
import { auxiliaryCapacityKw, auxiliaryPowerFromOutput } from '../domain/telemetry.js';
import { observationTimeAdmitted } from '../domain/time-evidence.js';
import { H66_SETTING_LIMITS } from '../domain/heating-control-state.js';

const HOUR = 3600000;
const finite = Number.isFinite;

// Forecast derivatives belong to consecutive native reports in one treatment
// epoch. The controller's polling interval is not their report interval.
// These compact points stay on Engine.lastSample, outside committed learning.
export function applyNativeControlTrends(sample, equipment, previous, contextRevision) {
  const current = sample.nativeControl;
  current.contextRevision = contextRevision;
  current.slopes = { integralPerHour: null, shortfallCPerHour: null };
  current.spans = { integralMs: null, shortfallMs: null };
  equipment.nativeProjection = { integral: null, shortfall: null };
  equipment.integralTrendPerHour = equipment.supplyShortfallTrendPerHour = null;
  const before = previous?.nativeControl;
  if (!before || before.contextRevision !== contextRevision
    || !['compressorOn', 'dhwRouting', 'operatingMode'].every(key => finite(current[key]) && current[key] === before[key])) return;
  const sameSource = (a, b) => a && b && a.source === b.source && a.device === b.device;
  // A target step changes the integral and water shortfall by instruction;
  // neither change establishes continuing cooling or a sustained demand slope.
  if (!sameSource(current.target, before.target) || current.target.value !== before.target.value) return;
  const slope = (point, prior, retained, retainedSpan, direction = 1) => {
    if (!sameSource(point, prior)) return null;
    // The original point pair owns both rate and extrapolation span. Polling
    // the same report cannot extend either observation or forecast validity.
    if (point.at === prior.at && point.value === prior.value)
      return finite(retained) && finite(retainedSpan) ? { rate: retained, spanMs: retainedSpan } : null;
    const spanMs = point.at - prior.at;
    if (!(spanMs > 0 && spanMs <= HOUR / 2)) return null;
    return { rate: direction * (point.value - prior.value) * HOUR / spanMs, spanMs };
  };
  const integral = slope(current.integral, before.integral, before.slopes?.integralPerHour, before.spans?.integralMs);
  const shortfall = slope(current.supply, before.supply, before.slopes?.shortfallCPerHour, before.spans?.shortfallMs, -1);
  for (const [key, value, point, slopeKey, spanKey] of [
    ['integral', integral, current.integral, 'integralPerHour', 'integralMs'],
    ['shortfall', shortfall, current.supply, 'shortfallCPerHour', 'shortfallMs'],
  ]) if (value) {
    current.slopes[slopeKey] = value.rate; current.spans[spanKey] = value.spanMs;
    equipment[key === 'integral' ? 'integralTrendPerHour' : 'supplyShortfallTrendPerHour'] = value.rate;
    equipment.nativeProjection[key] = { observedAt: point.at, spanMs: value.spanMs };
  }
}

/** Measured room change per hour over the last 30–90 minutes. Consecutive
 * control updates differ by sensor steps, which scale to several degrees per
 * hour and would release the electric heater in almost every recovery. */
export function indoorTrend(samples = [], sample, now, measurementEpochAt = null) {
  if (!finite(sample.indoorC) || sample.indoorEstimated) return null;
  for (let index = samples.length - 1; index >= 0; index--) {
    const earlier = samples[index];
    const at = typeof earlier.timestamp === 'number' ? earlier.timestamp : Date.parse(earlier.timestamp), hours = (now - at) / HOUR;
    if (hours < 0.5) continue;
    if (!(hours <= 1.5) || finite(measurementEpochAt) && at < measurementEpochAt) return null;
    if (finite(earlier.indoorC) && !earlier.indoorEstimated && earlier.valid !== false) return (sample.indoorC - earlier.indoorC) / hours;
  }
  return null;
}

export function controlObservations({ latest, now, observations, outlook, checkpoint, phase, roomBoostC = 0, config, h66 }) {
  const fresh = (signal, age = 300000) => {
    const o = latest[signal];
    return o && finite(o.value) && observationTimeAdmitted(o, now) && now - o.sourceTime <= age
      && (o.source === 'husdata-h66' ? o.raw?.usableForControl === true : !(o.quality ?? []).some(q => !['good','simulated','estimated','current_snapshot_not_energy'].includes(q))) ? o : null;
  };
  const value = signal => fresh(signal)?.value ?? null;
  const w = outlook.forecast.find(row => row.start <= now && row.end > now);
  const issuedAt = w?.issuedAt ?? w?.fetchedAt;
  const weatherFresh = finite(issuedAt) && issuedAt <= now && now - issuedAt <= 6 * HOUR;
  const radiation = weatherFresh && finite(w?.solarRadiationWm2) ? w.solarRadiationWm2 : null;
  const indoor = observations.indoorControl ?? observations.indoor;
  const indoorC = indoor?.stale ? null : indoor?.value ?? null;
  const outdoorC = !observations.outdoor?.stale && finite(observations.outdoor?.value) ? observations.outdoor.value : null;
  const h = h66 ?? {}, connected = h.connected ?? h.brokerConnected;
  const compressor = connected ? value('compressor_active') : null, route = connected ? value('dhw_routing') : null;
  const output = connected ? value('auxiliary_output') : null;
  const integral = connected ? value('heating_integral') : null;
  const supply = connected ? value('supply_temperature') : null, targetSupply = connected ? value('heating_setpoint') : null;
  const currentMode = connected ? value('operating_mode') : null;
  const nativeMode = connected ? h.baseline?.['2201'] ?? currentMode : null;
  const equipment = { observedPhase: phase,externalChangeRevision:h.externalChangeRevision??0,
    indoorEstimated: indoor?.estimated === true, indoorUncertaintyC: indoor?.uncertaintyC ?? 0,
    indoorUncertaintyGrowthCPerHour: indoor?.uncertaintyGrowthCPerHour ?? 0,
    indoorEstimateValidUntil: indoor?.validUntil ?? null,
    comfortReferenceProvisional: checkpoint.comfortReference?.provisional === true,
    h66Available: h.controlsReady === true && h.writesEnabled === true,
    // Our own preparation/restoration serializes setting writes. It does not
    // remove fresh native observations or impose the telemetry-outage ceiling.
    reductionTelemetryAvailable: connected === true && h.writesEnabled === true
      && Object.keys(H66_SETTING_LIMITS).every(index => h.readings?.[index]?.available === true),
    preheatAvailable: h.controlsReady === true && h.writesEnabled === true,
    // An immediate recovery start needs ROOM writes and both native start thresholds.
    recoveryStartAvailable: h.controlsReady === true && h.writesEnabled === true
      && finite(config?.compressorHysteresisC) && finite(config?.auxHysteresisC),
    nativeAuxAllowed: nativeMode === 2 ? false : nativeMode === 1 ? true : null,
    roomSettingC: h.baseline?.['0203'] ?? h.readings?.['0203']?.value ?? null,
    roomSettingMaximumC: Math.min(35, h.controls?.['0203']?.max ?? 35),
    supplyC: supply, normalSupplyC: finite(targetSupply??supply) ? (targetSupply??supply) - (phase === 'preheat' ? 3 * roomBoostC : 0) : null,
    maximumSupplyC:connected?value('maximum_supply_setting'):null,
    observedRoomBoostC: phase === 'preheat' ? roomBoostC : 0, brineC: value('brine_in_temperature'),
    integral, supplyShortfallC: finite(supply) && finite(targetSupply) ? targetSupply - supply : null,
    compressorOn: compressor, dhwRouting: route, alarmActive: connected && value('alarm_active') === 1,
    operatingMode: connected ? value('operating_mode') : null };
  const nativePoint = signal => {
    const point = connected ? fresh(signal) : null;
    return point && typeof point.source === 'string' && typeof point.device === 'string'
      ? { value: point.value, at: point.sourceTime, source: point.source, device: point.device } : null;
  };
  if (observations.actual?.source === 'simulation') Object.assign(equipment, {
    h66Available:true,reductionTelemetryAvailable:true,preheatAvailable:true,compressorOn:observations.actual.compressorDuty,
    dhwRouting:observations.actual.auxRoute==='dhw'?1:0,nativeAuxAllowed:true,roomSettingC:20,roomSettingMaximumC:35,
  });
  let predicted = null;
  if (finite(indoorC) && finite(outdoorC)) predicted = predictThermalStep(checkpoint.model,
    { indoorC, reserveC: checkpoint.state?.reserveC ?? indoorC, slabC: checkpoint.state?.slabC }, { outdoorC, solarRadiationWm2: radiation,
      targetC: checkpoint.baselineC ?? indoorC, phase, roomBoostC, supplyC: supply, brineC: equipment.brineC }, 1 / 60);
  const compressorDuty = observations.actual?.source === 'simulation' ? observations.actual.compressorDuty
    : compressor ?? predicted?.compressorDuty ?? null;
  const auxiliaryObserved = output !== null || observations.actual?.source === 'simulation';
  const auxiliaryPower = auxiliaryPowerFromOutput(output, config.auxRatedKw, config.auxStageKw);
  const auxKw = observations.actual?.source === 'simulation' ? observations.actual.auxKw ?? 0 : auxiliaryPower?.kw ?? null;
  // A dedicated power observation may replace nominal component estimates. Whole-house current never does.
  const meter = fresh('heat_pump_meter_power');
  const simulation = observations.actual?.source === 'simulation';
  const powerBasis = simulation ? 'simulated' : meter ? 'measured' : compressor !== null ? 'observed'
    : finite(compressorDuty) ? 'modelled' : 'unknown';
  const powerInput = meter ?? (powerBasis === 'observed' ? fresh('compressor_active') : null);
  const source = estimateHeatPumpPerformance({ supplyC: supply, brineC: equipment.brineC, modelConfirmed: config.heatPumpModelConfirmed });
  const powerKw = meter ? meter.value : finite(compressorDuty) ? compressorDuty * source.electricalKw
    + (auxKw ?? (currentMode === 2 ? 0 : (phase === 'recovery' ? 0.03 : 0.015) * auxiliaryCapacityKw(config.auxRatedKw, config.auxStageKw) * (checkpoint.model.energy.auxiliaryRiskScale ?? 1)))
    + (source.pumpsIncluded ? 0 : config.circulationKw * compressorDuty) : null;
  const priceRow = outlook.prices.find(row => row.start <= now && row.end > now);
  const price = priceRow?.allInCentsPerKWh ?? null;
  const sample = { timestamp: now, indoorC, outdoorC, supplyC: supply, brineC: equipment.brineC, solarRadiationWm2: radiation, phase, roomBoostC,
    nativeControl: { integral: nativePoint('heating_integral'), target: nativePoint('heating_setpoint'),
      supply: nativePoint('supply_temperature'), compressorOn: compressor, dhwRouting: route, operatingMode: currentMode },
    indoorEstimated: indoor?.estimated === true, indoorUncertaintyC: indoor?.uncertaintyC ?? 0,
    targetC: checkpoint.baselineC, quality: finite(indoorC) && finite(outdoorC) ? [] : ['missing'],
    powerKw: observations.actual?.source === 'simulation' ? observations.actual.powerKw : powerKw,
    powerBasis, powerSourceTime: simulation || powerBasis === 'modelled' ? now
      : powerInput?.sourceTime ?? null,
    powerReceivedAt: simulation || powerBasis === 'modelled' ? now
      : powerInput?.receivedAt ?? null,
    auxiliaryAssumed: !simulation && !meter && auxKw === null,
    compressorPowerKw: source.electricalKw, compressorDuty,
    thermalCompressorDuty: compressor !== null && route !== null ? (route === 0 ? compressor : 0) : null,
    thermalAuxKw: auxKw !== null && route !== null ? (route === 0 ? auxKw : 0) : null,
    auxKw, auxRoute: observations.actual?.source === 'simulation' ? observations.actual.auxRoute : route === 1 ? 'dhw' : route === 0 ? 'space' : 'unknown',
    auxiliaryStage: auxiliaryPower?.stage ?? null, auxiliaryPowerBasis: auxiliaryPower?.basis ?? 'simulation',
    compressorActivityObserved: compressor !== null || observations.actual?.source === 'simulation',
    auxiliaryObserved, auxiliaryRouteKnown: route !== null || observations.actual?.source === 'simulation',
    energyBasis: meter ? 'measured' : 'estimated', priceCents: price, priceStart:priceRow?.start, priceEnd:priceRow?.end,
    actualModeKnown: observations.actual?.verified === true,
    heating: { verified:compressor !== null && route !== null, compressorActive:compressor===1, route:route===1?'dhw':route===0?'space-heating':'unknown',quality:[] } };
  return { sample, equipment, radiation, weather: w };
}
