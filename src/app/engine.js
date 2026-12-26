import { continuationInput, deliveredHeatLimit, scheduledHeatingPhase, withoutFurtherPreheat, endTreatmentNow } from '../control/heating-continuation.js';
import { createHash, randomUUID } from 'node:crypto';
import { weatherAcquisitionIdentity } from '../acquisition/weather-identity.js';
import { outdoorStandbyStatus } from '../domain/provider-standby.js';
import { caravanColdDeferredStatus, caravanSourceTimeWaitStatus } from '../domain/caravan-recording-evidence.js';
import { unavailableElectricityForecast } from '../acquisition/electricity-forecast.js';
import { createFloorOverride, floorOverrideObligation, floorOverrideStatus } from '../control/floor-override.js';
import { FLOOR_COMMAND_ERRORS } from '../domain/floor-command-errors.js';
import { HeatingAutomation } from './automation.js';
import { dhwrEligible } from '../control/dhwr.js';
import { restoreAdaptiveCheckpoint } from '../control/adaptive-learning.js';
import { phaseAt, revalidatePlan, learningReadiness, recoveryPolicy, trialCostExposure, preheatRoomRequest, preheatLeaseOwner } from '../control/planner.js';
import { dhwPriceHold } from '../control/dhw-timing.js';
import { HeatingPlanning } from './heating-planning.js';
import { LearningCheckpointCache } from './learning-checkpoint-cache.js';
import { persistCoefficientBatch } from '../storage/coefficient-history.js';
import { LiveLearning } from './live-learning.js';
import { sensorRevision } from './sensor-inputs.js';
import { publishCorrection } from './learning-publication.js';
import { CycleTracker } from './cycles.js';
import { rebuildCycleWorking, assessCycle } from './cycle-evaluation.js';
import { controlObservations, applyNativeControlTrends, indoorTrend } from './control-observations.js';
import { heatingFeedback } from './heating-feedback.js';
import { recordHeatPumpConfiguration, recordHeatPumpPowerCorrection } from './chart-heat-pump.js';
import { Recorder } from '../storage/recorder.js';
import { createWriteScope } from '../storage/write-scope.js';
import { VoltageEstimator, voltageTelemetryAt, validateVoltageState } from '../storage/voltage.js';
import { LEARNING_ALGORITHM, LEARNING_WINDOW_MS, committedLearningSample, appendLearningRecord, replayLearningJournal as replayCommittedLearning, recordLearningContext, latestLearningControlContext } from './committed-learning.js';
import { observationTimeAdmitted } from '../domain/time-evidence.js';
import { addFireplace, removeFireplace, fireplaceView, fireplaceRevision, FireplaceRebuildManager } from './fireplace.js';
import { fireplaceLearningContext, fireplaceWindowContext, withFireplaceInputs } from './fireplace-inputs.js';
import { evaluateThermalModel, fireplaceGainUncertainty } from '../control/adaptive-learning.js';
import { fireplaceActive, fireplaceInfluence, FIREPLACE_HORIZON_MS } from '../domain/fireplace.js';
import { goodQuality } from '../control/learning.js';
import { validateSettings, CONTROL_DEFAULTS } from './config.js';
import { recoveryTreatmentKey } from '../domain/recovery-start.js';
import { SimulatedPlant, simulatedOutlook } from './simulator.js';
import { Executor } from './executor.js';
import { assembleOutlook, contractWithPeriod, missedEffectiveDate, reconcileConfiguredContract } from './contract.js';
import { temporaryUpdate } from './temporary.js';
import { HEATING_COMMANDS, heatingErrorCode, heatingErrorMessage } from '../control/mqtt.js';
import { addSensorChange, revertSensorChange, sensorChangesView } from './sensor-changes.js';
import { sensorBoundaries, affectsThermalLearning } from './sensor-inputs.js';
import { indoorAverage, indoorWeights, INDOOR_SIGNALS, HELD_TEMPERATURE_SIGNALS, SENSOR_SETTLING_MS } from '../domain/indoor-sensors.js';
import { indoorControl } from '../domain/indoor-control.js';
import { indoorControlState } from './indoor-control-state.js';
import { lastIndoorReading, indoorReadingUsable, indoorReadingAttention, indoorReportStatus } from './indoor-readings.js';
import { temperatureReportMaxAge } from '../domain/temperature-reports.js';
import { OUTDOOR_MAX_AGE_MS } from '../domain/reading-freshness.js';
import { indoorStatusMetadata, outdoorReadingStatus, temperatureBoundaryStatus, rememberOutdoorReading } from './temperature-status.js';
import { garageIntentKey, validateGarageIntent } from '../garage/intent-history.js';
import { garageCommandFeedbackKey, validateGarageCommandFeedback } from '../garage/command-feedback.js';
import { GarageRuntime } from '../garage/runtime.js';
import { validateGarageAdapterSnapshot } from '../garage/contract.js';
import { validateGarageModeState } from '../garage/room-temperature.js';
import { garageSettings } from '../garage/settings.js';
import { validateGarageSenderSnapshot } from '../garage/sender.js';
import { ChargingRuntime } from '../charging/runtime.js';
import { copyOwnedValue, immutableValue, takeImmutableValue } from '../domain/immutable.js';
import { isGarageDoorSignal, confirmedGarageDoor } from '../garage/door-state.js';
import { HeatingExplorer, validateHeatingTrialState } from './heating-explorer.js';
import { applyExplorerOverrides } from '../control/heating-explorer.js';
import { heatingDemandHistory } from '../control/heating-trials.js';
import { initialHomeState } from '../domain/home-model.js';

const OBSERVATION_MAX_AGE_MS = OUTDOOR_MAX_AGE_MS;
// Larger replaceable model caches are saved separately from the controller's
// journal inputs and device intent. Leave ordinary transaction admission intact.
const INLINE_LEARNING_CHECKPOINT_BYTES = 128 * 1024;
const pauseIdentity = override => override?.id ?? null;
const activeDeadline = (deadline, now) => deadline === null || Number.isFinite(deadline) && deadline > now;
function manualHeatingHeld(executor, native, pause, now) {
  if (executor?.restorationPending || native?.restorationPending) return false;
  if (executor?.manualRequested?.phase === 'preheat')
    return executor.manualRequested.expiresAt > now && (!executor.manualPause || executor.manualPause.id === pauseIdentity(pause));
  return Boolean(pause && (executor?.manualPause || native?.pauseId)
    && (!executor?.manualPause || executor.manualPause.id === pauseIdentity(pause))
    && (!native?.pauseId || native.pauseId === pauseIdentity(pause))
    && activeDeadline(pause.expiresAt, now));
}
const rescheduleReason = (previous, schedule) => previous.reductionEnd === schedule.reductionEnd
  ? 'remaining-preheat-rescheduled' : 'reduction-end-rescheduled';
const WEATHER_SOURCES = ['fmi', 'openmeteo'];
const OUTDOOR_SOURCES = [...WEATHER_SOURCES];
const PROVIDER_OBSERVATION_SOURCES = ['easee', ...WEATHER_SOURCES];

function statusWithoutCharging(status) {
  if (status == null) return status;
  const result = {};
  for (const key of Object.keys(status)) if (key !== 'charging') result[key] = status[key];
  return result;
}

function cycleStatus(cycle) {
  return cycle ? { id: cycle.id, status: cycle.status, startedAt: cycle.startedAt,
    actual: cycle.actual, stableSince: cycle.stableSince, referenceLabel: cycle.plan.referenceLabel,
    temperatureCoverage: cycle.temperatureCoverage, adjustments: cycle.adjustments, exposureEstimate: cycle.exposureEstimate } : null;
}

function validatePhaseSnapshot(value) {
  if (value != null && (typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['phase', 'expiresAt'].includes(key))
    || !['normal', 'preheat', 'reduction', 'recovery'].includes(value.phase)
    || value.expiresAt != null && (!Number.isSafeInteger(value.expiresAt) || Math.abs(value.expiresAt) > 8_640_000_000_000_000)))
    throw new TypeError('Unsupported saved controller phase; preserve the database and use a current-format backup or a fresh development database.');
  return value;
}


function garageOwner(config, signal) {
  if (!['garage_temperature', 'garage_temperature_2'].includes(signal) && !isGarageDoorSignal(signal)) return null;
  const device = config.connections?.equipment?.devices?.find(device => device.ownedSignals?.includes(signal));
  if (device) return !device.enabled ? { disabled: true } : device.protocol === 'shelly'
    ? { source: 'shelly-mqtt', device: device.id }
    : device.kind === 'temperature' && device.temperatureSignal === signal
      ? { source: 'mqtt-temperature', device: signal } : { source: 'mqtt-equipment', device: device.id };
  if (isGarageDoorSignal(signal)) return null;
  return null;
}
function acceptsGarageObservation(config, observation) {
  const owner = garageOwner(config, observation?.signal);
  return !owner || !owner.disabled && observation.source === owner.source && observation.device === owner.device;
}

function trustworthy(observation, now) {
  const phaseCurrent = /^(?:ev1|property)_current_l[123]$/.test(observation?.signal ?? '');
  const modelOutdoor = observation?.source === 'openmeteo' && observation?.signal === 'outdoor_temperature';
  const quality = Array.isArray(observation?.quality)
    ? observation.quality.filter(flag => !(phaseCurrent && flag === 'current_snapshot_not_energy')
      && !(modelOutdoor && flag === 'estimated')) : observation?.quality;
  if (!observation || !Number.isFinite(observation.value) || !Number.isFinite(observation.sourceTime)
    || !observationTimeAdmitted(observation, now) || !goodQuality(quality)) return false;
  if (INDOOR_SIGNALS.includes(observation.signal)) return observation.value > 2 && observation.value < 40;
  if (observation.signal === 'outdoor_temperature') return observation.value >= -60 && observation.value <= 50;
  if (phaseCurrent) return observation.value >= 0 && observation.value <= 1000;
  return true;
}

function availabilityTransition(observation) {
  return observation?.value === null && observation.raw?.timeBasis === 'availability-transition';
}

function remember(latest, observation, now) {
  if (!observation || typeof observation.signal !== 'string') return;
  const prior = latest[observation.signal];
  const incomingValid = trustworthy(observation, now), priorValid = trustworthy(prior, now);
  const sameSource = prior?.source === observation.source && prior?.device === observation.device;
  const retained = observation.raw?.retained === true || observation.quality?.includes('retained');
  const confirmedEvent = confirmedGarageDoor(observation, now);
  if (availabilityTransition(observation)) {
    // Explicit subscription/disconnection evidence ends this source's live
    // availability immediately. A delayed or different-device failure cannot
    // invalidate the currently selected reading.
    if (!retained && Number.isFinite(observation.receivedAt) && observation.receivedAt <= now
      && (!prior || sameSource && observation.receivedAt >= Math.max(prior.receivedAt ?? 0,
        priorValid ? prior.sourceTime : 0, confirmedGarageDoor(prior, now) ? prior.raw.confirmedAt : 0))) latest[observation.signal] = observation;
    return;
  }
  // Periodic measurements require a new source report. A confirmed event contact
  // can recover from an explicit live snapshot while preserving its source time.
  if (sameSource && availabilityTransition(prior) && (retained
    || !confirmedEvent && observation.sourceTime < prior.receivedAt
    || (observation.receivedAt ?? 0) < prior.receivedAt)) return;
  // Old measurements remain useful history during outages, with their original age.
  // A bad/future measurement must never prevent a later trustworthy sample from recovering service.
  if (!prior || (incomingValid && (!priorValid || observation.sourceTime >= prior.sourceTime))
    || (!priorValid && !incomingValid && (observation.receivedAt ?? 0) >= (prior.receivedAt ?? 0)))
    latest[observation.signal] = observation;
}

function decorate(reading, signal, now) {
  if (!reading) return { value: null, stale: true };
  return { ...reading, stale: !trustworthy({ ...reading, signal, sourceTime: reading.observedAt }, now)
    || now - reading.observedAt > OBSERVATION_MAX_AGE_MS };
}

export class Engine {
  /** Records a dated AUX stage correction for a past interval of this input. */
  recordPowerCorrection(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || Object.keys(payload).some(key => !['from', 'to', 'auxStageKw', 'reason'].includes(key)))
      throw new TypeError('A heat-pump power correction takes from, to, auxStageKw and reason.');
    return recordHeatPumpPowerCorrection(this.store, this.config.input, payload, this.clock());
  }

  providerStatus() {
    const providers = { ...(this.store.getState('providers:health') ?? {}) };
    providers.electricityForecast = this.electricityForecast?.status({ now: this.clock() })
      ?? unavailableElectricityForecast({ enabled: this.config.electricityForecast?.enabled === true,
        reason: ['mqtt', 'providers'].includes(this.config.input) ? undefined : 'live-input-required' });
    if (this.ocppSetup) providers.easee = { ...providers.easee, localOcpp: this.ocppSetup.status() };
    if (this.teslamate) providers.teslamate = { source: 'teslamate', enabled: true, ...this.teslamate.status(), reception: this.charging?.teslaCapture?.reception?.() ?? null };
    else if (['mqtt', 'providers'].includes(this.config.input)) {
      const enabled = this.config.connections?.teslamate?.enabled === true;
      providers.teslamate = { source: 'teslamate', enabled, status: enabled ? 'waiting' : 'disabled',
        reason: enabled ? 'awaiting-mqtt' : 'not-enabled', connected: false, charging: false, home: false,
        healthy: false, lastMessageAt: null, suppressed: null, recording: false, sessionOpen: false };
    } else delete providers.teslamate;
    const physicalAdapter = this.charging?.chargers?.charger2?.adapter;
    const physical = physicalAdapter?.snapshot?.();
    const enabled = this.charging?.configuration?.chargers?.charger2?.enabled === true;
    const readings = physicalAdapter?.readings?.() ?? {};
    // Electrical acquisition is useful before permission to control is verified.
    // All electrical readings share the validated phase_info source and clock.
    const meterAvailable = physical?.online === true && readings.ev2_import_energy_counter?.available === true;
    const meterReceived = physical?.fields?.phase_info != null;
    providers['shelly-evse'] = { source: 'shelly-evse', enabled,
      status: !enabled ? 'disabled' : meterAvailable ? 'ok' : physical?.online && meterReceived ? 'degraded' : 'waiting',
      reason: !enabled ? 'not-enabled' : meterAvailable ? 'physical-meter' : physical?.online ? 'telemetry-unavailable' : 'awaiting-mqtt',
      connected: physical?.online === true, recording: enabled && meterAvailable,
      controlReady: physical?.controlReady === true, commissioning: physical?.commissioning ?? null,
      controlReason: physical?.commandBlockReason ?? physical?.error ?? null,
      readings, maxAgeMs: physicalAdapter?.config?.maxAgeMs ?? null,
      mqttStatus: physical?.mqtt ?? null, topics: physical?.topics ?? [] };
    return providers;
  }
  fireplaceStatus() { return fireplaceView(this.store, this.config.input, { asOf: this.clock() }); }
  currentFireplaceContext(now) {
    const times=(this.checkpoint?.samples ?? []).map(sample => Number.isFinite(sample.windowStart) ? sample.windowStart
      : (typeof sample.timestamp==='number' ? sample.timestamp : Date.parse(sample.timestamp)) - LEARNING_WINDOW_MS).filter(Number.isFinite);
    const from = Math.max(0, Math.min(now, this.cycles.active()?.startedAt ?? now,
      ...times));
    return fireplaceWindowContext(this.store,this.config.input,{from,to:now});
  }
  sensorChangesStatus() {
    const connections = this.config.connections ?? {};
    const configured = (connections.equipment?.devices ?? []).filter(device => device.enabled)
      .flatMap(device => device.ownedSignals ?? []);
    return sensorChangesView(this.store, this.config.input, { now: this.clock(), config: this.control,
      observedSignals: [...Object.keys(this.latest), ...configured] });
  }
  changeSensor(payload) {
    this.commitSensorChange(payload);
    return this.finishSensorChange();
  }
  commitSensorChange(payload) {
    const now = this.clock(), input = this.config.input;
    const checkpoint = this.readAdaptive(now);
    let result, next;
    this.store.transaction(() => {
      result = addSensorChange(this.store, input, payload, now, { config: this.control, seed: checkpoint });
      next = this.replayLearning(checkpoint);
      if (!result.repeated && affectsThermalLearning(result.signal, this.control)) {
        const cycle = this.cycles.active();
        if (cycle && cycle.startedAt <= result.at) {
          cycle.assessmentUnavailableReason = 'sensor-measurement-changed';
          this.cycles.save(cycle);
        }
      }
    });
    this.checkpoint = next;
    if (!result.repeated && affectsThermalLearning(result.signal, this.control)) {
      this.lastSample = null; this.fireplaceReserveOverride = null;
    }
    // The source boundary and control invalidation are durable before follow-up
    // control. The complete model remains reconstructible if its cache lags.
    this.latestStatus = null;
  }
  finishSensorChange() {
    try { this.tick(); this.onTemporaryChange?.(); }
    catch { throw Object.assign(new Error('Sensor change save could not be confirmed. Retry the same request.'), { statusCode: 503 }); }
    return this.sensorChangesStatus();
  }
  revertSensor(payload) {
    this.commitSensorReversal(payload);
    return this.finishSensorReversal();
  }
  commitSensorReversal(payload) {
    const now = this.clock(), input = this.config.input;
    const checkpoint = this.readAdaptive(now);
    this.store.transaction(() => {
      revertSensorChange(this.store, input, payload, now, { config: this.control, seed: checkpoint });
    });
    // A reversal changes the source revision, not the active model. The worker
    // restores the pre-reset evidence and the engine publishes it after catchup.
    // Recorded cycle outcomes and frozen forecasts remain observations of what
    // actually happened, including any cycle cancelled by the original reset.
    this.lastSample = null; this.latestStatus = null;
  }
  finishSensorReversal() {
    try {
      const job = this.store.getState(`fireplace:rebuild:${this.config.input}`);
      if (['pending', 'running', 'ready', 'failed'].includes(job?.status)) this.fireplaceManager().start();
      this.onTemporaryChange?.();
      return this.sensorChangesStatus();
    } catch {
      throw Object.assign(new Error('Sensor reversal save could not be confirmed. Retry the same request.'), { statusCode: 503 });
    }
  }
  retrySensorRebuild(payload) {
    if (!['mqtt', 'providers', 'simulated'].includes(this.config.input))
      throw new TypeError('Sensor changes are unavailable for this input');
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length)
      throw new TypeError('Retry learning with an empty JSON object');
    const job = this.store.getState(`fireplace:rebuild:${this.config.input}`);
    if (!job || job.status === 'idle')
      throw Object.assign(new Error('There is no sensor learning rebuild to retry'), { statusCode: 409 });
    // Repeated retry requests cannot create another correction or reset date.
    if (['pending', 'running', 'ready', 'failed'].includes(job.status)) this.fireplaceManager().start();
    this.latestStatus = null;
    return this.sensorChangesStatus();
  }
  configureTemperatureReports(signal, policy) {
    this.temperatureReportPolicies[signal] = policy;
    const prior = this.lastKnownTemperatures[signal];
    if (!prior || prior.source !== 'mqtt-temperature' || prior.device !== signal
      || temperatureReportMaxAge({ raw: policy }) === null
      || prior.raw?.reportIntervalMs === policy.reportIntervalMs
        && (prior.raw?.reportGraceMs ?? 0) === policy.reportGraceMs) return;
    const at = this.clock();
    const transition = this.recorder.transitionTemperatureReportPolicy(prior, policy, at);
    if (!transition.observation) return;
    const known = lastIndoorReading(this.store, { signal, at, input: this.config.input });
    if (known) this.lastKnownTemperatures[signal] = { ...known,
      raw: { ...known.raw, ...policy, reportPolicyChangedAt: at,
        originalReportSourceTime: transition.reportSourceTime, originalReportReceivedAt: transition.reportReceivedAt },
      reportExpiresAt: transition.reportSourceTime + temperatureReportMaxAge({ raw: policy }) };
    this.temperatureAttempts[signal] = transition.observation;
    this.latestStatus = null;
  }
  confirmTemperatureConnection(signal, options = {}) {
    if (!['mqtt', 'providers'].includes(this.config.input) || !INDOOR_SIGNALS.includes(signal)) return null;
    const prior = this.lastKnownTemperatures[signal];
    const { routeSignature } = options;
    const policy = { reportIntervalMs: options.reportIntervalMs ?? this.temperatureReportPolicies[signal]?.reportIntervalMs,
      reportGraceMs: options.reportGraceMs ?? this.temperatureReportPolicies[signal]?.reportGraceMs ?? 0 };
    if (!prior || temperatureReportMaxAge({ raw: policy }) === null) return null;
    const now = this.clock(), recovered = this.recorder.recoverTemperatureConnection(prior, policy, now,
      { routeSignature });
    if (!recovered.observation) return null;
    const known = lastIndoorReading(this.store, { signal, at: now, input: this.config.input });
    if (!known) return null;
    this.lastKnownTemperatures[signal] = { ...known, raw: { ...known.raw, ...recovered.observation.raw },
      reportExpiresAt: recovered.reportSourceTime + temperatureReportMaxAge({ raw: policy }) };
    this.temperatureAttempts[signal] = recovered.observation;
    this.latestStatus = null;
    const boundary = Math.max(sensorBoundaries(this.store, this.config.input, now)[signal] ?? -Infinity,
      this.checkpoint?.measurementEpochAt ?? -Infinity);
    // Confirming a route does not prove that a replacement sensor supplied data.
    if (recovered.reportSourceTime < boundary || Number.isFinite(boundary) && now < boundary + SENSOR_SETTLING_MS) return null;
    return { ...recovered.observation, sourceTime: recovered.reportSourceTime, receivedAt: recovered.reportReceivedAt,
      reportExpiresAt: recovered.reportSourceTime + temperatureReportMaxAge({ raw: policy }) };
  }
  temperatureObservations(observations, now, checkpoint = this.checkpoint, rememberAnchor = false, source = this) {
    const boundaries = sensorBoundaries(this.store, this.config.input, now);
    const names = { upstairs: 'indoor_temperature', downstairs: 'downstairs_temperature', bedroom: 'bedroom_temperature',
      garage: 'garage_temperature', garageFront: 'garage_temperature_2', outdoor: 'outdoor_temperature' };
    for (const [key, signal] of Object.entries(names)) {
      const latest = source.latest[signal];
      const reading = latest ? { value: latest.value, observedAt: latest.sourceTime, quality: latest.quality, source: latest.source }
        : key === 'upstairs' ? observations.upstairs ?? observations.indoor : observations[key];
      const lastKnown = source.lastKnownTemperatures[signal];
      if (lastKnown && indoorReadingUsable(lastKnown, now)) {
        const attempt = source.temperatureAttempts[signal];
        const attention = indoorReadingAttention(lastKnown, now, { latest: attempt ?? lastKnown });
        // A restart restores the last actual reading and its recorded outage.
        // Only a subsequent live publication can clear that source warning.
        if (!attempt && lastKnown.needsAttention) {
          attention.attentionReasons = [...new Set([...lastKnown.attentionReasons, ...attention.attentionReasons])];
          attention.needsAttention = attention.held = true;
        }
        observations[key] = { value: lastKnown.value, observedAt: lastKnown.sourceTime,
          quality: (lastKnown.quality ?? []).filter(flag => flag !== 'stale'), source: lastKnown.source, stale: false,
          ...(attention.needsAttention ? attention : {}), ...indoorReportStatus(lastKnown, now, attention) };
      } else {
        observations[key] = decorate(reading, signal, now);
        if (HELD_TEMPERATURE_SIGNALS.includes(signal) && !this.plant) observations[key].stale = true;
        if (temperatureReportMaxAge(latest) !== null) observations[key].periodicReports = true;
      }
      if (HELD_TEMPERATURE_SIGNALS.includes(signal)) Object.assign(observations[key],
        indoorStatusMetadata(lastKnown ?? latest, now, { latest: source.temperatureAttempts[signal] ?? latest,
          ...(!source.temperatureAttempts[signal] && lastKnown ? { store: this.store } : {}), stale: observations[key].stale }));
      else Object.assign(observations[key], outdoorReadingStatus(latest, now));
      const changedAt = boundaries[signal];
      observations[key] = temperatureBoundaryStatus(observations[key], changedAt, now);
    }
    if (['mqtt', 'providers'].includes(this.config.input)) {
      observations.outdoor = source === this ? this.outdoorObservation(now) : outdoorReadingStatus(source.latest.outdoor_temperature, now);
      const changedAt = boundaries.outdoor_temperature;
      observations.outdoor = temperatureBoundaryStatus(observations.outdoor, changedAt, now);
    }
    observations.indoor = indoorAverage(Object.fromEntries(Object.entries(names)
      .map(([key, signal]) => [signal, observations[key]])), this.control);
    observations.indoor = temperatureBoundaryStatus(observations.indoor, checkpoint?.measurementEpochAt, now, { clearValue: true });
    const readings = Object.fromEntries(INDOOR_SIGNALS.map(signal => [signal,
      temperatureBoundaryStatus(observations[Object.keys(names).find(key => names[key] === signal)],
        checkpoint?.measurementEpochAt, now, { clearValue: true })]));
    const devices = this.config.connections?.equipment?.devices?.filter(device =>
      INDOOR_SIGNALS.includes(device.temperatureSignal) || device.ownedSignals?.some(signal => INDOOR_SIGNALS.includes(signal))) ?? [];
    const identity = createHash('sha256').update(JSON.stringify([devices, checkpoint?.measurementEpochAt ?? null,
      INDOOR_SIGNALS.map(signal => boundaries[signal] ?? null)])).digest('hex');
    const key = `indoor-control-anchor:${this.config.input}`, saved = this.store.getState(key);
    const control = indoorControl(readings, this.control, now, saved, identity);
    observations.indoorControl = control.observation;
    if (rememberAnchor && JSON.stringify(saved) !== JSON.stringify(control.anchor)) this.store.setState(key, control.anchor);
    return observations;
  }
  replayLearning(checkpoint, { persistCheckpoint = true } = {}) {
    if (this.workerLearning()) {
      if (this.store.learningJournalHead(this.config.input) > (checkpoint?.journalCursor ?? 0)) this.requestUpdate();
      return checkpoint ?? immutableValue(restoreAdaptiveCheckpoint(null, this.control));
    }
    const job = this.store.getState(`fireplace:rebuild:${this.config.input}`);
    const updating = ['pending', 'running', 'ready', 'failed'].includes(job?.status);
    const next = replayCommittedLearning(this.store, this.config.input, checkpoint,
      { persistCheckpoint: false, persistCoefficients: true, ...(updating && checkpoint ? { fireplaceRevision: checkpoint.fireplaceRevision ?? 0,
        sensorRevision: checkpoint.sensorRevision ?? 0 } : {}) });
    if (persistCheckpoint && next !== checkpoint && next?.journalCursor) this.persistLearningCheckpoint(next);
    return immutableValue(next);
  }
  persistLearningCheckpoint(checkpoint) {
    if (this.collectingLearningCheckpoint) {
      this.pendingLearningCheckpoint = checkpoint;
      return;
    }
    const key = `adaptive:${this.config.input}`;
    const previousBytes = this.store.db.prepare('SELECT length(CAST(value AS BLOB)) AS bytes FROM state WHERE key=?')
      .get(key)?.bytes ?? 0;
    // A large previous value already selects the cache. Otherwise the size check
    // serializes the checkpoint once, and the cache reuses that payload.
    let payload;
    const large = previousBytes > INLINE_LEARNING_CHECKPOINT_BYTES
      || Buffer.byteLength(payload = JSON.stringify(checkpoint)) > INLINE_LEARNING_CHECKPOINT_BYTES;
    if (this.store.path !== ':memory:' && large) {
      this.learningCheckpointCache ??= new LearningCheckpointCache({ store: this.store, input: this.config.input,
        canWrite: () => !this.suspended && this.canControl() });
      this.learningCheckpointCache.save(checkpoint, { payload });
    } else {
      this.store.setState(key, checkpoint);
      this.learningCheckpointCache?.confirmCommitted(checkpoint);
    }
  }
  fireplaceManager() {
    return this.fireplaceRebuild ??= new FireplaceRebuildManager({ store: this.store, input: this.config.input,
      onReady: () => {
        // Publish between controller updates. Waiting for a quiet tick can
        // starve a correction when each update contributes another input.
        void this.runWrite(() => this.reconcileFireplace(), { priority: 'control' })
          .catch(error => this.store.writeHealth.failure(error));
      } });
  }
  reconcileFireplace() {
    if (this.historyRecovery?.busy()) return;
    if (!['mqtt', 'providers', 'simulated'].includes(this.config.input)) return;
    const recovery = this.store.getState(`recovery:active:${this.config.input}`);
    if (['importing', 'rebuilding', 'catching-up'].includes(recovery?.status)) return;
    const job = this.store.getState(`fireplace:rebuild:${this.config.input}`);
    if (['pending', 'running', 'ready'].includes(job?.status) || job?.status === 'failed' && !this.fireplaceRebuild) {
      // Source correction is explicit historical work. Reconcile historical
      // cycle assessments before its worker can publish completion, including
      // restart after the source event committed but its callback did not run.
      if (job.requiresRebuild !== false && this.cycles.fireplaceContext?.fireplaceRevision !== job.revision)
        this.cycles.correctFireplace(fireplaceLearningContext(this.store,this.config.input,job.revision),this.clock());
      const manager = this.fireplaceManager();
      if (manager.publication) return;
      manager.start();
      const ready = manager.takeReady();
      if (ready) {
        const adopt = checkpoint => {
          this.checkpoint = takeImmutableValue(checkpoint);
          this.learningCheckpointCache?.confirmCommitted(checkpoint);
          this.fireplaceReserveOverride = null;
          this.lastSample = null; this.latestStatus = null;
        };
        if (this.store.path !== ':memory:') {
          manager.publish(adopt, () => !this.suspended && this.canControl() && !this.historyRecovery?.busy());
          return;
        }
        const published = this.store.transaction(() => {
          // Another writer can commit between takeReady and BEGIN IMMEDIATE.
          // Recheck the complete source selection while holding the writer lock.
          if (!manager.current(ready) || manager.head() !== ready.head) return false;
          return publishCorrection(this.store, this.config.input, ready);
        });
        if (!published) { manager.takeReady(); return; }
        // Publish process state only after the durable transaction succeeds.
        this.store.afterCommit(() => manager.complete(ready.checkpoint, { persist: false }));
        adopt(ready.checkpoint);
      }
    }
  }
  changeFireplace(payload, removing = false, removalAccess = {}) {
    const { now, input, result } = this.commitFireplaceSource(payload, removing, removalAccess);
    return this.finishFireplaceChange({ now, input, result, removing });
  }
  commitFireplaceSource(payload, removing, removalAccess) {
    const now = this.clock(), input = this.config.input;
    this.readAdaptive(now);
    const result = removing ? removeFireplace(this.store, input, payload, now, removalAccess) : addFireplace(this.store, input, payload, now);
    return { now, input, result };
  }
  finishFireplaceChange({ now, input, result, removing }) {
    try {
      const context = removing ? fireplaceLearningContext(this.store,input) : this.currentFireplaceContext(now);
      if (removing) {
        this.cycles.correctFireplace(context, now);
        if (!this.workerLearning() && this.checkpoint?.samples?.length) {
          const corrected = this.checkpoint.samples.map(sample => withFireplaceInputs(sample, context));
          const state = evaluateThermalModel(this.checkpoint.model, corrected, { rollout: false, observedOnly: false }).state;
          this.fireplaceReserveOverride = state?.reserveC ?? null;
        }
      }
      this.cycles.fireplaceContext = context;
      const job = this.store.getState(`fireplace:rebuild:${input}`);
      if (result.requiresRebuild || ['pending', 'running', 'ready', 'failed'].includes(job?.status)) this.fireplaceManager().start();
      else { this.fireplaceReserveOverride = null; if (this.workerLearning()) this.requestUpdate(); }
      if (removing && this.workerLearning()) this.requestUpdate();
      this.onTemporaryChange?.();
      return this.fireplaceStatus();
    } catch {
      // The event is durable. Keep the request ID retryable even if a follow-up
      // fails, so a lost response cannot turn one load into two.
      const error = new Error('Fireplace save could not be confirmed. Retry the same request.');
      error.statusCode = 503;
      throw error;
    }
  }
  runWrite(operation, options = {}) {
    return this.writes.run(operation, options);
  }
  beginShutdown({ restore = true } = {}) {
    this.suspended = true;
    this.liveLearning?.beginShutdown();
    this.learningCheckpointCache?.beginShutdown();
    this.fireplaceRebuild?.beginShutdown();
    // Revocation cancels obsolete publication immediately. Orderly shutdown
    // still saves command outcomes, with bounded waiting if storage is blocked.
    this.writes.beginShutdown({ restore });
    this.executor.beginShutdown({ restore });
    this.equipmentTests?.beginShutdown?.({ restore });
    if (!restore) this.charging?.beginShutdown?.();
    this.garage?.beginShutdown?.();
  }
  async closeFireplace() { await Promise.all([this.fireplaceRebuild?.close(), this.heatingExplorer?.close(),
    this.heatingPlanning?.close(), this.learningCheckpointCache?.close(), this.liveLearning?.close(),
    this.updateFlight?.catch(() => {}), this.startupLearningFlight?.catch(() => {})]); }
  constructor({ store, config, clock = Date.now, commandTransport = null, canControl = () => true, cacheIdentity = null }) {
    validateVoltageState(store, config.input);
    validatePhaseSnapshot(store.getState(`phase-snapshot:${config.input}`));
    validateHeatingTrialState(store.getState(`heating-explorer:trial:${config.input}`));
    if (store.getState(`override:${config.input}`) != null)
      throw new Error('Unsupported saved heating pause controls; start a fresh development database.');
    validateSettings(config.settings);
    validateGarageAdapterSnapshot(store.getState(`garage:adapter:${config.input}`));
    validateGarageModeState(store.getState(`garage:mode:${config.input}`));
    validateGarageIntent(store.getState(garageIntentKey(config.input)));
    validateGarageCommandFeedback(store.getState(garageCommandFeedbackKey(config.input)));
    validateGarageSenderSnapshot(store.getState(`garage:sender:${config.input}`));
    const savedGarageSettings = store.getState(`garage:configuration:${config.input}`);
    if (savedGarageSettings != null) garageSettings(savedGarageSettings);
    const previousSettings = store.getState(`settings:${config.input}`);
    if (previousSettings !== null && previousSettings !== undefined) {
      try { validateSettings(previousSettings); }
      catch { throw new Error('Unsupported saved heating settings; start a fresh development database'); }
    }
    this.automation = new HeatingAutomation({ store, config, clock, targetIdentity: feature => this.automationTarget(feature) });
    this.store = store;
    this.writes = createWriteScope({ runWrite: (operation, options) => store.runWrite(operation, options) });
    this.config = config;
    this.clock = clock;
    this.loopStartedAt = clock();
    this.lastLoopCompletedAt = null;
    this.canControl = canControl;
    this.cacheIdentity = cacheIdentity;
    const { backupDirectory, fullVerificationIntervalMs, ...recorderConfig } = config.recording ?? {};
    this.recorder = new Recorder(store, { config: recorderConfig, clock });
    const easeeVoltage = config.connections?.easee ?? {};
    const voltageSources = ['mqtt', 'providers'].includes(config.input) ? {
      property: easeeVoltage.equalizer_id ? { source: 'easee', device: easeeVoltage.equalizer_id, mapping: 'phase-neutral' } : null,
      ev1: easeeVoltage.charger_id ? { source: 'easee', device: easeeVoltage.charger_id,
        mapping: JSON.stringify(easeeVoltage.charger_voltage_ids ?? []) } : null,
    } : config.input === 'simulated' ? undefined : { property: null, ev1: null };
    this.voltage = new VoltageEstimator(store, { recorder: this.recorder, input: config.input, clock,
      telemetryMaxAgeMs: config.acquisition?.electricityTelemetryMaxAgeMs, sourcePolicy: voltageSources });
    if (['mqtt', 'providers'].includes(config.input)) {
      const cachedWeather = store.getState('provider:weather'), health = store.getState('providers:health');
      const unsupported = value => typeof value?.source === 'string' && !WEATHER_SOURCES.includes(value.source);
      const identity = weatherAcquisitionIdentity(config.connections);
      const discardWeather = cachedWeather && (unsupported(cachedWeather) || cachedWeather.acquisitionIdentity !== identity);
      const resetJobs = ['weather', 'outdoor'].filter(name => unsupported(health?.[name]));
      if (discardWeather || resetJobs.length) store.transaction(() => {
        // Retired providers cannot drive the first tick or delay a replacement
        // download. Historical snapshots remain intact with their original source.
        if (discardWeather) store.setState('provider:weather', null);
        if (health && resetJobs.length) {
          const nextHealth = { ...health };
          for (const name of resetJobs) delete nextHealth[name];
          store.setState('providers:health', nextHealth);
        }
      });
    }
    const occupancy = store.getState(`occupancy:${config.input}`) ?? config.settings?.occupancy;
    // Permanent settings belong to configuration; only current temporary occupancy
    // is restored from its dedicated persisted state.
    this.settings = validateSettings({ ...config.settings, ...(occupancy ? { occupancy } : {}) });
    this.control = { ...CONTROL_DEFAULTS, ...config.control };
    this.settings.preheatRoomBoostC = this.control.preheatRoomBoostC;
    this.settings.recoveryHoldMinutes = this.control.recoveryHoldMinutes;
    this.cycles = new CycleTracker({ store, input: config.input, config: this.control });
    this.cycles.learningSeed = () => this.checkpoint ?? null;
    if (config.priceSettings) {
      const saved = this.contract(), at = clock(), contract = reconcileConfiguredContract(saved, config.priceSettings, at);
      if (JSON.stringify(contract) !== JSON.stringify(saved)) {
        const missedDate = missedEffectiveDate(saved, contract, config.priceSettings, at);
        store.transaction(() => {
          store.setState(`contract:${config.input}`, contract);
          store.event('configured-rates-applied', { input: config.input, period: contract.periods.at(-1),
            ...(missedDate ? { missedEffectiveDate: missedDate } : {}) }, at);
        });
      }
    }
    this.plant = config.input === 'simulated' ? new SimulatedPlant(store.getState('simulation:plant') ?? {}) : null;
    this.floorOverride = createFloorOverride({ store, settings: config.floorPreheat });
    this.executor = new Executor({ input: config.input, store, plant: this.plant, commandTransport,
      validateAutomaticPreheat: decision => {
        const current = this.latestStatus?.decision;
        if (!this.canControl() || !(this.automationEnabled('home') || this.heatingExplorer?.authorizes(decision.plan)) || this.suspended
          || current && (current.phase !== 'preheat' || current.roomSettingC !== decision.roomSettingC
            || current.preheatOwner !== decision.preheatOwner
            || JSON.stringify(current.plan?.originalSchedule ?? current.plan?.schedule) !== JSON.stringify(decision.plan?.schedule)))
          throw Object.assign(new Error('Preheat needs a current authorized plan.'), { code: 'H66_PREHEAT_PLAN_CHANGED' });
      },
      floorOverride: this.floorOverride, config: this.control, clock });
    this.startupRestorationPending = this.executor.status().restorationPending;
    this.latest = Object.create(null);
    this.lastKnownTemperatures = Object.create(null);
    this.temperatureAttempts = Object.create(null);
    this.temperatureReportPolicies = Object.create(null);
    for (const signal of HELD_TEMPERATURE_SIGNALS) {
      const reading = lastIndoorReading(store, { signal, at: clock(), input: config.input });
      if (reading && acceptsGarageObservation(config, reading)) this.lastKnownTemperatures[signal] = reading;
    }
    this.outdoorCandidates = Object.create(null);
    if (config.input === 'offline') {
      for (const signal of [...INDOOR_SIGNALS, 'garage_temperature', 'garage_temperature_2', 'outdoor_temperature']) {
        const observation = store.latestObservation(signal);
        if (observation && !(signal === 'indoor_temperature' && observation.source?.startsWith('husdata'))
          && acceptsGarageObservation(config, observation)) remember(this.latest, observation, clock());
      }
    }
    if (['providers', 'mqtt'].includes(config.input)) {
      try {
        const cached = store.getState('provider:observations');
        if (Array.isArray(cached) && cached.length <= 64) for (const observation of cached) {
          if (PROVIDER_OBSERVATION_SOURCES.includes(observation?.source)
            && (!WEATHER_SOURCES.includes(observation.source) || observation.raw?.acquisitionIdentity === weatherAcquisitionIdentity(config.connections)))
            this.rememberObservation(observation, clock());
        }
      } catch {
        // Provider polling reconstructs a corrupt cache. Do not replay it into observation history.
        store.event('provider-cache-rebuild', { reason: 'corrupt-observation-cache' }, clock());
      }
    }
    this.latestStatus = null;
    this.applied = store.getState(`applied:${config.input}`) ?? { phase: 'normal', at: null, verified: false };
    this.pendingPlan = store.getState(`pending-plan:${config.input}`);
    // Accepted intent survives process lifetime. The executor reconciles native
    // obligations before continuing the phase due at the original deadline.
    this.garage = new GarageRuntime({ engine: this, store, config, clock, canControl });
    this.charging = new ChargingRuntime({ engine: this, store, config, clock, canControl });
    this.heatingExplorer = new HeatingExplorer(this);
    this.heatingPlanning = new HeatingPlanning(this);
    this.automation.save();
  }
  ingest(observation) {
    if (observation?.signal === 'indoor_temperature' && observation.source?.startsWith('husdata'))
      return { saved: false, reason: 'disabled-h66-indoor' };
    if (!acceptsGarageObservation(this.config, observation)) return { saved: false, reason: 'unconfigured-garage-source' };
    if (observation.raw?.auditOnly) return { saved: false, reason: 'audit-only' };
    const now = this.clock();
    let force = false;
    if (temperatureReportMaxAge(observation) !== null && indoorReadingUsable(observation, now)) {
      const boundary = Math.max(sensorBoundaries(this.store, this.config.input, now)[observation.signal] ?? -Infinity,
        this.checkpoint?.measurementEpochAt ?? -Infinity);
      // A new measurement period needs its own original observation even if
      // the replacement sensor reports exactly the old sensor's temperature.
      force = Number.isFinite(boundary) && observation.sourceTime >= boundary
        && !lastIndoorReading(this.store, { signal: observation.signal, at: now, input: this.config.input,
          notBefore: boundary, includeAvailability: false });
    }
    if (/^(?:property|ev1)_voltage_l[123]$/.test(observation.signal)) {
      this.voltage.ingest(observation, { telemetryAt: voltageTelemetryAt(Object.values(this.latest), observation, now) });
    }
    const result = observation.raw?.acquisitionOnly ? { saved: false, reason: 'acquisition-only' } : this.recorder.record(observation, { force });
    const rejectedTime = HELD_TEMPERATURE_SIGNALS.includes(observation.signal)
      && (result.rejectedSourceTime || result.reason === 'out-of-order-receipt');
    this.rememberObservation(rejectedTime ? { ...observation,
      quality: [...new Set([...(observation.quality ?? []), 'out-of-order-source-time'])] } : observation, now);
    return result;
  }
  ingestEnergy(interval) { return interval.signal === 'garage_energy' ? this.garage.ingestEnergy(interval) : this.recorder.recordEnergy(interval); }
  ingestionCheckpoint() {
    return structuredClone(Object.fromEntries(['latest', 'outdoorCandidates', 'lastKnownTemperatures',
      'temperatureAttempts'].map(key => [key, this[key]])));
  }
  restoreIngestionCheckpoint(checkpoint) {
    for (const key of ['latest', 'outdoorCandidates', 'lastKnownTemperatures', 'temperatureAttempts'])
      this[key] = checkpoint[key];
  }
  rememberObservation(observation, now) {
    if (observation?.signal === 'indoor_temperature' && observation.source?.startsWith('husdata')) return;
    if (!acceptsGarageObservation(this.config, observation)) return;
    if (HELD_TEMPERATURE_SIGNALS.includes(observation?.signal)) {
      const prior = this.lastKnownTemperatures[observation.signal];
      const previousAttempt = this.temperatureAttempts[observation.signal];
      const pendingReportRecovery = temperatureReportMaxAge(prior) !== null && previousAttempt
        && !indoorReadingUsable(previousAttempt, now)
        && (observation.sourceTime < previousAttempt.receivedAt || observation.sourceTime <= prior.sourceTime);
      if (indoorReadingUsable(observation, now) && (!prior || observation.sourceTime > prior.sourceTime
        || observation.sourceTime === prior.sourceTime && observation.receivedAt >= prior.receivedAt) && !pendingReportRecovery)
        this.lastKnownTemperatures[observation.signal] = observation;
      const selected = this.lastKnownTemperatures[observation.signal];
      const attempt = this.temperatureAttempts[observation.signal];
      if (selected && selected.source === observation.source && selected.device === observation.device
        && Number.isFinite(observation.receivedAt) && observation.receivedAt <= now
        && observation.receivedAt >= Math.max(selected.receivedAt, attempt?.receivedAt ?? 0)
        && !observation.raw?.retained && !observation.quality?.includes('retained') && !pendingReportRecovery)
        this.temperatureAttempts[observation.signal] = observation;
    }
    if (['mqtt', 'providers'].includes(this.config.input) && observation?.signal === 'outdoor_temperature') {
      if (!OUTDOOR_SOURCES.includes(observation.source)) return;
      const prior = this.outdoorCandidates[observation.source];
      this.outdoorCandidates[observation.source] = rememberOutdoorReading(prior, observation, now);
      this.selectOutdoor(now);
    } else {
      remember(this.latest, observation, now);
    }
  }
  outdoorUsable(observation, now) {
    return !outdoorReadingStatus(observation, now).stale;
  }
  selectOutdoor(now) {
    const candidates = OUTDOOR_SOURCES.map(source => this.outdoorCandidates[source]).filter(Boolean);
    const selected = candidates.find(observation => this.outdoorUsable(observation, now))
      ?? candidates.filter(observation => trustworthy(observation, now)).sort((a, b) => b.sourceTime - a.sourceTime)[0]
      ?? candidates.sort((a, b) => (b.receivedAt ?? 0) - (a.receivedAt ?? 0))[0];
    if (selected) this.latest.outdoor_temperature = selected;
    else delete this.latest.outdoor_temperature;
    return { observation: selected, stale: !this.outdoorUsable(selected, now) };
  }
  outdoorObservation(now) {
    return outdoorReadingStatus(this.selectOutdoor(now).observation, now);
  }
  providerObservations() {
    // Preserve both weather providers across source changes and restarts.
    return [...Object.values(this.latest).filter(row => row.signal !== 'outdoor_temperature'),
      ...Object.values(this.outdoorCandidates)].filter(row => PROVIDER_OBSERVATION_SOURCES.includes(row.source));
  }
  updateSettings(input) {
    const next = validateSettings(input);
    this.store.setState(`settings:${this.config.input}`, next);
    this.store.setState(`occupancy:${this.config.input}`, next.occupancy);
    this.store.event('settings-changed', { previous: this.settings, next }, this.clock());
    this.settings = { ...next, preheatRoomBoostC: this.control.preheatRoomBoostC,
      recoveryHoldMinutes: this.control.recoveryHoldMinutes };
    return this.tick();
  }
  environment() { return this.config.input === 'simulated' ? 'simulation' : this.config.input === 'offline' ? 'history' : 'live'; }
  automationTarget(feature) {
    if (feature !== 'home') return null;
    if (this.config.input === 'simulated') return this.automation.features.home.identity;
    const target = this.executor?.commandTransport?.targetIdentity?.tariff;
    return typeof target === 'string' && /^[a-f0-9]{64}$/.test(target) ? target : null;
  }
  automationEnabled(feature) {
    return feature === 'home' && this.automation.features.home.enabled === true && this.canControl() && this.config.input !== 'offline'
      && this.automationTarget(feature) === this.automation.features.home.targetIdentity
      && Boolean(this.plant || this.executor?.commandTransport);
  }
  automationStatus() {
    const control = this.automation.features.home;
    const reason = !this.canControl() ? 'This computer is read-only.'
      : this.config.input === 'offline' ? 'Automation is unavailable in the history viewer.'
        : !this.plant && !this.executor.commandTransport ? 'Configure a heating command connection before enabling automation.'
          : !this.automationTarget('home') ? 'Waiting for the heating equipment identity to be confirmed.'
            : control.enabled && this.automationTarget('home') !== control.targetIdentity ? 'The heating equipment changed; its automation permission is no longer valid.' : null;
    const activity = reason ? 'unavailable' : control.enabled ? 'automatic' : 'paused';
    return { home: { ...control, available: reason === null, reason, activity,
      ...(!control.enabled ? { pausedUntil: control.pause.expiresAt } : {}) } };
  }
  setAutomation(input) {
    if (this.automationChangePromise)
      return Promise.reject(Object.assign(new Error('Wait for the current automation change to finish.'), { statusCode: 409 }));
    const operation = this.applyAutomation(input);
    this.automationChangePromise = operation;
    operation.finally(() => { if (this.automationChangePromise === operation) this.automationChangePromise = null; }).catch(() => {});
    return operation;
  }
  async applyAutomation(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).sort().join(',') !== 'enabled,feature'
      || input.feature !== 'home' || typeof input.enabled !== 'boolean')
      throw new Error('Choose a heating feature and an automation permission.');
    const { feature, enabled } = input, current = this.automationStatus()[feature];
    if (!this.canControl() || this.config.input === 'offline' || enabled && !current.available)
      throw Object.assign(new Error(current.reason ?? 'Heating automation is unavailable.'), { statusCode: 409 });
    if (this.automationChangePending)
      throw Object.assign(new Error('Wait for the current automation change to finish.'), { statusCode: 409 });
    if (current.enabled === enabled && (enabled || current.pause.expiresAt === null)) return this.status();
    this.automationChangePending = true;
    try {
      await this.runWrite(() => {
        if (!this.canControl() || this.automationStatus()[feature].identity !== current.identity)
          throw new Error('Heating control authority or equipment changed.');
        const previous = structuredClone(this.automation.features), previousStatus = this.latestStatus;
        this.store.afterRollback(() => { this.automation.features = previous; this.latestStatus = previousStatus; });
        this.automation.set(feature, enabled);
        this.store.event('heating-automation-changed', { feature, enabled, identity: current.identity }, this.clock());
        this.latestStatus = null;
      }, { priority: 'control' });
      if (!enabled && feature === 'home') {
        await this.runWrite(() => {
          if (!this.heatingExplorer.retains(this.cycles.active()?.plan??this.pendingPlan)) {
            this.pendingPlan = null; this.store.setState(`pending-plan:${this.config.input}`, null);
            if (this.cycles.active()) this.cycles.cancel(this.clock(), 'automatic-control-disabled');
          }
        }, { priority: 'control' });
        await this.dispatchPending;
        // A dispatch admitted before this edit may have completed meanwhile.
        await this.runWrite(() => {
          const cycle=this.cycles.active();
          if (cycle&&!this.heatingExplorer.retains(cycle.plan)) this.cycles.cancel(this.clock(), 'automatic-control-disabled');
        }, { priority: 'control' });
        const state = this.executor.status();
        // An existing manual choice remains owned by the current pause. Its
        // selected end can be removed without cancelling that choice.
        if (state.manualPause?.id === this.automation.features.home.pause.id && !this.heatingTestBusy) {
          await this.executor.maintainPause(this.clock(), this.automation.features.home.pause);
        }
        // Manual choices and independently timed circulation retain their scope.
        if (!state.manualPause && !state.manualTemporary && !this.heatingTestBusy
          && !this.heatingExplorer.retains(this.cycles.active()?.plan??this.pendingPlan)) {
          this.dispatchPending = this.executor.restore({ now: this.clock(), reason: 'automatic-control-disabled', preserveManualDhwr: true })
            .catch(() => this.runWrite(() => this.store.event('restoration-pending', { reason: 'automatic-control-disabled' }, this.clock()), { priority: 'control' }));
          await this.dispatchPending;
          this.dispatchPending = null;
        }
      }
    } finally { this.automationChangePending = false; }
    await this.update(); this.onTemporaryChange?.();
    return this.status();
  }
  contract() { return this.store.getState(`contract:${this.config.input}`); }
  addContractPeriod(input) {
    const contract = contractWithPeriod(this.contract(), input);
    this.store.transaction(() => {
      this.store.setState(`contract:${this.config.input}`, contract);
      this.store.event('contract-period-added', { period: contract.periods.at(-1) }, this.clock());
    });
    this.tick();
    return contract;
  }
  heatingTests() {
    const available = this.canControl() && ['mqtt', 'providers'].includes(this.config.input) && Boolean(this.executor.commandTransport);
    const native = this.h66?.status(this.clock());
    const ownedRoom = native?.obligations?.['0203']?.baseline ?? native?.manualPreheat?.baseValue;
    const room = ownedRoom ?? native?.readings?.['0203']?.value;
    const roomMaximum = Math.min(35, native?.controls?.['0203']?.max ?? 35);
    const request = preheatRoomRequest({ roomSettingC: room, roomSettingMaximumC: roomMaximum }, this.control);
    const roomBoostC = request.roomBoostC;
    const preheatAvailable = available && native?.controlsReady === true && native.writesEnabled === true
      && Number.isFinite(room) && Number.isFinite(roomBoostC)
      && (roomBoostC > 0 || this.floorOverride?.status(this.clock()).available === true);
    return { available, busy: Boolean(this.heatingTestBusy || this.automationChangePending
      || this.dispatchPending || this.executor.status().busy),
    reason: available ? 'Sends a real command to the configured MQTT broker.'
      : !this.canControl() ? 'This computer is read-only.'
      : ['simulated', 'offline'].includes(this.config.input) ? 'Manual heating override is unavailable in simulation and offline mode.'
        : 'Configure an MQTT broker to enable manual heating override.',
    preheatAvailable, preheatRoomBoostC: preheatAvailable ? roomBoostC : null,
    preheatTargetC: preheatAvailable && (native.normalRoomReady || Number.isFinite(ownedRoom)) ? request.roomSettingC : null, preheatReason: preheatAvailable ? null
      : 'Preheat needs a fresh writable ROOM setting with room for the configured increase, or commissioned floor overrides.',
    lastResult: this.store.getState(`heating-test:${this.config.input}`),
    lastResults: Object.fromEntries(['heating', 'circulation'].map(control =>
      [control, this.store.getState(`heating-test:${this.config.input}:${control}`)])),
    manualPreheatReport: this.executor.status().manualPreheatReport ?? null };
  }
  preheatValveStatus(now = this.clock()) {
    return this.floorOverride?.status(now) ?? floorOverrideStatus(this.config.floorPreheat, floorOverrideObligation(this.store));
  }
  recordFloorLearningMode({ mode, at, validUntil = null, leaseExpiry = null }) {
    if (!['on', 'off', 'partial', 'unknown'].includes(mode) || !Number.isSafeInteger(at))
      throw new TypeError('Floor learning evidence requires a dated output mode.');
    const previous = latestLearningControlContext(this.store, this.config.input);
    const now = Math.floor(this.clock());
    if (Number.isFinite(this.lastFloorLearningAt) && at < this.lastFloorLearningAt && now >= this.lastFloorLearningAt)
      return; // An older GPIO receipt cannot supersede a newer admitted fact.
    // A delayed receipt cannot rewrite a later control context. Its original
    // GPIO clock stays on the observation; a still-valid held report can inform
    // the current knowledge boundary without becoming a new measurement.
    const late = at > now || previous && at < previous.at;
    const held = at <= now && Number.isFinite(validUntil) && now < validUntil && (!previous || previous.at <= now);
    const context = previous?.context ?? {
      phase: this.applied.phase ?? 'normal', roomBoostC: this.applied.roomBoostC ?? 0,
      targetC: this.settings.comfort.targetC ?? this.checkpoint?.baselineC ?? null,
      regime: this.settings.occupancy.mode === 'occupied' ? 'occupied' : 'away',
      episodeId: this.cycles.active()?.id ?? null, treatmentKey: 'native',
      dhwrActive: this.executor.status().pulseUntil > now,
    };
    const result = recordLearningContext(this.store, this.config.input,
      { ...context, floorOverrideMode: late && !held ? 'unknown' : mode },
      late ? Math.max(now, previous?.at ?? now) : at, { config: this.control, seed: this.checkpoint });
    if (!late && mode === 'off' && leaseExpiry?.receivedAt === at) this.cycles.recordFloorLeaseExpiry(leaseExpiry);
    if (at <= now) {
      const remember = () => { this.lastFloorLearningAt = Math.max(this.lastFloorLearningAt ?? -Infinity, at); };
      if (this.store.afterCommit) this.store.afterCommit(remember); else remember();
    }
    return result;
  }
  floorOverrideMode(now = this.clock()) {
    const status = this.preheatValveStatus(now);
    if (!status.enabled && !status.restorationPending && (!status.devices.length || status.configured === false)) return 'off';
    if (status.observedMode !== undefined) return status.observedMode;
    if (status.active && status.mode !== 'manual') return 'on';
    if (!status.devices.every(device => device.available) || status.restorationPending) return 'unknown';
    // Individual valve edits are not the pooled, heat-pump-coupled treatment,
    // even when all four outputs happen to be selected.
    if (status.mode === 'manual') return 'partial';
    const values = status.devices.flatMap(device => device.channels ?? []).map(channel => channel.output);
    return values.length === 4 && values.every(value => value === false) ? 'off' : 'partial';
  }
  equipmentStatus() {
    return this.equipment?.status(this.clock()) ?? { configured: false, connected: false, devices: [] };
  }
  equipmentTestStatus() {
    return this.equipmentTests?.status() ?? { available: false, busy: false, active: null,
      reason: 'Configure a controllable MQTT device to enable manual controls.' };
  }
  equipmentControlStatus() {
    return this.equipmentTests?.manualStatus() ?? { available: false, busy: false, lastResult: null,
      reason: 'Configure a controllable MQTT device to enable manual controls.' };
  }
  async switchEquipment(input) {
    if (!this.equipmentTests) throw new Error('MQTT equipment controls are unavailable.');
    await this.equipmentTests.setSwitch(input);
    return this.status();
  }
  async controlFloor(input) {
    const fields = ['channel', 'enabled', 'durationSeconds', 'requestId', 'scope'];
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !fields.includes(key))
      || !fields.every(key => Object.hasOwn(input, key))
      || !Number.isInteger(input.channel) || input.channel < 1 || input.channel > 4
      || typeof input.enabled !== 'boolean'
      || !Number.isInteger(input.durationSeconds) || input.durationSeconds < 60 || input.durationSeconds > 900
      || typeof input.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(input.requestId)
      || typeof input.scope !== 'string' || input.scope.length < 1 || input.scope.length > 128)
      throw new TypeError('Choose a floor circuit, a bounded override time and its current control scope.');
    if (!this.canControl() || !['mqtt', 'providers'].includes(this.config.input))
      throw Object.assign(new Error('Floor controls need the master computer and a live device connection.'), { statusCode: 409 });
    if (!this.floorOverride?.manual)
      throw Object.assign(new Error('Floor controls are unavailable. Check the floor controller connection.'), { statusCode: 409 });
    await this.floorOverride.manual({ ...input, now: this.clock() });
    return this.status();
  }
  async coverEquipment(input) {
    if (!this.equipment?.setCover) throw new Error('MQTT door controls are unavailable.');
    await this.equipment.setCover(input);
    return this.status();
  }
  async dehumidifierEquipment(input) {
    if (!this.equipment?.setDehumidifier) throw new Error('MQTT dehumidifier controls are unavailable.');
    await this.equipment.setDehumidifier(input);
    return this.status();
  }
  async dehumidifierTemperatureControl(input) {
    if (!this.equipment?.setDehumidifierTemperatureControl) throw new Error('Dehumidifier temperature control is unavailable.');
    await this.equipment.setDehumidifierTemperatureControl(input);
    return this.status();
  }
  async recheckEquipment(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => key !== 'deviceId')
      || input.deviceId !== undefined && typeof input.deviceId !== 'string')
      throw new Error('Choose a configured MQTT device or check all devices.');
    if (!this.equipment) throw new Error('No MQTT equipment connection is configured.');
    await this.equipment.recheck(input);
    return this.status();
  }
  async recheckDehumidifierLocation(input) {
    if (!this.equipment?.recheckDehumidifierLocation) throw new Error('Dehumidifier location check is unavailable.');
    await this.equipment.recheckDehumidifierLocation(input);
    return this.status();
  }
  async testEquipment(input) {
    if (!this.equipmentTests) throw new Error('MQTT equipment tests are unavailable.');
    await this.equipmentTests.start(input);
    return this.status();
  }
  async restoreEquipmentTest(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length)
      throw new Error('Restore the current equipment test with an empty request.');
    if (!this.equipmentTests) throw new Error('MQTT equipment tests are unavailable.');
    await this.equipmentTests.restore();
    return this.status();
  }
  dhwrStatus() {
    const state = this.executor.status(), now = this.clock();
    const device = this.equipmentStatus().devices.find(row => row.id === 'dhwr' && row.enabled !== false);
    const configuredDevice = this.config.connections?.equipment?.devices?.find(row => row.enabled && row.id === 'dhwr');
    const reportedState = device?.readings?.dhwr_active ?? null, reportedPower = device?.readings?.dhwr_power ?? null;
    const powerConfigured = Boolean(device && (device.kind === 'power' || reportedPower
      || configuredDevice?.readings.some(row => row.signal === 'dhwr_power')));
    const stateConfigured = powerConfigured || Boolean(device && (configuredDevice ? configuredDevice.stateSignal === 'dhwr_active' : device.kind !== 'power'));
    const feedbackState = powerConfigured ? reportedPower && { ...reportedPower, unit: 'state',
      value: Number.isFinite(reportedPower.value) && reportedPower.value >= 0 ? Number(reportedPower.value > 0) : null } : reportedState;
    const actualOn = stateConfigured && feedbackState && !feedbackState.stale && [0, 1].includes(feedbackState.value)
      ? Boolean(feedbackState.value) : null;
    const active = Boolean(state.dhwrOutstanding && state.pulseUntil > now);
    const requestedAt = state.dhwrRequested?.at ?? null;
    const newer = requestedAt === null || feedbackState?.observedAt >= requestedAt
      && (feedbackState?.receivedAt ?? feedbackState?.observedAt) >= requestedAt;
    const expectedOn = active && state.dhwrRequested?.on !== false;
    const confirmed = actualOn !== null && actualOn === expectedOn && newer;
    const reason = confirmed ? null : actualOn === null ? 'Circulation feedback is unavailable.'
      : !newer ? `Waiting for a new ${powerConfigured ? 'power' : 'switch'} report after the circulation request.`
        : `Reported circulation is ${actualOn ? 'on' : 'off'}; the request is ${expectedOn ? 'on' : 'off'}.`;
    return { active,
      expiresAt: state.dhwrOutstanding ? state.pulseUntil : null,
      durationMinutes: this.executor.pulseMs / 60_000,
      restorationPending: Boolean(state.dhwrOutstanding && (state.restorationPending || state.pulseUntil <= now)),
      commandTopic: configuredDevice?.prefix ? `${configuredDevice.prefix}/rpc` : null,
      actualOn, confirmed, attention: !confirmed, reason, requestedAt,
      stopRequestedAt: state.dhwrRequested?.on === false ? requestedAt : null,
      feedback: { configured: Boolean(device), stateConfigured, powerConfigured, deviceId: device?.id ?? null, available: device?.available === true,
        basis: powerConfigured ? 'power' : stateConfigured ? 'switch' : null, state: feedbackState, power: reportedPower } };
  }
  heatingActual(now = this.clock(), native = this.h66Status?.() ?? {}) {
    return heatingFeedback({ equipment: this.equipmentStatus(), configured: this.config.connections?.equipment?.devices,
      executor: this.executor.status(), applied: this.applied, h66: native, now });
  }
  async stopDhwr(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length)
      throw new Error('Stop circulation with an empty request.');
    if (!this.heatingTests().available) throw new Error('MQTT circulation control is unavailable.');
    if (this.heatingTestBusy || this.dispatchPending)
      throw new Error('Wait for the current heating operation to finish before stopping manual circulation.');
    await this.executor.exclusive(() => this.executor.stopDhwr(this.clock(), { force: this.dhwrStatus().actualOn === true }));
    return this.status();
  }
  finishManualLearning(now) {
    const key = `manual-learning:${this.config.input}`;
    const manual = this.store.getState(key);
    if (!manual) return;
    this.store.transaction(() => {
      appendLearningRecord(this.store, this.config.input, 'episode', {
        id: manual.id, startedAt: manual.startedAt, endedAt: now, phases: [manual.phase],
        treatmentKey: manual.treatmentKey, responseComplete: true, complete: false, recoveryComplete: false,
        energyBasis: 'estimated', origin: 'manual',
      }, { config: this.control, seed: this.checkpoint });
      this.store.setState(key,null);
    });
  }
  recordManualHeating(phase, now, roomBoostC = 0) {
    return this.store.transaction(() => {
      const priorApplied=this.applied,priorPending=this.pendingPlan;
      this.store.afterRollback(()=>{this.applied=priorApplied;this.pendingPlan=priorPending;});
      if(this.cycles.active())this.cycles.cancel(now,'manual-heating-override');
      this.heatingExplorer?.finish('interrupted','Independent manual heating took control.');
      const key = `manual-learning:${this.config.input}`;
      let manual = this.store.getState(key);
      if (manual && manual.phase !== phase) { this.finishManualLearning(now);manual=null; }
      if (phase !== 'normal' && !manual) manual = { id: `manual:${randomUUID()}`, startedAt: now, phase,
        treatmentKey: phase === 'preheat' ? (this.floorOverrideMode(now) === 'on' ? 'room-boost-floor-v1' : 'room-boost-v1') : 'reduction-only-v1' };
      this.store.setState(key, manual);
      this.applied = { phase, at: now, roomBoostC, verified: false };
      this.store.setState(`applied:${this.config.input}`, this.applied);
      recordLearningContext(this.store, this.config.input, { phase, roomBoostC, floorOverrideMode: this.floorOverrideMode(now), dhwrActive: this.executor.status().pulseUntil > now,
        treatmentKey: phase === 'preheat' ? (this.floorOverrideMode(now) === 'on' ? 'room-boost-floor-v1' : 'room-boost-v1') : phase === 'reduction' ? 'reduction-only-v1' : 'normal',
        targetC: this.settings.comfort.targetC ?? this.checkpoint?.baselineC ?? null,
        regime: this.settings.occupancy.mode === 'occupied' ? 'occupied' : 'away', episodeId: manual?.id ?? null }, now,
      { config: this.control, seed: this.checkpoint });
    });
  }
  async testHeating(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).length !== 1 || ![...HEATING_COMMANDS, 'preheat'].includes(input.command)) throw new Error('Choose Normal heating, Preheat, Reduced heating or hot-water circulation.');
    const capability = this.heatingTests();
    if (!capability.available) throw new Error(capability.reason);
    if (input.command === 'preheat' && !capability.preheatAvailable) throw new Error(capability.preheatReason);
    if (this.heatingTestBusy) throw new Error('A manual heating request is already in progress. Wait for its result.');
    if (this.automationChangePending) throw new Error('Wait for the current automation change to finish.');
    if (this.dispatchPending)
      throw new Error('Wait for the current heating transition to finish before selecting a manual override.');
    this.heatingTestBusy = true;
    const command = input.command, requestedAt = this.clock();
    try {
      const now = requestedAt;
      const pause = await this.runWrite(() => {
        if (!this.canControl()) throw new Error('Heating control authority changed.');
        const override = this.expireTemporary(this.clock());
        return override ? { id: pauseIdentity(override), expiresAt: override.expiresAt } : null;
      }, { priority: 'control' });
      await this.runWrite(() => {
        if (command !== 'circulation') {
          if (this.cycles.active()) this.cycles.cancel(now, 'manual-heating-override');
          this.pendingPlan = null; this.store.setState(`pending-plan:${this.config.input}`, null);
        }
        this.store.event('heating-test-requested', { input: this.config.input, command }, now);
      }, { priority: 'control' });
      // The automatic schedule stays Normal during a pause; the executor owns
      // any later manual choice until that pause ends. MQTT acknowledgement is
      // still not a physical readback.
      const execution = await this.executor.execute(command === 'preheat'
        ? { phase: 'preheat', commands: ['normal'], roomSettingC: capability.preheatTargetC, roomBoostC: capability.preheatRoomBoostC } : { commands: [command] },
      { automationEnabled: this.automationEnabled('home'), now, manualTest: true, pause });
      const unchangedPreheat = command === 'preheat' && execution.sent === false
        && this.executor.status().manualRequested?.confirmed === true;
      const result = { command, ...execution,
        requestedAt: unchangedPreheat ? this.executor.status().manualRequested.at : requestedAt, at: this.clock() };
      await this.runWrite(() => {
        this.store.setState(`heating-test:${this.config.input}`, result);
        this.store.setState(`heating-test:${this.config.input}:${command === 'circulation' ? 'circulation' : 'heating'}`, result);
        this.store.event('heating-test-sent', { input: this.config.input, ...result }, result.at);
        if (command === 'circulation') this.recordDhwr(this.executor.status().pulseUntil, result.at);
        if (command !== 'circulation' && execution.status !== 'waiting' && !unchangedPreheat) {
          this.recordManualHeating(command === 'preheat' ? 'preheat' : command === 'reduction' ? 'reduction' : 'normal',
            result.at, command === 'preheat' ? execution.roomBoostC ?? capability.preheatRoomBoostC : 0);
        }
      }, { priority: 'control' });
      return result;
    } catch (error) {
      const message = heatingErrorMessage(error?.code);
      const code = message === heatingErrorMessage(undefined) ? 'EXECUTOR_UNCONFIRMED' : error.code;
      // A floor cause identifies the failed stage, not whether preceding
      // heating writes or the uncertain activation reached their devices.
      const unconfirmed = Object.hasOwn(FLOOR_COMMAND_ERRORS, code) || ['SHELLY_READBACK_TIMEOUT', 'SHELLY_READBACK_UNAVAILABLE', 'SHELLY_COMMAND_UNCONFIRMED',
        'H66_READBACK_TIMEOUT', 'H66_WRITE_FAILED', 'H66_EXPIRED', 'MQTT_UNAVAILABLE', 'MQTT_CLOSED', 'EXECUTOR_UNCONFIRMED'].includes(code);
      const result = { command, status: unconfirmed ? 'unconfirmed' : 'failed', sent: unconfirmed ? null : false,
        code, actual: null, requestedAt, at: this.clock(), error: message };
      await this.runWrite(() => {
        this.store.setState(`heating-test:${this.config.input}`, result);
        this.store.setState(`heating-test:${this.config.input}:${command === 'circulation' ? 'circulation' : 'heating'}`, result);
        this.store.event('heating-test-failed', { input: this.config.input, ...result }, result.at);
      }, { priority: 'control' });
      throw new Error(message);
    } finally { this.heatingTestBusy = false; this.onTemporaryChange?.(); }
  }
  setTemporary(input) {
    const now = this.clock(), changes = temporaryUpdate(input, now);
    if (!this.canControl() || this.config.input === 'offline')
      throw Object.assign(new Error(this.config.input === 'offline' ? 'Heating controls are unavailable in the history viewer.' : 'This computer is read-only.'), { statusCode: 409 });
    if (changes.pauseUntil != null && !this.automationStatus().home.available)
      throw new Error(this.automationStatus().home.reason);
    if (Object.hasOwn(changes, 'pauseUntil') && (this.heatingTestBusy || this.dispatchPending || this.executor.status().busy))
      throw new Error('Wait for the current heating request to finish before changing the pause.');
    let occupancy = this.settings.occupancy;
    const previousAutomation = this.automation.features;
    try {
      this.store.transaction(() => {
        if (Object.hasOwn(changes, 'awayUntil')) {
          occupancy = changes.awayUntil === null ? { mode: 'occupied' } : { mode: 'away', returnAt: new Date(changes.awayUntil).toISOString() };
          this.store.setState(`occupancy:${this.config.input}`, occupancy);
          this.store.event('occupancy-changed', { occupancy }, now);
        }
        if (Object.hasOwn(changes, 'pauseUntil')) {
          this.automation.set('home', false, { pauseUntil: changes.pauseUntil, now });
          this.store.event('heating-pause-changed', { pause: this.automation.features.home.pause }, now);
        }
      });
    } catch (error) { this.automation.features = previousAutomation; throw error; }
    this.settings = { ...this.settings, occupancy };
    const result = this.tick();
    this.onTemporaryChange?.();
    return result;
  }
  nextTemporaryDeadline() {
    const now = this.clock(), manual = this.executor.status().manualRequested;
    const deadlines = [this.settings.occupancy?.mode === 'away' ? Date.parse(this.settings.occupancy.returnAt) : NaN,
      this.automation.features.home.pause?.expiresAt,
      manual?.phase === 'preheat' ? manual.expiresAt : NaN];
    return Math.min(...deadlines.filter(at => Number.isFinite(at)).map(at => Math.max(now + (this.learningStartupPending && at <= now ? 1000 : 0),at)));
  }
  expireTemporary(now) {
    if (this.settings.occupancy.mode === 'away' && Date.parse(this.settings.occupancy.returnAt) <= now) {
      const occupancy = { mode: 'occupied' };
      this.store.transaction(() => {
        this.store.setState(`occupancy:${this.config.input}`, occupancy);
        this.store.event('occupancy-expired', { input: this.config.input }, now);
      });
      this.settings = { ...this.settings, occupancy };
    }
    let override = this.automation.features.home.pause;
    if (override && Number.isFinite(override.expiresAt) && override.expiresAt <= now) {
      const previousAutomation = this.automation.features;
      try {
        this.store.transaction(() => {
          this.automation.set('home', true, { now, targetIdentity: this.automation.features.home.targetIdentity });
          this.store.event('heating-pause-ended', { input: this.config.input }, now);
        });
      } catch (error) { this.automation.features = previousAutomation; throw error; }
      override = null;
    }
    return override;
  }
  setH66(acquisition) {
    this.h66 = acquisition.h66 ?? acquisition;
    this.h66Status = acquisition.status?.bind(acquisition) ?? this.h66.status.bind(this.h66);
    this.executor.h66 = this.h66;
  }
  async testH66(input) {
    if (!this.h66 || !['mqtt','providers'].includes(this.config.input)) throw new Error('H66 is not available');
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(k => !['register','value','durationMinutes'].includes(k))) throw new Error('Choose an H66 register, value and bounded test duration');
    if (this.dispatchPending || this.heatingTestBusy || this.cycles.active()) throw new Error('Wait for the current heating operation to finish before testing a native setting');
    const minutes = input.durationMinutes ?? 2;
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 15) throw new Error('H66 tests must last 1–15 minutes');
    return this.h66.test({ register: input.register, value: input.value, durationSeconds: minutes * 60, now: this.clock() });
  }
  async setH66Setting(input) {
    if (!this.h66 || !['mqtt', 'providers'].includes(this.config.input)) throw new Error('H66 is not available.');
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !['register', 'value'].includes(key))) throw new Error('Choose an H66 register and value.');
    // An owner can always correct a native setting once the controller has no
    // transition in flight. H66 itself refuses while owned overrides or their
    // restoration remain; a confirmed change invalidates any active cycle.
    if (this.dispatchPending || this.heatingTestBusy)
      throw new Error('Wait for the current heating operation to finish before changing a native setting.');
    this.heatingTestBusy = true;
    try {
      await this.h66.setSetting({ register: input.register, value: input.value, now: this.clock() });
      if (await this.executor.reconcileManualPreheat(this.clock())) {
        await this.floorOverride?.release({ reason: 'manual-room-supersession', now: this.clock() });
        const at = this.clock();
        await this.runWrite(() => this.recordManualHeating('normal', at), { priority: 'control' });
      }
    } finally { this.heatingTestBusy = false; this.onTemporaryChange?.(); }
    return this.status();
  }
  readAdaptive(now) {
    this.reconcileFireplace();
    if (this.workerLearning()) {
      this.checkpoint ??= immutableValue(restoreAdaptiveCheckpoint(null, this.control));
      return this.checkpoint;
    }
    const journalExists = this.store.learningJournal({ input: this.config.input, limit: 1 }).length > 0;
    if (journalExists) {
      if (!this.checkpoint) {
        let saved = null;
        try { saved = this.store.getState(`adaptive:${this.config.input}`); }
        catch { this.store.event('checkpoint-rebuild', { input: this.config.input, reason: 'corrupt-adaptive-checkpoint' }, now); }
        const restored = saved ? restoreAdaptiveCheckpoint(saved, this.control) : null;
        const matching = Number.isSafeInteger(saved?.journalCursor) && saved.journalCursor > 0
          ? this.store.learningJournal({ input: this.config.input, after: saved.journalCursor - 1, limit: 1 })[0] : null;
        this.checkpoint = saved?.algorithmVersion === LEARNING_ALGORITHM && matching?.id === saved.journalCursor
          && Array.isArray(saved.samples) && restored?.health.reason !== 'invalid-checkpoint-model' ? saved : null;
      }
      this.checkpoint = this.replayLearning(this.checkpoint);
      return this.checkpoint;
    }
    // The current journal is the only replay source. No coarse cache or
    // earlier model interpreter can seed this runtime.
    this.checkpoint ??= immutableValue(restoreAdaptiveCheckpoint(null, this.control));
    return this.checkpoint;
  }
  /** Requested-phase coverage follows every executed controller request,
   * including accepted cycles continued while the model rebuilds. */
  recordControllerPhase({ phase, expiresAt, verified, reasons, at }) {
    const input = this.config.input, old = validatePhaseSnapshot(this.store.getState(`phase-snapshot:${input}`));
    if (old?.phase === phase && old?.expiresAt === expiresAt) return;
    this.store.observation({ source:'controller', device:input, signal:'controller_phase', value:['normal','preheat','reduction','recovery'].indexOf(phase),
      unit:'state', sourceTime:at, receivedAt:at, quality:this.plant?['simulated']:['requested'], raw:{phase,expiresAt,verified:Boolean(verified)} });
    if (old?.phase !== phase) this.store.event('heating-phase-changed', { input, phase,
      previousPhase: old?.phase ?? null, expiresAt: expiresAt ?? null, reasons }, at);
    this.store.setState(`phase-snapshot:${input}`,{phase,expiresAt});
  }
  /** An orderly stop ends this controller's request. Its recorded expiry would
   * otherwise claim a request while no controller runs; native settings and
   * restoration duties remain separate evidence. A restarted controller records
   * its next request again, even when the phase and expiry are unchanged. */
  endControllerPhase(at, reason) {
    const input = this.config.input, old = validatePhaseSnapshot(this.store.getState(`phase-snapshot:${input}`));
    if (!old) return;
    this.store.transaction(() => {
      if (old.expiresAt == null || old.expiresAt > at) this.store.observation({ source:'controller', device:input, signal:'controller_phase', value:null,
        unit:'state', sourceTime:at, receivedAt:at, quality:this.plant?['simulated']:['requested'], raw:{phase:null,expiresAt:null,verified:false,reason} });
      this.store.setState(`phase-snapshot:${input}`, null);
    });
  }
  recordDhwr(expiresAt, now) {
    this.store.observation({ source:'controller',device:this.config.input,signal:'dhwr_request',value:1,
      unit:'state',sourceTime:now,receivedAt:now,quality:this.plant?['simulated']:['requested'],
      raw:{expiresAt,verified:Boolean(this.plant),basis:'Controller timed circulation request; physical DHWR state is not observed'} });
  }
  committedControl(operation) {
    if (!this.store.transactionDepth) return operation();
    return new Promise((resolve, reject) => {
      this.store.afterCommit(() => { try { resolve(operation()); } catch (error) { reject(error); } });
      this.store.afterRollback(() => reject(new Error('The controller update did not commit.')));
    });
  }
  workerLearning() { return this.store.path !== ':memory:' && ['mqtt', 'providers'].includes(this.config.input); }
  requestUpdate() {
    if (this.suspended || this.updateRequested) return;
    this.updateRequested = true;
    this.store.afterRollback(() => { this.updateRequested = false; });
    this.store.afterCommit(() => queueMicrotask(() => {
      this.updateRequested = false;
      if (!this.suspended && this.canControl()) {
        if (this.updateFlight) this.updateAgain = true;
        void this.update().catch(error => this.store.writeHealth.failure(error));
      }
    }));
  }
  learningReplayOptions(checkpoint) {
    const job = this.store.getState(`fireplace:rebuild:${this.config.input}`);
    return { config: this.control, ...(['pending', 'running', 'ready', 'failed'].includes(job?.status) && checkpoint
      ? { fireplaceRevision: checkpoint.fireplaceRevision ?? 0, sensorRevision: checkpoint.sensorRevision ?? 0 } : {}) };
  }
  *learningReplayStep(checkpoint, { persistCheckpoint = true } = {}) {
    const next = yield { kind: 'replay', checkpoint, options: this.learningReplayOptions(checkpoint) };
    if (persistCheckpoint && next !== checkpoint && next?.journalCursor) this.persistLearningCheckpoint(next);
    return next;
  }
  calculateLearningInline(job) {
    if (job.kind === 'adaptive') return this.readAdaptive(job.now);
    if (job.kind === 'replay') return this.replayLearning(job.checkpoint, { persistCheckpoint: false });
    if (job.kind === 'sample') return committedLearningSample({ ...job.options, store: this.store, input: this.config.input });
    if (job.kind === 'append-sample') return appendLearningRecord(this.store, this.config.input, 'sample', job.options.value,
      { config: job.options.config, seed: job.checkpoint });
    if (job.kind === 'reserve') return evaluateThermalModel(job.options.checkpoint.model,
      job.options.checkpoint.samples.map(row => withFireplaceInputs(row, job.options.context)),
      { rollout: false, observedOnly: false }).state?.reserveC ?? null;
    if (job.kind === 'cycle-working') return rebuildCycleWorking(this.store,job.options);
    if (job.kind === 'cycle-assess') return assessCycle(this.store,job.options);
    if (job.kind === 'control-ready') return null;
    throw new TypeError('Unknown live learning operation');
  }
  updateFence() {
    const input = this.config.input, native = this.h66Status?.() ?? {}, executor = this.executor.status();
    const cycle = this.cycles.active(), currentSensorRevision = sensorRevision(this.store, input);
    const learning = {
      databaseId: this.store.checkpoint().databaseId, epoch: this.store.learningEpoch(input),
      selection: this.store.db.prepare('SELECT generation FROM history_selection WHERE id=1').get().generation,
      fireplaceRevision: fireplaceRevision(this.store, input), sensorRevision: currentSensorRevision,
      sensorBoundaries: sensorBoundaries(this.store, input, this.clock(), { revision: currentSensorRevision }),
    };
    return { checkpoint: this.checkpoint, learningSignature: JSON.stringify(learning), signature: JSON.stringify({ ...learning,
      // Ordinary appends do not invalidate an intact committed model prefix.
      // Retrospective selection, measurement boundaries and control instructions
      // do; later entries are consumed incrementally without redoing that prefix.
      settings: this.settings, applied: this.applied, automation: this.automation.features,
      cycle: cycle && [cycle.id, cycle.status, cycle.observationCount, cycle.lastSample?.timestamp, cycle.endedAt,
        cycle.executionSchedule, cycle.adjustments, cycle.recoveryStartedAt, cycle.recoveryHoldUntil,
        cycle.recoveryFallbackAt, cycle.trialBudget, cycle.fireplaceCorrectionRevision],
      native: [native.externalChangeRevision, native.phase, native.readings?.['0203']?.value, native.obligations],
      executor: [executor.phase, executor.manualPause, executor.manualRequested, executor.manualTemporary,
        executor.restorationPending, executor.pulseUntil],
      // An update dated before a newly recorded context could not save its own.
      context: latestLearningControlContext(this.store, input),
    }) };
  }
  sameUpdateFence(fence, { learningOnly = false } = {}) {
    const current = this.updateFence();
    return fence.checkpoint === current.checkpoint && (learningOnly
      ? fence.learningSignature === current.learningSignature : fence.signature === current.signature);
  }
  *learningSteps() {
    this.reconcileFireplace();
    const previous = this.checkpoint;
    const checkpoint = yield { kind: 'adaptive', checkpoint: previous };
    this.checkpoint = checkpoint;
    if (checkpoint !== previous && checkpoint?.journalCursor) this.persistLearningCheckpoint(checkpoint);
    return checkpoint;
  }
  async refreshLearning() {
    if (!this.workerLearning()) return this.readAdaptive(this.clock());
    if (this.learningStartupPending)
      throw Object.assign(new Error('The heating model is rebuilding. Retry model-dependent calculations when reconstruction finishes.'), { statusCode: 409 });
    await this.update({ learningOnly: true });
    return this.checkpoint;
  }
  update({ isCurrent = () => true, learningOnly = false, waitForLearning = false } = {}) {
    if (!this.workerLearning()) return this.runWrite(() => this.tick(), { isCurrent });
    if (this.learningStartupPending && !waitForLearning) return this.updateWhileRebuilding({ isCurrent });
    if (this.updateFlight) {
      if (!learningOnly && this.updateLearningOnly) this.updateAgain = true;
      return this.updateFlight;
    }
    const current = () => !this.suspended && this.canControl() && isCurrent();
    this.updateFlight = (async () => {
      let pendingCache = null;
      while (current()) {
        this.updateAgain = false;
        this.updateLearningOnly = learningOnly;
        const steps = learningOnly ? this.learningSteps() : this.tickSteps();
        // During initial reconstruction, a safe manual choice cannot invalidate
        // an intact learning prefix. The later control turn still checks the
        // complete settings/native/intent fence before doing anything physical.
        const sameFence = fence => this.sameUpdateFence(fence, { learningOnly: learningOnly && this.learningStartupPending });
        let step, fence, restart = false;
        const advance = value => this.runWrite(() => {
          if (fence && !sameFence(fence)) { restart = true; return; }
          // Admission can wait after the model worker has completed. Recheck
          // here, before resuming control, without changing journal/sample time.
          if (step?.value?.kind === 'control-ready' && this.clock() - step.value.now > 5000) {
            restart = true; return;
          }
          this.preserveTickState();
          if (value && ['adaptive','replay'].includes(step?.value?.kind)) {
            const coefficients=this.liveLearning?.takeCoefficientBatch(value);
            persistCoefficientBatch(this.store,this.config.input,coefficients);
            this.liveLearning?.commitCoefficientBatch(coefficients);
          }
          this.collectingLearningCheckpoint = true; this.pendingLearningCheckpoint = null;
          try {
            step = steps.next(value);
            const cache = this.pendingLearningCheckpoint;
            this.store.afterCommit(() => { if (cache) pendingCache = cache; });
            if (step.done && (cache ?? pendingCache)) {
              this.collectingLearningCheckpoint = false;
              this.persistLearningCheckpoint(cache ?? pendingCache);
            }
            if (step.done && !learningOnly) this.recordLoopCompletion();
          } finally { this.collectingLearningCheckpoint = false; this.pendingLearningCheckpoint = null; }
        }, { isCurrent: current });
        await advance();
        try {
          while (!restart && !step.done && current()) {
            fence = this.updateFence();
            const job = step.value;
            let value;
            if (job.kind !== 'control-ready') {
              this.liveLearning ??= new LiveLearning({ store: this.store, input: this.config.input });
              try {
                value = await this.liveLearning.calculate(job.kind === 'adaptive' ? 'replay' : job.kind,
                  job.kind === 'adaptive' ? this.learningReplayOptions(job.checkpoint) : job.options, job.checkpoint,
                  { isCurrent: () => current() && sameFence(fence) });
              } catch (error) {
                if (current() && !sameFence(fence)) { restart = true; break; }
                throw error;
              }
            }
            if (!current()) break;
            await advance(value);
          }
        } finally { if (restart || !step?.done) steps.return(); }
        if (!current()) return copyOwnedValue(this.latestStatus);
        if (!restart && !this.updateAgain) return step.value;
        pendingCache = this.checkpoint?.journalCursor ? this.checkpoint : null;
        if (this.updateAgain) learningOnly = false;
      }
      return copyOwnedValue(this.latestStatus);
    })().finally(() => { this.updateFlight = null; this.updateLearningOnly = false; });
    return this.updateFlight;
  }
  updateWhileRebuilding({ isCurrent = () => true } = {}) {
    const current = () => !this.suspended && this.canControl() && isCurrent();
    if (this.rebuildingUpdate) return this.rebuildingUpdate;
    const operation = this.runWrite(() => {
      this.preserveTickState();
      const view = this.tickUpdate({ rebuilding: true });
      this.recordLoopCompletion();
      return view;
    }, { isCurrent: current }).then(view => {
      // The first public view and each manual intent have their own COMMIT.
      // Reconstructing learning is independent of that availability boundary.
      if (current() && !this.updateFlight && !this.startupLearningFlight) {
        this.learningStartupError = null;
        this.startupLearningFlight = (async () => {
          await this.update({ isCurrent, learningOnly: true, waitForLearning: true });
          if (current()) await this.update({ isCurrent, waitForLearning: true });
        })().catch(error => {
          if (current()) {
            this.learningStartupError = 'reconstruction-failed';
            this.store.writeHealth.failure(error);
          }
        }).finally(() => {
          this.startupLearningFlight = null;
          try { this.onTemporaryChange?.(); } catch { /* Rescheduling cannot detach the joined reconstruction. */ }
        });
      }
      return view;
    });
    this.rebuildingUpdate = operation.finally(() => { this.rebuildingUpdate = null; });
    return this.rebuildingUpdate;
  }
  tick() {
    if (this.workerLearning()) {
      this.requestUpdate();
      return this.latestStatus && { ...copyOwnedValue(this.latestStatus), settings: copyOwnedValue(this.settings),
        automation: this.automationStatus(), override: structuredClone(this.automation.features.home.pause) };
    }
    if (this.suspended) return copyOwnedValue(this.latestStatus);
    // Ordered learning may advance for context, completed windows and cycles in
    // one update. Keep its full RAM result, but persist only the final cache.
    this.collectingLearningCheckpoint = true;
    this.pendingLearningCheckpoint = null;
    try {
      this.preserveTickState();
      const result = this.tickUpdate();
      this.collectingLearningCheckpoint = false;
      if (this.pendingLearningCheckpoint) this.persistLearningCheckpoint(this.pendingLearningCheckpoint);
      this.recordLoopCompletion();
      return result;
    } finally {
      this.collectingLearningCheckpoint = false;
      this.pendingLearningCheckpoint = null;
    }
  }
  recordLoopCompletion() {
    // Dashboard invalidation and reads are independent of a completed control
    // turn. Publish this process-local clock only after its writes commit.
    this.store.afterCommit(() => { this.lastLoopCompletedAt = this.clock(); });
  }
  preserveTickState() {
    if (this.store.transactionDepth) {
      const fields = ['checkpoint', 'settings', 'pendingPlan', 'applied', 'lastSample',
        'latestStatus', 'fireplaceReserveOverride', 'startupRestorationPending'];
      const previous = copyOwnedValue(Object.fromEntries(fields.map(key => [key, this[key]])));
      const automation = structuredClone(this.automation.features);
      const plant = this.plant ? structuredClone(this.plant.state) : null;
      const ingestion = this.ingestionCheckpoint();
      const cycleContext = structuredClone(this.cycles.fireplaceContext);
      const explorerInput = structuredClone(this.heatingExplorer.input);
      this.store.afterRollback(() => {
        Object.assign(this, previous); this.automation.features = automation;
        if (this.plant) this.plant.state = plant;
        this.restoreIngestionCheckpoint(ingestion);
        this.cycles.fireplaceContext = cycleContext;
        this.heatingExplorer.input = explorerInput;
        // A worker may have seen provisional model inputs. Its cache is
        // replaceable; the next committed tick requests current evidence.
        this.heatingPlanning.invalidate();
      });
    }
  }
  tickUpdate(options) {
    const steps = this.tickSteps(options);
    let step = steps.next();
    while (!step.done) step = steps.next(this.calculateLearningInline(step.value));
    return step.value;
  }
  *tickSteps({ rebuilding = false } = {}) {
    const now = this.clock(), input = this.config.input;
    this.automation.reconcileTargets();
    recordHeatPumpConfiguration(this.store, input, this.control, now);
    this.recorder.flush(now);
    this.voltage.tick(now);
    const priorExecutor = this.executor.status?.();
    if (priorExecutor?.lastResult?.status === 'mqtt' && priorExecutor.lastResult.at > (this.applied.at ?? -Infinity)
      && ['normal','preheat','reduction','recovery'].includes(priorExecutor.phase)) {
      this.applied = { phase: priorExecutor.phase, at: priorExecutor.lastResult.at,
        roomBoostC: priorExecutor.phase === 'preheat' ? this.applied.roomBoostC ?? 0 : 0, verified: false };
      this.store.setState(`applied:${input}`, this.applied);
    }
    if (!this.dispatchPending && !this.automationEnabled('home') && this.startupRestorationPending) {
      this.startupRestorationPending = false;
      this.dispatchPending = this.committedControl(() => this.executor.restore({ now, reason: 'restart-with-automation-disabled' }))
        .catch(() => this.runWrite(() => this.store.event('restoration-pending', { reason: 'restart-with-automation-disabled' }, this.clock())))
        .catch(error => this.store.writeHealth.failure(error))
        .finally(() => { this.dispatchPending = null; });
    }
    const override = this.expireTemporary(now);
    let observations, outlook = { prices: [], forecast: [] };
    if (this.plant) {
      observations = this.plant.sample(now); outlook = simulatedOutlook(now);
      for (const [key, signal] of [['indoor','indoor_temperature'],['outdoor','outdoor_temperature']])
        this.ingest({ source: 'simulation', device: 'test-house', signal, value: observations[key].value,
          unit: 'degC', sourceTime: now, receivedAt: now, quality: ['simulated'], raw: null });
      for (const signal of Object.keys(indoorWeights(this.control)).filter(signal => signal !== 'indoor_temperature'))
        this.ingest({ source: 'simulation', device: 'test-house', signal, value: observations.indoor.value,
          unit: 'degC', sourceTime: now, receivedAt: now, quality: ['simulated'], raw: null });
      // Synthetic operation is recorded through the same boundary as physical
      // readbacks; the learner never consumes the plant object's hidden state.
      for (const [signal, value, unit] of [
        ['compressor_active', observations.actual.compressorDuty, 'state'],
        ['auxiliary_output', observations.actual.auxKw * 100 / this.control.auxRatedKw, '%'],
        ['dhw_routing', observations.actual.auxRoute === 'dhw' ? 1 : 0, 'state'],
        ['alarm_active', 0, 'state'], ['operating_mode', 1, 'state'],
      ]) this.ingest({ source: 'simulation', device: 'test-house', signal, value, unit,
        sourceTime: now, receivedAt: now, quality: ['simulated'], raw: null });
    } else {
      const map = signal => { const o = this.latest[signal]; return o ? { value: o.value, observedAt: o.sourceTime, quality: o.quality, source: o.source } : null; };
      observations = { indoor: map('indoor_temperature'), garage: map('garage_temperature'), outdoor: map('outdoor_temperature'),
        actual: { mode: this.applied.at === null ? 'unknown' : this.applied.phase === 'reduction' ? 'reduction' : 'normal',
          phase: this.applied.phase, verified: false, source: 'mqtt-request', observedAt: this.applied.at } };
      outlook = assembleOutlook(this.store.getState('provider:market'), this.store.getState('provider:weather'), this.contract(), now);
    }
    this.temperatureObservations(observations, now, this.checkpoint, true);
    // Later source reports remain live, but cannot become future evidence in
    // this captured control/sample boundary while its worker is calculating.
    const source = this.ingestionCheckpoint();
    try { this.garage.tick({ now }); }
    catch { this.garage.fail('garage-runtime-unavailable'); }
    this.charging.tick({ now, prices: outlook.prices, weather: outlook.forecast });
    const h66 = this.h66Status?.() ?? { available: false, connected: false, controlsReady: false,
      reason: this.config.deviceId ? 'Waiting for H66 connection and current readings' : 'H66 not configured; conservative MQTT control remains available', readings: {}, controls: {} };
    const floorStatus = this.preheatValveStatus(now), capturedFloorMode = this.floorOverrideMode(now);
    if (!this.plant) observations.actual = this.heatingActual(now, h66);
    const manualPause = priorExecutor?.manualPause;
    const ownsPausedSettings = Boolean(manualPause || h66.pauseId);
    const ownsTemporarySettings = Boolean(priorExecutor?.manualTemporary);
    const holdManualSettings = manualHeatingHeld(priorExecutor, h66, override, now);
    if (rebuilding) return this.rebuildingStatus({ now, observations, outlook, h66, override,
      priorExecutor, ownsPausedSettings, ownsTemporarySettings, holdManualSettings });
    this.reconcileFireplace();
    let checkpoint = yield { kind: 'adaptive', checkpoint: this.checkpoint, now };
    if (checkpoint !== this.checkpoint && checkpoint?.journalCursor) this.persistLearningCheckpoint(checkpoint);
    this.checkpoint = checkpoint;
    // Reference changes are durable ordered context, applied immediately without
    // adding off-grid temperature samples or advancing the thermal cursor.
    const reference = { timestamp: now };
    if (input !== 'simulated' && !this.cycles.active()) {
      let history;
      try { history = this.store.getState('adaptive:history'); } catch { /* Background reconstruction can retry. */ }
      const compatibleHistory=history?.algorithmVersion===LEARNING_ALGORITHM
        && !checkpoint.measurementEpochAt && !Object.keys(checkpoint.sensorEpochs ?? {}).length && indoorWeights(this.control).indoor_temperature === 1;
      const modelReady = compatibleHistory && history?.model?.validation && !checkpoint.model.validation;
      const baselineReady = compatibleHistory && Number.isFinite(history?.baselineC) && !Number.isFinite(checkpoint.baselineC);
      if (modelReady || baselineReady) reference.historySeed = {
        ...(modelReady ? { model: history.model } : {}),
        ...(baselineReady ? { baselineC: history.baselineC, comfortReference: history.comfortReference } : {}),
        source: { input: 'history', algorithmVersion: history.algorithmVersion,
          journalCursor: history.journalCursor ?? null, trainedAt: history.model?.trainedAt ?? null } };
    }
    if (reference.historySeed) {
      appendLearningRecord(this.store, input, 'context', reference, { config: this.control, seed: checkpoint });
      checkpoint = yield* this.learningReplayStep(checkpoint);
      this.checkpoint = checkpoint;
    }
    const executorState = this.executor.status?.();
    const manual = executorState?.manualRequested;
    const currentPhase = this.plant ? this.plant.state.phase ?? this.applied.phase
      : manual?.confirmed && manual.at > (this.applied.at ?? 0) ? manual.phase : this.applied.phase;
    const manualLearning=this.store.getState(`manual-learning:${input}`);
    if(manualLearning&&manualLearning.phase!==currentPhase)this.finishManualLearning(now);
    const { sample, equipment } = controlObservations({ latest: source.latest, now, observations, outlook,
      checkpoint, phase: currentPhase, roomBoostC: this.applied.roomBoostC ?? 0, config: this.control, h66 });
    const nativeReference=this.cycles.active()?.plan.equipment;
    if(currentPhase==='preheat'&&Number.isFinite(nativeReference?.normalSupplyC))equipment.normalSupplyC=nativeReference.normalSupplyC;
    equipment.floorOverrideAvailable = floorStatus.available;
    equipment.floorOverrideMode = capturedFloorMode;
    equipment.preheatAvailable &&= (!floorStatus.enabled || floorStatus.available)
      && (preheatRoomRequest(equipment, this.control).roomBoostC > 0 || floorStatus.available);
    const fireplaceContext = this.currentFireplaceContext(now);
    equipment.fireplaceEvents = fireplaceContext.fireplaceEvents.filter(event => event.at <= now && event.at + FIREPLACE_HORIZON_MS > now);
    equipment.fireplaceActive = fireplaceActive(equipment.fireplaceEvents, now);
    equipment.fireplaceRelevant = fireplaceInfluence(equipment.fireplaceEvents, now, {
      gainCPerKg: checkpoint.model.parameters.fireplaceCPerKg,
      gainUncertaintyCPerKg: fireplaceGainUncertainty(checkpoint.model) }).relevant;
    if (this.cycles.fireplaceContext?.fireplaceRevision !== fireplaceContext.fireplaceRevision)
      this.cycles.correctFireplace(fireplaceContext, now);
    this.cycles.fireplaceContext = fireplaceContext;
    sample.regime = this.settings.occupancy.mode === 'occupied' ? 'occupied' : 'away';
    sample.actualModeKnown = this.plant !== null;
    const prev = this.lastSample;
    sample.integral = equipment.integral; sample.supplyShortfallC = equipment.supplyShortfallC;
    const context = { phase: currentPhase, roomBoostC: this.applied.roomBoostC ?? 0,
      floorOverrideMode: capturedFloorMode, dhwrActive: this.executor.status().pulseUntil > now,
      treatmentKey: this.learningTreatmentKey(currentPhase, currentPhase === 'preheat'
        ? (capturedFloorMode === 'on' ? 'room-boost-floor-v1' : 'room-boost-v1') : currentPhase === 'reduction' ? 'reduction-only-v1' : 'normal'),
      targetC: this.settings.comfort.targetC ?? checkpoint.baselineC, regime: sample.regime,
      episodeId: this.cycles.active()?.id ?? this.store.getState(`manual-learning:${input}`)?.id ?? null };
    const contextRevision = recordLearningContext(this.store,input,context,now,{config:this.control,seed:checkpoint});
    applyNativeControlTrends(sample, equipment, prev, contextRevision);
    checkpoint=yield* this.learningReplayStep(checkpoint);this.checkpoint=checkpoint;
    this.temperatureObservations(observations, now, checkpoint, true, source);
    if (this.cycles.active() && Number.isFinite(checkpoint.measurementEpochAt)
      && this.cycles.active().startedAt <= checkpoint.measurementEpochAt) {
      const changed = this.cycles.active();
      changed.assessmentUnavailableReason = 'sensor-measurement-changed'; this.cycles.save(changed); this.lastSample = null;
    }
    const completedWindow = Math.floor(now / LEARNING_WINDOW_MS) * LEARNING_WINDOW_MS;
    const lastWindow = checkpoint.windowCursor;
    const beforeWindows = checkpoint;
    let windowAt = Number.isSafeInteger(lastWindow) ? lastWindow + LEARNING_WINDOW_MS : completedWindow;
    for (let count = 0; windowAt <= completedWindow && count < 256; count++, windowAt += LEARNING_WINDOW_MS) {
      const committed = yield { kind: 'sample', options: { at: windowAt, config: this.control,
        measurementEpochAt: checkpoint.measurementEpochAt } };
      committed.provenance.modelVersion = checkpoint.model.trainedAt ?? 'prior-v1';
      // A dense completed window can exceed controller-thread journal bounds.
      // Keep its exact inputs and append under the existing worker admission.
      yield { kind: 'append-sample', checkpoint, options: { value: committed, config: this.control } };
      // Replay in the same order, but publish the replaceable checkpoint once
      // for this catch-up batch. Journaling every growing intermediate cache
      // can exceed the transaction limit after a long recording gap.
      checkpoint = yield* this.learningReplayStep(checkpoint, { persistCheckpoint: false });
      this.checkpoint = checkpoint;
    }
    if (checkpoint !== beforeWindows) this.persistLearningCheckpoint(checkpoint);
    if ((checkpoint.fireplaceRevision ?? 0) !== fireplaceContext.fireplaceRevision && fireplaceContext.fireplaceExcludedRanges.length) {
      this.fireplaceReserveOverride = yield { kind: 'reserve', options: { checkpoint, context: fireplaceContext } };
    }
    this.temperatureObservations(observations, now, checkpoint, true, source);
    const currentControl = controlObservations({ latest: source.latest, now, observations, outlook,
      checkpoint, phase: currentPhase, roomBoostC: this.applied.roomBoostC ?? 0, config: this.control, h66 });
    for (const key of ['indoorC', 'indoorEstimated', 'indoorUncertaintyC', 'quality']) sample[key] = currentControl.sample[key];
    for (const key of ['indoorEstimated', 'indoorUncertaintyC', 'indoorUncertaintyGrowthCPerHour', 'indoorEstimateValidUntil'])
      equipment[key] = currentControl.equipment[key];
    sample.indoorTrendCPerHour = indoorTrend(checkpoint.samples, sample, now, checkpoint.measurementEpochAt);
    const controlStateKey = `indoor-control-state:${input}`, previousControlState = this.store.getState(controlStateKey);
    const observedStateAt = Date.parse(checkpoint.state?.observedAt);
    const cycleSample = withFireplaceInputs(yield { kind: 'sample', options: { at: now, config: this.control,
      measurementEpochAt: checkpoint.measurementEpochAt,
      windowMs: !this.cycles.active() ? LEARNING_WINDOW_MS : Math.min(LEARNING_WINDOW_MS, Math.max(60_000,
        now - (this.cycles.active()?.lastSample?.timestamp ?? now), now - (previousControlState?.at ?? now),
        Number.isFinite(observedStateAt) ? now - observedStateAt : 0)) } }, fireplaceContext);
    const price = outlook.prices.find(row => row.start <= now && row.end > now);
    Object.assign(cycleSample, { priceCents: price?.allInCentsPerKWh ?? null, priceStart: price?.start, priceEnd: price?.end });
    cycleSample.priceIntervals = outlook.prices.map(row => ({ start:row.start,end:row.end,price:row.allInCentsPerKWh }));
    const runtimeThermal = indoorControlState({ previous: previousControlState, checkpoint,
      sample: cycleSample, observation: observations.indoorControl, now, restart: !this.cycles.active(),
      identity: this.store.getState(`indoor-control-anchor:${input}`)?.signature ?? null });
    this.store.setState(controlStateKey, runtimeThermal);
    const planningState = runtimeThermal?.state ?? (observations.indoorControl.estimated ? null
      : checkpoint.state ?? initialHomeState(checkpoint.model, sample.indoorC, sample.outdoorC, sample.solarRadiationWm2));
    const cycleWorkingJob = this.cycles.workingJob();
    if (cycleWorkingJob) this.cycles.adoptWorking(yield { kind: 'cycle-working', options: cycleWorkingJob });
    let episode = this.cycles.record(cycleSample, now, { thermalState: this.fireplaceReserveOverride == null
      ? checkpoint.state : { ...checkpoint.state, reserveC: this.fireplaceReserveOverride },
      equipment: { ...equipment, integral: cycleSample.integral }, controlIndoor: observations.indoorControl });
    if (episode?.assessmentJob) {
      const job = episode.assessmentJob;
      episode = this.cycles.complete(job,yield { kind: 'cycle-assess', options: job });
    }
    if (episode) {
      this.applied.phase = 'normal';
      if (this.plant) this.plant.state.phase = 'normal';
      checkpoint = yield* this.learningReplayStep(checkpoint);
      this.checkpoint = checkpoint;
    }
    yield { kind: 'control-ready', now };
    this.lastSample = sample;
    equipment.comfortReferenceProvisional = this.settings.comfort.targetC == null
      && (checkpoint.comfortReference?.provisional === true || !Number.isFinite(checkpoint.baselineC));
    const trialProgress = this.cycles.trialProgress(now, { samples: [...(checkpoint.samples ?? []), cycleSample] });
    equipment.learningTrialNormalReady = trialProgress.normalReady;
    equipment.learningTrialsToday = trialProgress.attempted;
    equipment.learningTrialsDate = trialProgress.date;
    // A compact planning-only view; raw samples never cross the planner worker.
    if (this.heatingDemandCheckpoint !== checkpoint) {
      this.heatingDemandCheckpoint = checkpoint;
      this.heatingDemandSummary = heatingDemandHistory(checkpoint.samples, now);
    }
    equipment.heatingDemand = this.heatingDemandSummary;
    // A startup planning reference is the measured current Normal average, not
    // a learned comfort reference. Hold it through a first action; never chase
    // a deliberately cooled/warmed value or import the old Upstairs target.
    const startupKey = `home-startup-reference:${input}`;
    const startupScope = JSON.stringify([this.automationTarget('home'), this.control.indoorSensorWeights,
      checkpoint.sensorRevision ?? 0, checkpoint.measurementEpochAt ?? null]);
    let startupReference = this.store.getState(startupKey);
    if (startupReference?.scope !== startupScope) startupReference = null;
    if (!startupReference && !Number.isFinite(checkpoint.baselineC) && !override && !holdManualSettings
      && currentPhase === 'normal' && sample.regime === 'occupied' && !equipment.fireplaceRelevant
      && !observations.indoorControl.stale && !observations.indoorControl.estimated && Number.isFinite(sample.indoorC)) {
      startupReference = { value: sample.indoorC, at: now, scope: startupScope, basis: 'measured-startup-Normal-average' };
      this.store.setState(startupKey, startupReference);
    }
    const reviewedPlan=this.cycles.active()?.plan??this.pendingPlan;
    const reviewedTarget=this.heatingExplorer.retains(reviewedPlan)?reviewedPlan.targetC:null;
    const acceptedTarget = reviewedPlan?.userTrial ? reviewedTarget : reviewedPlan?.targetC;
    const targetC = this.settings.comfort.targetC ?? acceptedTarget ?? checkpoint.baselineC ?? startupReference?.value ?? (this.plant ? 21 : null);
    const normalReferenceSource = Number.isFinite(this.settings.comfort.targetC) ? 'configured'
      : Number.isFinite(acceptedTarget) ? 'retained'
        : Number.isFinite(checkpoint.baselineC) ? !checkpoint.comfortReference ? 'unknown'
          : checkpoint.comfortReference.provisional === true
            || checkpoint.comfortReference.confidence === 'provisional-heating-demand-baseline' ? 'provisional' : 'learned'
          : Number.isFinite(startupReference?.value) ? 'startup' : this.plant ? 'simulated' : 'unknown';
    const baseSettings = { ...this.settings, comfort: { ...this.settings.comfort, targetC } };
    const scopedTrial = this.heatingExplorer.reconcile(now);
    if (this.pendingPlan?.userTrial && (scopedTrial?.status !== 'pending' || scopedTrial.id !== this.pendingPlan.userTrial.id)) {
      this.pendingPlan = null;
      this.store.setState(`pending-plan:${input}`, null);
    }
    const scoped = scopedTrial ? applyExplorerOverrides({ settings: baseSettings, config: this.control }, {
      ...scopedTrial.limits, learningTrials: scopedTrial.plan.config.learningTrials })
      : { settings: baseSettings, config: this.control };
    const settings = scoped.settings, planningConfig = scoped.config;
    const automaticTrialBudget = this.cycles.budget(now);
    const planningBudget = scopedTrial?.limits?.maxTrialCostCents ?? automaticTrialBudget;
    const reviewedCycle = Boolean(scopedTrial);
    const normal = reason => ({ action: 'normal', phase: 'normal', reasons: [reason], plan: null,
      comfort: { targetC, maxDropC: settings.comfort.maxDropC, maxDropApplies: settings.occupancy.mode !== 'away' } });
    // Pause ends the automatic cycle before accepting independent owner choices.
    // Keep the interrupted cycle incomplete rather than claiming its planned saving.
    if (override && !reviewedCycle && this.cycles.active()) this.cycles.cancel(now, 'price-control-paused');
    let cycle = this.cycles.active(), decision;
    const controlView = { ...observations, indoor: observations.indoorControl };
    const comfortDropC = settings.comfort.maxDropC;
    const accepted = cycle?.plan ?? this.pendingPlan;
    const coldComfortLimited = !accepted && settings.occupancy.mode === 'occupied' && Number.isFinite(targetC)
      && Number.isFinite(sample.indoorC) && sample.indoorC <= targetC - comfortDropC;
    const forceNormal = holdManualSettings ? 'manual-heating-override' : override && !reviewedCycle ? 'heating-paused'
      : accepted && equipment.externalChangeRevision > (accepted.equipment?.externalChangeRevision ?? 0)
        ? 'native-settings-changed'
      : equipment.alarmActive ? 'heat-pump-alarm'
      : equipment.operatingMode !== null && ![1, 2].includes(equipment.operatingMode) ? 'native-mode-not-space-heating'
      : !accepted && (observations.indoorControl.stale || observations.outdoor.stale) ? 'missing-or-stale-observations'
      : !accepted && equipment.indoorEstimated && !planningState ? 'estimated-indoor-thermal-state-unavailable'
      : coldComfortLimited ? 'indoor-comfort-limit' : null;
    if (forceNormal) {
      this.heatingPlanning.invalidate();
      if (cycle) this.cycles.shorten(now, forceNormal);
      if (scopedTrial) this.heatingExplorer.reject(forceNormal);
      this.pendingPlan = null; decision = normal(forceNormal);
      if (cycle) decision.phase = 'recovery';
    } else if (cycle) {
      decision = this.continueHeating({ now, observations: controlView, outlook, checkpoint,
        settings, planningConfig, planningState, equipment, normal });
    } else {
      // New proposals must pass admission. Already accepted persisted schedules
      // carry the originating algorithm and retain their previous admission.
      let admissionBlocked = null;
      if (this.pendingPlan && !this.pendingPlan.algorithmVersion && !this.pendingPlan.admittedAt) {
        const checked = revalidatePlan({ plan: this.pendingPlan, now, observations: controlView,
          ...outlook, checkpoint, settings, config: planningConfig, thermalState: planningState,
          equipment, trialBudgetRemainingCents: planningBudget });
        if (checked.valid) this.pendingPlan = { ...checked.plan, admittedAt: now };
        else admissionBlocked = checked.reason;
      }
      if (this.pendingPlan && now >= this.pendingPlan.schedule.reductionEnd) {
        if (scopedTrial) this.heatingExplorer.reject('scheduled-cycle-expired');
        this.pendingPlan = null;
      }
      const search = { now, observations: controlView, ...outlook, checkpoint,
        settings: baseSettings, config: this.control,
        thermalState: this.fireplaceReserveOverride == null ? planningState : { ...planningState, reserveC: this.fireplaceReserveOverride },
        equipment: this.plant ? { ...equipment, h66Available: true, reductionTelemetryAvailable: true, preheatAvailable: true } : equipment,
        trialBudgetRemainingCents: planningBudget };
      const inputFor = plan => continuationInput({ now, observations: controlView, ...outlook, checkpoint,
        settings, config: planningConfig, thermalState: planningState, equipment }, plan, plan.executionSchedule ?? plan.schedule);
      // Until its first action, a savings plan competes with every other timing.
      // Trials and approved cycles keep the window they were accepted for.
      const reviewable = this.pendingPlan && !admissionBlocked && !this.pendingPlan.trial && !this.pendingPlan.userTrial
        && Math.min(...['preheatStart', 'reductionStart'].map(key => (this.pendingPlan.executionSchedule ?? this.pendingPlan.schedule)[key])) > now;
      if (reviewable && inputFor(this.pendingPlan).freshComparison) decision = this.reviewPendingPlan(search, now, normal);
      if (this.pendingPlan && !admissionBlocked) {
        const pending = this.pendingPlan;
        let schedule = pending.executionSchedule ?? pending.schedule;
        const args = inputFor(pending);
        const owner = pending.executionOwner ?? `plan:${pending.generatedAt}`;
        const comparison = reviewable ? null : this.heatingPlanning.continue(args, schedule, owner, 0);
        this.recordStopConfirmation(comparison, owner, now);
        if (comparison?.end) {
          this.store.event('heating-plan-adjusted', { reason: 'ending-cycle-costs-less', comparison }, now);
          if (scopedTrial) this.heatingExplorer.finish('cancelled', 'ending-cycle-costs-less');
          this.pendingPlan = null;
        } else if (comparison && JSON.stringify(schedule) !== JSON.stringify(comparison.schedule)) {
          const previous = schedule;
          schedule = comparison.schedule;
          this.pendingPlan = { ...pending, executionSchedule: schedule };
          this.store.event('heating-plan-adjusted', { reason: rescheduleReason(previous, schedule), previous, schedule, comparison }, now);
        }
        if (this.pendingPlan) {
          const { phase, reason: held } = scheduledHeatingPhase(args, schedule);
          decision = { ...normal(held ?? (args.retained ? 'continuing-with-retained-estimates' : 'accepted-cycle-scheduled')),
            plan: this.pendingPlan, phase, action: phase === 'reduction' ? 'reduction' : 'normal' };
        }
      }
      if (!decision) {
        if (this.pendingPlan) decision = normal(admissionBlocked ?? 'waiting-for-scheduled-cycle');
        else {
          decision = this.heatingPlanning.choose(search);
          this.pendingPlan = decision.plan;
          if (this.pendingPlan) this.pendingPlan.executionOwner ??= `plan:${this.pendingPlan.generatedAt ?? now}`;
        }
      }
    }
    // Missing live identity or authority blocks commands; it does not revoke
    // the saved Automatic choice or erase its accepted cycle during handover.
    if (!this.automation.features.home.enabled && !reviewedCycle && cycle) { this.cycles.cancel(now, 'automatic-control-disabled'); cycle = null; decision = normal('automatic-control-disabled'); }
    if ((observations.indoorControl.stale || observations.outdoor.stale) && !decision.reasons.includes('missing-or-stale-observations'))
      decision.reasons.push('missing-or-stale-observations');
    const currentCycle = this.cycles.active();
    const actualPlan = currentCycle?.plan ?? decision.plan;
    const actualSchedule = currentCycle?.executionSchedule ?? decision.plan?.executionSchedule;
    const currentScopeActive = scopedTrial && ['pending', 'running'].includes(this.heatingExplorer.trial()?.status);
    this.heatingExplorer.capture({ now, observations: controlView, ...outlook, checkpoint, normalReferenceSource, settings: baseSettings, config: this.control,
      currentSettings: currentScopeActive ? settings : baseSettings, currentConfig: currentScopeActive ? planningConfig : this.control,
      thermalState: this.fireplaceReserveOverride == null ? planningState : { ...planningState, reserveC: this.fireplaceReserveOverride },
      equipment: this.plant ? { ...equipment, h66Available: true, reductionTelemetryAvailable: true, preheatAvailable: true } : equipment,
      trialBudgetRemainingCents: automaticTrialBudget },
    { ...decision, plan: actualPlan && actualSchedule ? { ...actualPlan, schedule: actualSchedule } : actualPlan }, forceNormal);
    const cycleSchedule = this.cycles.active()?.executionSchedule ?? decision.plan?.executionSchedule ?? decision.plan?.schedule;
    decision.owner = this.cycles.active()?.plan.executionOwner ?? this.cycles.active()?.id
      ?? decision.plan?.executionOwner ?? `plan:${decision.plan?.generatedAt ?? now}`;
    if (decision.phase === 'recovery') {
      const active = this.cycles.active();
      const savedRecovery = this.executor.status();
      const recoveryStartedAt = active?.recoveryStartedAt
        ?? (savedRecovery.recoveryOwner === decision.owner ? savedRecovery.recoveryStartedAt : null);
      const holdUntil = active?.recoveryHoldUntil
        ?? (savedRecovery.recoveryOwner === decision.owner ? savedRecovery.recoveryHoldUntil : null);
      Object.assign(decision,recoveryPolicy({now,reductionEnd:recoveryStartedAt ?? now,
        indoorC:sample.indoorC,targetC,indoorTrendCPerHour:sample.indoorTrendCPerHour,occupancy:settings.occupancy,
        equipment:this.plant?{...equipment,h66Available:true}:equipment,config:this.control,forced:Boolean(forceNormal),
        retainedCompressorOnly: savedRecovery.recoveryOwner !== decision.owner || savedRecovery.recoveryAuxReleasedAt == null,
        fallbackAt:active?.recoveryFallbackAt
          ?? (savedRecovery.recoveryOwner === decision.owner ? savedRecovery.recoveryAuxReleasedAt : null) ?? null, holdUntil}));
      decision.recoveryStartedAt = recoveryStartedAt ?? null;
      if (['native-settings-changed', 'heating-paused', 'manual-heating-override', 'heat-pump-alarm', 'native-mode-not-space-heating'].includes(forceNormal))
        decision.recoveryHoldActive = false;
      if (decision.recoveryHoldActive && !decision.recoveryCompressorOnly && active && !active.recoveryFallbackAt) {
        active.recoveryFallbackAt=now; active.recoveryFallbackReason=decision.recoveryFallbackReason;
        this.cycles.save(active);
      }
    }
    decision.roomSettingC = decision.phase === 'preheat' ? cycleSchedule.roomSettingC : null;
    decision.floorOverride = decision.phase === 'preheat' && cycleSchedule?.floorOverride === true;
    decision.roomBoostC = decision.phase === 'preheat' ? cycleSchedule.roomBoostC : 0;
    if (decision.phase === 'preheat') decision.preheatOwner = preheatLeaseOwner(decision.owner, cycleSchedule);
    if (decision.phase === 'reduction') decision.recoveryAuxRestrictionAllowed = recoveryPolicy({now,reductionEnd:now,
      indoorC:sample.indoorC,targetC,indoorTrendCPerHour:sample.indoorTrendCPerHour,occupancy:settings.occupancy,
      equipment:this.plant?{...equipment,h66Available:true}:equipment,config:this.control}).recoveryCompressorOnly;
    decision.expiresAt = decision.phase === 'preheat' ? cycleSchedule.preheatEnd
      : decision.phase === 'reduction' ? cycleSchedule.reductionEnd
        : decision.recoveryHoldActive ? decision.recoveryHoldUntil : now+1800000;
    // Timed DHW: while automatic Home control runs Normal outside a cycle, or a
    // cycle's thermal recovery after its own hold. Reduction and the recovery hold
    // already own the reduced DHW pair; preheat and every forced or manual Normal
    // keep native DHW service.
    decision.dhwPriceHold = (decision.phase === 'normal' && !this.cycles.active()
      || decision.phase === 'recovery' && !decision.recoveryHoldActive) && !forceNormal && !override && !holdManualSettings
      && this.control.dhwPriceHold === true && this.automation.features.home.enabled
      ? dhwPriceHold({ now, prices: outlook.prices }) : { active: false, reason: 'not-applicable' };
    // The recovery hold hands its reduced DHW pair to a timed hold that applies at its end.
    if (decision.phase === 'recovery' && decision.recoveryHoldActive) decision.dhwHoldFollows = this.control.dhwPriceHold === true
      && this.automation.features.home.enabled && dhwPriceHold({ now: decision.recoveryHoldUntil, prices: outlook.prices }).active;
    const lastPulseAt = this.store.getState(`dhwr:${input}`)?.lastPulseAt;
    // A new pulse holds tariff reduction until circulation finishes. Let the
    // pending economic search decide first; an already running pulse keeps its
    // independent deadline and restoration duty.
    // Reserve the existing ON/OFF confirmation budgets as well as the promised
    // run. An independent or already active pulse keeps its own service duty.
    const pulseFits = !cycleSchedule || cycleSchedule.reductionStart <= now
      || now + this.executor.pulseMs + 2 * this.executor.deliveryBoundMs <= cycleSchedule.reductionStart;
    // A pulse to a relay known to be offline cannot run, but its saved OFF duty
    // would hold back reduction and hot-water holds until the relay returned.
    const circulation = this.dhwrStatus().feedback;
    const pulse = pulseFits && (!circulation.configured || circulation.available)
      && !override && !decision.reasons.includes('heating-planning-in-progress')
      && (['normal', 'preheat'].includes(decision.phase)
      || decision.phase === 'recovery' && !decision.recoveryHoldActive) && dhwrEligible(now,lastPulseAt,'normal');
    decision.commands = decision.phase === 'reduction' ? ['reduction'] : pulse ? ['circulation','normal'] : ['normal'];
    decision.dhwr = { requested: pulse, durationMinutes: this.control.dhwrPulseMinutes, lastPulseAt: lastPulseAt ?? null,
      basis: 'The controller requests MQTT ON/OFF; measured positive power verifies on and zero verifies off.' };
    decision.nextState = { phase: decision.phase };
    if (holdManualSettings) decision.manualHold = { until: priorExecutor.manualRequested?.phase === 'preheat'
      ? priorExecutor.manualRequested.expiresAt : override.expiresAt,
      phase: manualPause ? priorExecutor.manualRequested?.phase ?? this.applied.phase : this.applied.phase,
      parameters: Object.keys(h66.obligations ?? {}).length > 0,
      changed: Boolean(priorExecutor.manualRequested?.confirmed && priorExecutor.manualBaseline
        && priorExecutor.manualRequested.phase !== priorExecutor.manualBaseline.phase)
        || Object.keys(h66.obligations ?? {}).length > 0 };
    this.store.setState(`pending-plan:${input}`, this.pendingPlan);
    const onExecution = (execution, receipt = null) => {
      const at = receipt?.at ?? this.clock();
      const executorStatus = receipt?.executorStatus ?? this.executor.status?.();
      const floorMode = receipt?.floorMode ?? this.floorOverrideMode(at);
      if (execution.sent || execution.status === 'simulated'
        || ['mqtt', 'manual-hold'].includes(execution.status) && executorStatus?.acknowledgedAt != null
          && ['normal','preheat','reduction','recovery'].includes(execution.phase)) {
        const phase = ['normal','preheat','reduction','recovery'].includes(execution.phase) ? execution.phase : decision.phase;
        if (execution.restorationPending) return execution;
        if (phase === 'recovery') {
          const active = this.cycles.active();
          if (active && active.recoveryStartedAt == null) {
            active.recoveryStartedAt = execution.recoveryStartedAt ?? at;
            active.recoveryHoldUntil = execution.recoveryHoldUntil ?? decision.recoveryHoldUntil;
            active.executionSchedule ??= { ...active.plan.schedule };
            // A cancelled preheat has no reduction. Native release latency
            // belongs to the separate recovery clock, not a fabricated reduction.
            if (active.executionSchedule.reductionEnd > active.executionSchedule.reductionStart)
              active.executionSchedule.reductionEnd = active.recoveryStartedAt;
            active.executionSchedule.recoveryHoldUntil = active.recoveryHoldUntil;
            this.cycles.save(active);
          }
        }
        this.applied = { phase, at: execution.sent || execution.status === 'simulated' ? at : this.applied.at,
          roomBoostC: phase === 'preheat' ? execution.roomBoostC ?? decision.roomBoostC : 0, verified: Boolean(execution.actual?.verified) };
        this.store.setState(`applied:${input}`, this.applied);
        if (this.plant && decision.dhwr.requested) {
          this.store.setState(`dhwr:${input}`, { lastPulseAt: now }); this.recordDhwr(this.plant.state.pulseUntil,now);
        }
        else if (executorStatus?.requested?.commands.includes('circulation')
          && execution.pulseUntil > (this.store.getState(`dhwr:${input}`)?.pulseUntil ?? 0))
          {
            this.store.setState(`dhwr:${input}`, { lastPulseAt: executorStatus.requested.at, pulseUntil: execution.pulseUntil });
            this.recordDhwr(execution.pulseUntil,executorStatus.requested.at);
          }
        if (decision.plan && ['preheat','reduction'].includes(phase) && !this.cycles.active()
          && (this.checkpoint?.measurementEpochAt ?? null) === (checkpoint.measurementEpochAt ?? null)
          && JSON.stringify(this.checkpoint?.sensorEpochs ?? {}) === JSON.stringify(checkpoint.sensorEpochs ?? {})) {
          const effectiveAt=at;
          const plan = structuredClone(decision.plan);
          const assumption = continuationInput({ now: effectiveAt, observations: controlView, ...outlook,
            checkpoint, settings, config: planningConfig, thermalState: planningState, equipment }, plan,
            plan.executionSchedule ?? plan.schedule);
          plan.executionOwner = decision.owner;
          plan.initialState = { ...assumption.initialState,
            reserveC: this.fireplaceReserveOverride ?? assumption.initialState.reserveC, integral: equipment.integral };
          plan.intervals = assumption.intervals;
          plan.executionStartedAt=effectiveAt;
          plan.initialObservationAt=Number.isFinite(controlView.indoor?.observedAt) ? controlView.indoor.observedAt : null;
          plan.equipment=assumption.equipment;
          this.store.transaction(() => {
            this.pendingPlan = null;
            this.store.setState(`pending-plan:${input}`, null);
            const started = this.cycles.start(plan,{...cycleSample,timestamp:effectiveAt,windowStart:effectiveAt,windowEnd:effectiveAt,phase},effectiveAt,{executed:!this.plant});
            this.heatingExplorer.started(started);
          });
        }
        recordLearningContext(this.store,input,{phase,roomBoostC:this.applied.roomBoostC, floorOverrideMode: floorMode,
          dhwrActive: executorStatus.pulseUntil > at,
          treatmentKey: this.learningTreatmentKey(phase, phase === 'preheat'
            ? (floorMode === 'on' ? 'room-boost-floor-v1' : 'room-boost-v1') : phase === 'reduction' ? 'reduction-only-v1' : 'normal'),
          targetC:this.settings.comfort.targetC??this.checkpoint?.baselineC??null,
          regime:this.settings.occupancy.mode==='occupied'?'occupied':'away',
          episodeId:this.cycles.active()?.id ?? null},at,{config:this.control,seed:this.checkpoint});
        checkpoint=this.replayLearning(this.checkpoint);this.checkpoint=checkpoint;
        this.recordControllerPhase({ phase, expiresAt: execution.expiresAt ?? decision.expiresAt,
          verified: execution.actual?.verified, reasons: decision.reasons, at });
      }
      if (this.plant) this.store.setState('simulation:plant',this.plant.state);
      if (this.latestStatus?.now === now) {
        this.latestStatus.execution = execution;
        this.latestStatus.learning.episode = cycleStatus(this.cycles.active());
      }
      return execution;
    };
    const alreadyPending = this.dispatchPending;
    // Expiry/restoration can own the executor independently of dispatchPending.
    // Check its current lane at dispatch time, including after commit admission.
    const dispatch = () => alreadyPending || this.automationChangePending || this.executor.status().busy
      ? { status:'pending', sent:false, actual:null }
      : this.heatingTestBusy || h66.phase === 'test' && h66.lastTest?.expiresAt > now
      ? { status:'manual-test-in-progress', sent:false, actual:null }
      : (ownsTemporarySettings || ownsPausedSettings) && !holdManualSettings
        ? this.executor.restoreManual({ now, reason: 'manual-settings-ended-or-reset', decision, automationEnabled: this.automationEnabled('home') })
        : holdManualSettings ? this.executor.maintainPause(now, override)
          : (!this.automation.features.home.enabled || override) && !this.heatingExplorer.retains(decision.plan)
            && (priorExecutor.legacyOutstanding || ['preheat', 'reduction', 'recovery'].includes(priorExecutor.phase)
            || Object.keys(h66.obligations ?? {}).length || this.floorOverride?.status(now).outstanding
              && this.floorOverride?.status(now).mode !== 'manual')
            ? this.executor.restore({ now, reason: 'heating-paused', preserveManualDhwr: true })
            : this.executor.execute(decision,{automationEnabled:this.automationEnabled('home'),now,
              authorizeCycle:decision.plan?.userTrial?()=>this.heatingExplorer.authorizes(decision.plan):null});
    let execution;
    if (!alreadyPending && !this.plant && this.store.transactionDepth && (this.automationEnabled('home') || reviewedCycle || ownsTemporarySettings || ownsPausedSettings || holdManualSettings || override)) {
      // A failed outer tick cannot leave a detached physical command behind.
      execution = this.committedControl(dispatch);
    } else execution = dispatch();
    if (execution?.then) {
      // Rejection supplies no delivery receipt. A later publication failure
      // must preserve any delivery outcome already reported by the executor.
      let receivedSent = null;
      this.dispatchPending = execution.then(result => {
        receivedSent = typeof result.sent === 'boolean' ? result.sent : null;
        const at = this.clock(), receipt = { at, executorStatus: this.executor.status(), floorMode: this.floorOverrideMode(at) };
        return this.runWrite(() => {
          const previous = copyOwnedValue({ applied: this.applied, checkpoint: this.checkpoint,
            latestStatus: this.latestStatus, explorer: this.heatingExplorer.input });
          this.store.afterRollback(() => {
            this.applied = previous.applied; this.checkpoint = previous.checkpoint;
            this.latestStatus = previous.latestStatus; this.heatingExplorer.input = previous.explorer;
          });
          return onExecution(result, receipt);
        }, { priority: 'control' });
      }).catch(error => this.runWrite(() => {
        const code = heatingErrorCode(error?.code);
        const reason = code ? heatingErrorMessage(code) : 'The command or setting was not confirmed; restoration remains pending';
        this.store.event('control-execution-failed',{input,phase:decision.phase,...(code ? { code } : {}),reason},this.clock());
        // A failed or unconfirmed command does not revoke accepted intent.
        // Native restoration/readback owns reconciliation before the next attempt.
        if (this.latestStatus?.now === now) this.latestStatus.execution = { status:'failed', sent:receivedSent, actual:null,
          ...(code ? { code } : {}), reason: code ? reason : 'The command was not confirmed; retrying restoration' };
      }, { priority: 'control' })).catch(error => {
        this.store.writeHealth.failure(error);
      }).finally(() => {
        this.dispatchPending = null;
        try { this.onTemporaryChange?.(); } catch { /* A failed reschedule cannot detach the completed command promise. */ }
      });
      execution = { status:'pending', sent:false, actual:null };
    } else if (!this.dispatchPending) execution = onExecution(execution);
    // Heat-pump total power is reconstructed from committed equipment readings
    // and dated nominal assumptions. Auxiliary power remains a separate estimate.
    const persist = (signal,value,unit,raw,quality=['estimated']) => this.recorder.record({source:'controller-estimate',device:input,signal,value,unit,sourceTime:now,receivedAt:now,quality,raw});
    if (input !== 'offline') {
      if (sample.auxiliaryObserved) persist('auxiliary_power',sample.auxKw,'kW',{basis:sample.auxiliaryPowerBasis,
        nominalStage:sample.auxiliaryStage,ratedPowerKw:this.control.auxRatedKw,
        ...(this.control.auxStageKw != null ? { stageKw: [...this.control.auxStageKw] } : {}),route:sample.auxRoute,verified:true,usableForControl:true});
    }
    const metrics = this.cycles.metrics(checkpoint.baselineC);
    if (input !== 'offline') this.cycles.snapshot(metrics,now,checkpoint.model.trainedAt ?? 'prior-v1');
    this.store.event('decision',{input,automationEnabled:this.automationEnabled('home'),action:decision.action,phase:decision.phase,reasons:decision.reasons,
      commands:decision.commands,execution:execution.status},now);
    // Fitting archives stay in working learning/replay state. Sending their raw
    // sample bodies on every status poll grows past the dashboard response bound.
    const visibleCheckpoint = { ...checkpoint, samples:undefined, episodeArchive:undefined };
    const visiblePlan = decision.plan ? { ...decision.plan, schedule: cycleSchedule ?? decision.plan.schedule,
      originalSchedule: decision.plan.schedule, model:undefined, intervals:undefined,
      prediction:{...decision.plan.prediction,trajectory:undefined},referencePrediction:{...decision.plan.referencePrediction,trajectory:undefined} } : null;
    const episodeStatus = cycleStatus(this.cycles.active());
    const reportedTrialProgress = this.cycles.trialProgress(now, { samples: [...(checkpoint.samples ?? []), cycleSample] });
    this.latestStatus = { now,input,environment:this.environment(),automation:this.automationStatus(),
      runtimeTiming:this.runtimeTiming?.() ?? null, heatingScenario: this.heatingExplorer.publicTrial(),
      settings:this.settings,demoComfortTargetC:this.plant&&checkpoint.baselineC===null?21:null,observations,override,decision:{...decision,plan:visiblePlan},execution,
      heatingTests:this.heatingTests(),preheatValves:this.preheatValveStatus(now),h66,prices:outlook.prices,forecast:outlook.forecast,spot:outlook.spot??[],
      priceStatus:this.plant?'simulated':outlook.priceStatus,weatherStatus:this.plant?'simulated':outlook.weatherStatus,
      providers:this.providerStatus(),
      equipment:this.equipmentStatus(),equipmentTests:this.equipmentTestStatus(),equipmentControls:this.equipmentControlStatus(),dhwr:this.dhwrStatus(),
      contract:this.contract(),configuredPrices:this.config.priceSettings??null,
      recording:this.recorder.status(),fireplace:this.fireplaceStatus(),sensorChanges:this.sensorChangesStatus(),garage:this.garage.status(now),charging:this.charging.status(now),
      learning:{status:checkpoint.health.status,adaptive:visibleCheckpoint,metrics,episode:episodeStatus,
        readiness:learningReadiness(checkpoint,this.control,{...equipment,trialBudgetRemainingCents:planningBudget}),
        outcomes:this.cycles.outcomes(),
        trials: { ...reportedTrialProgress, blockingReason: reportedTrialProgress.blockingReason ?? (decision.plan?.trial ? null : decision.reasons[0]),
          opportunity: decision.plan?.trialOpportunity ?? null },
        parameters:this.control,background:this.store.getState('learning:health')},
      savings:{status:'estimated',explanation:'Completed-cycle differences use a modeled alternative. Daily chart timing benchmarks keep the observed energy fixed.'} };
    if (this.learningStartupPending) this.store.afterCommit(() => {
      this.learningStartupPending = false; this.learningStartupError = null;
    });
    return this.latestStatus;
  }
  continueHeating({ now, observations, outlook, checkpoint, settings, planningConfig, planningState, equipment, normal }) {
    let cycle = this.cycles.active();
    let schedule = cycle.executionSchedule ?? cycle.plan.schedule;
    // The committed recovery start owns an executed reduction's end. Reconcile
    // derived timing without changing forecasts, observations or recovery duties.
    if (Number.isFinite(cycle.recoveryStartedAt) && cycle.recoveryStartedAt <= now
      && cycle.recoveryStartedAt >= schedule.reductionStart && schedule.reductionEnd > schedule.reductionStart
      && schedule.reductionEnd !== cycle.recoveryStartedAt) {
      schedule = { ...schedule, reductionEnd: cycle.recoveryStartedAt };
      this.cycles.revise(schedule, now, 'recovery-start-established');
      cycle = this.cycles.active();
    }
    let phase = phaseAt(schedule, now), reasons = ['complete-cycle-in-progress'];
    const maximum = settings.occupancy.mode === 'away' ? planningConfig.maxAwayReductionHours : planningConfig.maxReductionHours;
    const end = schedule.reductionStart + maximum * 3_600_000;
    // A duration limit can shorten remaining treatment, never extend an ended
    // interval to the latest update time while its recovery is being assessed.
    if (now < schedule.reductionEnd && schedule.reductionEnd > end) {
      schedule = { ...schedule, reductionEnd: Math.max(now, end) };
      this.cycles.revise(schedule, now, 'configured-reduction-limit-changed');
      cycle = this.cycles.active();
      phase = phaseAt(schedule, now);
    }
    const args = continuationInput({ now, observations, ...outlook, checkpoint,
      settings, config: planningConfig, thermalState: planningState, equipment },
      { ...cycle.plan, fundedTrialAllowanceCents: cycle.trialBudget?.reservedCents,
        executionStartedAt: cycle.startedAt, continuation: cycle.continuation }, schedule);
    if (args.retained) reasons.push('continuing-with-retained-estimates');
    // Only complete observed updates replace the retained planning basis.
    if (args.freshComparison) {
      cycle.continuation = { at: now, intervals: args.intervals, initialState: args.initialState,
        observation: observations.indoor, equipment: args.equipment };
      this.cycles.save(cycle);
    }
    if (cycle.plan.trial && args.freshComparison) {
      const cost = trialCostExposure({ ...args, schedule, model: cycle.plan.model,
        config: cycle.modelConfig, costContext: this.cycles.trialExposureContext(now) });
      this.cycles.observeTrialExposure(cost.costExposureCents, now);
      if (!Number.isFinite(cost.costExposureCents)) {
        args.freshComparison = false;
        args.retained = true;
        reasons.push('continuing-with-retained-estimates');
      }
      args.approvedExtraCostCents = this.cycles.active()?.trialBudget?.reservedCents ?? null;
    }
    const limit = ['preheat', 'reduction'].includes(phase) ? deliveredHeatLimit(args, schedule) : null;
    const preheatHours = cycle.actual.preheatHours
      ?? Math.max(0, Math.min(now, cycle.plan.schedule.preheatEnd)
        - Math.max(cycle.startedAt, cycle.plan.schedule.preheatStart)) / 3_600_000;
    if (phase === 'preheat' && (limit?.hot || preheatHours >= planningConfig.maxPreheatHours)) {
      schedule = withoutFurtherPreheat(schedule, now);
      const reason = limit?.hot ? 'delivered-heat-upper-limit' : 'configured-preheat-limit-reached';
      this.cycles.revise(schedule, now, reason);
      phase = phaseAt(schedule, now); reasons = [reason];
    } else if (phase === 'reduction' && limit?.cold) {
      schedule = endTreatmentNow(schedule, now);
      this.cycles.revise(schedule, now, 'delivered-cooling-lower-limit');
      phase = 'recovery'; reasons = ['delivered-cooling-lower-limit'];
    }
    if (now < schedule.reductionEnd) {
      const comparison = this.heatingPlanning.continue(args, schedule, cycle.id, preheatHours);
      this.recordStopConfirmation(comparison, cycle.id, now);
      if (comparison) {
        if (comparison.end) {
          schedule = endTreatmentNow(schedule, now);
          this.cycles.revise(schedule, now, 'ending-cycle-costs-less', comparison);
          reasons = ['ending-cycle-costs-less'];
        } else if (JSON.stringify(schedule) !== JSON.stringify(comparison.schedule)) {
          const reason = rescheduleReason(schedule, comparison.schedule);
          schedule = comparison.schedule;
          this.cycles.revise(schedule, now, reason, comparison);
          reasons = [reason];
        }
        phase = phaseAt(schedule, now);
      }
    }
    return { ...normal(reasons[0]), phase, action: phase === 'reduction' ? 'reduction' : 'normal', reasons, plan: cycle.plan };
  }
  /** Adopt a better timing for a savings plan that has not started, or drop it
   * when current conditions no longer support any cycle. Returns a decision only
   * when the plan was dropped. */
  reviewPendingPlan(input, now, normal) {
    const pending = this.pendingPlan, previous = pending.executionSchedule ?? pending.schedule;
    const { executionSchedule, ...accepted } = pending;
    const review = this.heatingPlanning.review(input, { ...accepted, schedule: previous });
    if (review.outcome === 'keep') return undefined;
    if (review.outcome === 'withdraw') {
      this.pendingPlan = null;
      this.store.event('heating-plan-adjusted', { reason: 'planned-cycle-withdrawn', previous }, now);
      return normal(review.reason);
    }
    const replaced = review.outcome === 'replace';
    this.pendingPlan = { ...review.plan, executionOwner: replaced ? `plan:${review.plan.generatedAt}`
      : pending.executionOwner ?? `plan:${pending.generatedAt}` };
    if (replaced) this.store.event('heating-plan-adjusted', { reason: 'better-timing-found', previous, schedule: review.plan.schedule }, now);
    return undefined;
  }
  /** A cycle's recovery under the immediate-start policy is learned apart
   * from recoveries that waited for the native integral. */
  learningTreatmentKey(phase, fallback) {
    const cycle = this.cycles.active();
    if (!cycle) return fallback;
    const key = cycle.plan.schedule.treatmentKey ?? fallback;
    const start = this.executor.state?.recoveryStart;
    return phase === 'recovery' && start?.policy === true && start.owner === (cycle.plan.executionOwner ?? cycle.id)
      ? recoveryTreatmentKey(key, true) : key;
  }
  /** Records the first cheaper-stop verdict and any withdrawal; repeated
   * pending verdicts and continue verdicts are not separate events. */
  recordStopConfirmation(comparison, owner, now) {
    if (comparison?.stopPending && comparison.stopPending.since === comparison.stopPending.at)
      this.store.event('heating-stop-pending', { owner, confirmAfter: comparison.stopPending.confirmAfter,
        comparison: { continuedCostCents: comparison.continuedCostCents, stoppedCostCents: comparison.stoppedCostCents,
          continuedDiscomfortCents: comparison.continuedDiscomfortCents, stoppedDiscomfortCents: comparison.stoppedDiscomfortCents } }, now);
    if (comparison?.stopWithdrawn)
      this.store.event('heating-stop-withdrawn', { owner, since: comparison.stopWithdrawn.since }, now);
  }
  rebuildingStatus({ now, observations, outlook, h66, override, priorExecutor,
    ownsPausedSettings, ownsTemporarySettings, holdManualSettings }) {
    // A retained cycle is distinct from publication of the rebuilt model.
    // Its complete saved predictor may execute existing intent, never seed a
    // replacement learner or masquerade as the newly reconstructed model.
    let retained = null;
    const active = this.cycles.active(), plan = active?.plan ?? this.pendingPlan;
    const allowed = plan && this.canControl() && !holdManualSettings
      && (plan.userTrial ? this.heatingExplorer.retains(plan) : this.automation.features.home.enabled && !override);
    if (allowed) {
      const targetC = this.settings.comfort.targetC ?? plan.targetC;
      const checkpoint = { model: this.checkpoint?.model ?? plan.model, baselineC: targetC };
      const baseSettings = { ...this.settings, comfort: { ...this.settings.comfort, targetC } };
      const scoped = plan.userTrial ? applyExplorerOverrides({ settings: baseSettings, config: this.control }, {
        ...this.heatingExplorer.trial().limits, learningTrials: plan.config.learningTrials })
        : { settings: baseSettings, config: this.control };
      const { settings, config } = scoped;
      const equipment = controlObservations({ latest: this.latest, now, observations, outlook,
        checkpoint, phase: this.applied.phase, roomBoostC: this.applied.roomBoostC ?? 0,
        config: this.control, h66 }).equipment;
      const normal = reason => ({ action: 'normal', phase: 'normal', reasons: [reason], plan });
      retained = active ? this.continueHeating({ now, observations: { ...observations, indoor: observations.indoorControl ?? observations.indoor },
        outlook, checkpoint, settings, planningConfig: config,
        planningState: null, equipment, normal })
        : { ...normal('continuing-with-retained-estimates'), phase: phaseAt(plan.executionSchedule ?? plan.schedule, now) };
      if (!active) {
        const schedule = plan.executionSchedule ?? plan.schedule;
        const args = continuationInput({ now, observations: { indoor: observations.indoorControl ?? observations.indoor },
          ...outlook, checkpoint, settings, config, equipment }, plan, schedule);
        const planned = scheduledHeatingPhase(args, schedule);
        retained.phase = planned.phase;
        if (planned.reason) retained.reasons = [planned.reason];
      }
      retained.action = retained.phase === 'reduction' ? 'reduction' : 'normal';
      const schedule = this.cycles.active()?.executionSchedule ?? plan.executionSchedule ?? plan.schedule;
      retained.owner = plan.executionOwner ?? active?.id ?? `plan:${plan.generatedAt}`;
      const priorRecovery = priorExecutor.recoveryOwner === retained.owner ? priorExecutor : null;
      if (retained.phase === 'recovery') Object.assign(retained, recoveryPolicy({ now,
        reductionEnd: active?.recoveryStartedAt ?? schedule.reductionEnd,
        holdUntil: active?.recoveryHoldUntil ?? priorRecovery?.recoveryHoldUntil,
        indoorC: observations.indoorControl?.value, targetC,
        equipment, config,
        retainedCompressorOnly: priorRecovery?.recoveryAuxReleasedAt == null,
        fallbackAt: active?.recoveryFallbackAt ?? priorRecovery?.recoveryAuxReleasedAt ?? null }));
      retained.expiresAt = retained.phase === 'preheat' ? schedule.preheatEnd
        : retained.phase === 'reduction' ? schedule.reductionEnd
          : retained.recoveryHoldActive ? retained.recoveryHoldUntil : now + 1_800_000;
      retained.roomSettingC = retained.phase === 'preheat' ? schedule.roomSettingC : null;
      retained.roomBoostC = retained.phase === 'preheat' ? schedule.roomBoostC : 0;
      retained.floorOverride = retained.phase === 'preheat' && schedule.floorOverride === true;
      if (retained.phase === 'preheat') retained.preheatOwner = preheatLeaseOwner(retained.owner, schedule);
      retained.commands = retained.phase === 'reduction' ? ['reduction'] : ['normal'];
      if (equipment.alarmActive || equipment.operatingMode !== null && ![1, 2].includes(equipment.operatingMode)
        || equipment.externalChangeRevision > (plan.equipment?.externalChangeRevision ?? 0)) retained = null;
      if (retained && !this.dispatchPending && !this.executor.status().busy && !this.heatingTestBusy) {
        const decision = retained;
        this.dispatchPending = Promise.resolve(this.committedControl(() => this.executor.execute(decision, {
          now: this.clock(), automationEnabled: this.automationEnabled('home'),
          authorizeCycle: plan.userTrial ? () => this.heatingExplorer.authorizes(plan) : null,
        }))).then(result => this.runWrite(() => {
          const at = this.clock();
          if (result.restorationPending || !['preheat', 'reduction', 'recovery', 'normal'].includes(result.phase)) return;
          this.applied = { phase: result.phase, at, roomBoostC: result.phase === 'preheat' ? decision.roomBoostC : 0, verified: false };
          this.store.setState(`applied:${this.config.input}`, this.applied);
          if (!this.cycles.active() && ['preheat', 'reduction'].includes(result.phase)) {
            const accepted = plan;
            if (accepted) {
              const args = continuationInput({ now: at, observations: { indoor: observations.indoorControl ?? observations.indoor },
                ...outlook, checkpoint, settings, equipment }, accepted);
              const started = this.cycles.start({ ...accepted, executionOwner: decision.owner, initialState: args.initialState },
                { timestamp: at, phase: result.phase, indoorC: null }, at, { executed: !this.plant });
              started.assessmentUnavailableReason = 'model-rebuilding-during-execution'; this.cycles.save(started);
              this.pendingPlan = null; this.store.setState(`pending-plan:${this.config.input}`, null);
              this.heatingExplorer.started(started);
            }
          }
          const cycle = this.cycles.active();
          if (cycle && result.phase === 'recovery' && cycle.recoveryStartedAt == null) {
            cycle.recoveryStartedAt = result.recoveryStartedAt ?? at;
            cycle.recoveryHoldUntil = result.recoveryHoldUntil ?? decision.recoveryHoldUntil;
            this.cycles.save(cycle);
          }
          recordLearningContext(this.store, this.config.input, { phase: result.phase,
            roomBoostC: this.applied.roomBoostC, floorOverrideMode: this.floorOverrideMode(at),
            dhwrActive: this.executor.status().pulseUntil > at,
            treatmentKey: cycle?.plan.schedule.treatmentKey ?? 'normal',
            targetC, regime: settings.occupancy.mode,
            episodeId: cycle?.id ?? null }, at, { config: this.control, seed: this.checkpoint ?? null });
          this.recordControllerPhase({ phase: result.phase, expiresAt: result.expiresAt ?? decision.expiresAt,
            verified: result.actual?.verified, reasons: ['continuing-during-model-rebuild'], at });
        }, { priority: 'control' })).catch(() => this.runWrite(() => {
          this.store.event('control-execution-failed', { input: this.config.input, phase: decision.phase,
            reason: 'Execution is unconfirmed; accepted intent and restoration are retained.' }, this.clock());
        }, { priority: 'control' })).finally(() => { this.dispatchPending = null; });
      }
    }
    if (!retained && !this.dispatchPending && !this.heatingTestBusy && h66.phase !== 'test') {
      const obligations = priorExecutor.restorationPending || priorExecutor.legacyOutstanding
        || ['preheat', 'reduction', 'recovery'].includes(priorExecutor.phase)
        || Object.keys(h66.obligations ?? {}).length || this.floorOverride?.status(now).outstanding
        || priorExecutor.dhwrOutstanding && priorExecutor.pulseUntil <= now;
      const dispatch = () => (ownsTemporarySettings || ownsPausedSettings) && !holdManualSettings
        ? this.executor.restoreManual({ now: this.clock(), reason: 'manual-settings-ended-or-reset' })
        : holdManualSettings ? this.executor.maintainPause(this.clock(), this.automation.features.home.pause)
          : obligations ? this.executor.restore({ now: this.clock(), reason: 'model-rebuilding', preserveManualDhwr: true }) : null;
      if (ownsTemporarySettings || ownsPausedSettings || holdManualSettings || obligations) {
        this.dispatchPending = this.committedControl(dispatch)
          .catch(() => this.runWrite(() => this.store.event('restoration-pending', { reason: 'model-rebuilding' }, this.clock()), { priority: 'control' }))
          .catch(error => this.store.writeHealth.failure(error))
          .finally(() => {
            this.dispatchPending = null;
            try { this.onTemporaryChange?.(); } catch { /* The native duty remains recorded independently. */ }
          });
      }
    }
    const status = this.learningStartupError ? 'reconstruction-failed' : 'rebuilding';
    const reason = retained
      ? 'The heating model is rebuilding. The accepted cycle continues from its saved planning basis; new plans wait for the complete model.'
      : 'The heating model is rebuilding from recorded inputs. New automatic heat optimization waits for the complete model.';
    this.latestStatus = { now, input: this.config.input, environment: this.environment(),
      runtimeTiming: this.runtimeTiming?.() ?? null, automation: this.automationStatus(), settings: this.settings,
      heatingScenario: this.heatingExplorer.publicTrial(), observations, override, demoComfortTargetC: null,
      decision: retained ? { ...retained, plan: { ...plan, model: undefined, intervals: undefined,
        prediction: undefined, referencePrediction: undefined } }
        : { action: 'normal', phase: 'normal', reasons: ['model-rebuilding'], plan: null },
      execution: { status: this.dispatchPending ? 'pending' : 'model-rebuilding', sent: false, actual: null },
      heatingTests: this.heatingTests(), preheatValves: this.preheatValveStatus(now), h66,
      prices: outlook.prices, forecast: outlook.forecast, spot: outlook.spot ?? [],
      priceStatus: outlook.priceStatus, weatherStatus: outlook.weatherStatus, providers: this.providerStatus(),
      equipment: this.equipmentStatus(), equipmentTests: this.equipmentTestStatus(), equipmentControls: this.equipmentControlStatus(), dhwr: this.dhwrStatus(),
      contract: this.contract(), configuredPrices: this.config.priceSettings ?? null,
      recording: this.recorder.status(), fireplace: this.fireplaceStatus(), sensorChanges: this.sensorChangesStatus(),
      garage: this.garage.status(now), charging: this.charging.status(now),
      learning: { status, reconstruction: { status, reason }, adaptive: null,
        metrics: this.cycles.metrics(null), episode: cycleStatus(this.cycles.active()), readiness: { ready: false, reasons: ['model-rebuilding'] },
        outcomes: this.cycles.outcomes(), parameters: this.control, background: this.store.getState('learning:health') },
      savings: { status: 'unavailable', explanation: reason } };
    return this.latestStatus;
  }
  recordingSourceStatus(now = this.clock()) {
    const recording = outdoorStandbyStatus(this.recorder.sourceStatus(now), this.store.getState('providers:health')?.outdoor, now);
    return caravanSourceTimeWaitStatus(caravanColdDeferredStatus(recording, this.equipment?.coldDeferredRecording?.(now)),
      this.equipment?.sourceTimeWaitRecording?.(now));
  }
  async initializeCommittedStatus({ signal, isCurrent = () => true } = {}) {
    const current = () => !this.suspended && this.canControl() && isCurrent();
    let retry;
    do {
      // Provider startup can invalidate the earlier view. Rebuild it without
      // holding the writer, then reserve only the complete publication boundary.
      if (this.workerLearning() && !this.latestStatus) await this.update({ isCurrent: current });
      retry = false;
      await this.store.runWrite(() => {
        // A queued source recovery can also invalidate the view between the
        // computation and this turn. Keep startup private and take a fresh view.
        if (this.workerLearning() && !this.latestStatus) { retry = true; return; }
        const view = copyOwnedValue(this.status());
        // A complete initial view belongs to the committed boundary, even when
        // another source invalidates the live view before startup returns.
        this.store.afterCommit(() => { if (current()) this.committedStatus = view; });
      }, { signal, isCurrent: current });
    } while (retry);
  }
  status() {
    // Callback RAM is provisional until the reserved writer commits. Keep the
    // last complete public view and its original evidence dates during that gap.
    // Refresh only when a viewer requested it, not after every telemetry write.
    if (this.store.writePending && !this.store.transactionDepth) {
      if (!this.statusSettlement) this.statusSettlement = this.store.onWriteSettled(() => {
        this.statusSettlement(); this.statusSettlement = null;
        if (!this.suspended) { try { this.status(); } catch { /* First complete tick is still pending. */ } }
      });
      if (!this.committedStatus) throw Object.assign(new Error('Waiting for the first controller update to commit.'), { statusCode: 503 });
      const result = copyOwnedValue(this.committedStatus), now = this.clock();
      // Doors are witnessed live independently of recording. Expose only those
      // rows over the committed view; other equipment can still be provisional.
      const liveEquipment = this.equipment?.status(now);
      const doors = new Map((liveEquipment?.devices ?? []).filter(device => device.kind === 'door').map(device => [device.id, device]));
      if (result.equipment?.devices && doors.size) {
        result.equipment.devices = result.equipment.devices.map(device => doors.get(device.id) ?? device);
        result.equipment.doorRevision = liveEquipment.doorRevision;
      }
      return { ...result, now, storagePending: true, runtimeTiming: this.runtimeTiming?.() ?? null };
    }
    const checkTime = this.clock();
    if (!this.latestStatus || Number.isFinite(this.latestStatus.override?.expiresAt) && this.latestStatus.override.expiresAt <= checkTime
      || this.settings.occupancy.mode === 'away' && Date.parse(this.settings.occupancy.returnAt) <= checkTime) {
      if (this.store.transactionDepth) this.tick();
      else {
        if (!this.statusRefreshPending) {
          this.statusRefreshPending = true;
          this.statusRefresh = (this.workerLearning() ? this.update() : this.runWrite(() => {
            try { return this.tick(); } finally { this.statusRefreshPending = false; }
          })).catch(error => { this.store.writeHealth.failure(error); })
            .finally(() => { this.statusRefreshPending = false; });
        }
        if (!this.latestStatus && !this.committedStatus) throw Object.assign(new Error('Waiting for the first controller update to commit.'), { statusCode: 503 });
      }
    }
    // Charging is refreshed below; never traverse the superseded large view.
    const complete = this.latestStatus ?? this.committedStatus;
    if (!complete) throw Object.assign(new Error('Waiting for the first controller update to commit.'), { statusCode: 503 });
    const result = copyOwnedValue(statusWithoutCharging(complete));
    if (this.learningCheckpointCache) result.learning.checkpointCache = this.learningCheckpointCache.status();
    const now = this.clock();
    result.now = now;
    const recordingSources = this.recordingSourceStatus(now);
    const recordedParameters = new Map([...result.recording.parameters,...result.recording.exactParameters]
      .map(row=>[row.streamId,row]));
    // New detail rows await their first real statistics snapshot. Independent
    // recording health already includes every currently observed source.
    result.recording = {...result.recording,...Object.fromEntries(Object.entries(recordingSources)
      .map(([key,rows])=>[key,rows.filter(row=>recordedParameters.has(row.streamId))
        .map(row=>({...recordedParameters.get(row.streamId),...row}))]))};
    result.automation = this.automationStatus();
    result.settings = copyOwnedValue(this.settings);
    result.override = structuredClone(this.automation.features.home.pause);
    result.runtimeTiming = this.runtimeTiming?.() ?? null;
    result.heatingScenario = this.heatingExplorer.publicTrial();
    result.heatingTests = this.heatingTests();
    result.preheatValves = this.preheatValveStatus();
    result.equipment = this.equipmentStatus();
    result.equipmentTests = this.equipmentTestStatus();
    result.equipmentControls = this.equipmentControlStatus();
    result.dhwr = this.dhwrStatus();
    result.fireplace = this.fireplaceStatus();
    result.sensorChanges = this.sensorChangesStatus();
    result.garage = this.garage.status(now);
    result.charging = this.charging.status(now);
    if (this.h66Status) result.h66 = this.h66Status();
    const executor = this.executor.status(), native = result.h66 ?? {}, override = result.override;
    const manual = executor.manualRequested;
    if (!this.plant) result.observations.actual = this.heatingActual(now, native);
    const holding = manualHeatingHeld(executor, native, override, now);
    if (holding) result.decision.manualHold = { until: manual?.phase === 'preheat' ? manual.expiresAt : override.expiresAt, phase: manual?.phase ?? this.applied.phase,
      parameters: Object.keys(native.obligations ?? {}).length > 0,
      changed: Boolean(manual?.confirmed && executor.manualBaseline && manual.phase !== executor.manualBaseline.phase)
        || Object.keys(native.obligations ?? {}).length > 0 };
    else delete result.decision.manualHold;
    result.providers = this.providerStatus();
    this.temperatureObservations(result.observations, now);
    if (!this.plant) {
      const outlook = assembleOutlook(this.store.getState('provider:market'), this.store.getState('provider:weather'), this.contract(), now);
      Object.assign(result, outlook);
    }
    if (!this.store.transactionDepth && !this.store.writePending) this.committedStatus = copyOwnedValue(result);
    return result;
  }
}
