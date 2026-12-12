import { H66_MAX_AGE_MS } from './reading-freshness.js';
import { instantMs } from './prices.js';

/** A configured AUX stage table: the measured electrical power of H66 stages 1–3,
 * non-decreasing and within the heater rating. */
export function validAuxiliaryStages(stages, ratedKw) {
  return Array.isArray(stages) && stages.length === 3 && Number.isFinite(ratedKw) && ratedKw > 0
    && stages.every((kw, index) => Number.isFinite(kw) && kw > 0 && kw <= ratedKw && (index === 0 || kw >= stages[index - 1]));
}
/** Electrical power of each AUX stage: the configured table, otherwise nominal
 * thirds of the heater rating. Invalid inputs never assume capacity. */
export function auxiliaryStagesKw(ratedKw = 9, stageKw = null) {
  if (!Number.isFinite(ratedKw) || ratedKw <= 0) return null;
  if (stageKw == null) return [1, 2, 3].map(stage => stage / 3 * ratedKw);
  return validAuxiliaryStages(stageKw, ratedKw) ? [...stageKw] : null;
}
/** Effective AUX electrical capacity: the power of the highest stage. */
export function auxiliaryCapacityKw(ratedKw = 9, stageKw = null) {
  return auxiliaryStagesKw(ratedKw, stageKw)?.[2] ?? null;
}
/** H66 3104 is a combined output percentage whose thirds are the heater stages.
 * Stage power comes from the stage table; other percentages interpolate between
 * stages and stay explicitly proportional estimates. */
export function auxiliaryPowerFromOutput(percent, ratedKw = 9, stageKw = null) {
  const stages = auxiliaryStagesKw(ratedKw, stageKw);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100 || stages === null) return null;
  const points = [0, ...stages], position = percent / (100 / 3);
  const nearest = Math.round(position);
  const stage = Math.abs(percent - nearest * 100 / 3) <= 2 ? nearest : null;
  const lower = Math.min(2, Math.floor(position));
  const kw = stage !== null ? points[stage] : points[lower] + (points[lower + 1] - points[lower]) * (position - lower);
  return { kw, stage, basis: stage === null ? 'proportional-output-estimate' : stageKw == null ? 'nominal-three-stage' : 'configured-stage-power' };
}

// MQTT uses engineering units; Modbus's fixed-point encoding is a different protocol.
export const H66_DOCUMENTATION = Object.freeze({
  mqtt: 'https://husdata.se/docs/h60-manual/home-assistant-integration/mqtt-specification/',
  controller: 'https://online.husdata.se/h-docs/C60.pdf',
  controllerRevision: '2025-10-03', inspectedAt: '2026-09-06',
  limitation: 'Documented C60 MQTT engineering units; installed hardware and firmware are not independently verified. Plain MQTT publication time is receipt time, not a sensor measurement timestamp.',
});

export const H66_REGISTERS = Object.freeze(Object.fromEntries([
  ['0001', 'return_temperature', '°C'], ['0002', 'supply_temperature', '°C'],
  ['0005', 'brine_in_temperature', '°C'], ['0006', 'brine_out_temperature', '°C'],
  ['0007', 'outdoor_temperature', '°C'],
  ['0009', 'dhw_temperature', '°C'], ['0107', 'heating_setpoint', '°C'],
  ['8105', 'integral', 'degree-minutes'], ['3104', 'auxiliary_output', '%'],
  ['6C60', 'compressor_hours', 'h'], ['6C63', 'auxiliary_3kw_hours', 'h'],
  ['6C66', 'auxiliary_6kw_hours', 'h'], ['6C64', 'dhw_hours', 'h'],
  ['1A01', 'compressor_active', 'state'],
  ['1A06', 'heating_pump_active', 'state'], ['1A07', 'dhw_routing', 'state'],
  ['3109', 'heating_pump_speed', '%'], ['3110', 'brine_pump_speed', '%'],
  ['0203', 'room_setting', '°C'], ['0208', 'dhw_stop_setting', '°C'],
  ['0212', 'dhw_start_setting', '°C'], ['2201', 'operating_mode', 'state'],
  ['2204', 'room_influence', 'factor'], ['0205', 'heating_curve', '°C'],
  ['0206', 'maximum_supply_setting', '°C'], ['0211', 'heat_stop_setting', '°C'],
  ['0233', 'tariff_reduction_setting', '°C'],
  ['1A20', 'alarm_active', 'state'], ['2A91', 'alarm_code', 'code'],
].map(([index, signal, unit]) => [index, Object.freeze({ index, signal, unit })])));

/** Read-only decoder: no MQTT connection, subscription side effects, or command encoding. */
export function createH66Decoder({ deviceId, verifiedRegisters = {}, maxAgeMs = H66_MAX_AGE_MS,
  mqttScaleByRegister = {}, maxDuplicates = 512, duplicateWindowMs = 300_000 } = {}) {
  if (typeof deviceId !== 'string' || !deviceId || /[\/# +\u0000]/.test(deviceId)) throw new TypeError('Exact MQTT device identifier required');
  for (const [label, value] of Object.entries({ maxAgeMs, maxDuplicates, duplicateWindowMs })) {
    if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${label} must be positive`);
  }
  // Transport configuration may be stricter, but cannot extend the recorded
  // source-validity contract used by charts and the learner.
  maxAgeMs = Math.min(maxAgeMs, H66_MAX_AGE_MS);
  if (!Number.isInteger(maxDuplicates)) throw new TypeError('maxDuplicates must be an integer');
  const verification = new Map(Object.keys(H66_REGISTERS).map(index => [index,
    { scale: 1, offset: 0, evidence: 'documented-C60-MQTT-engineering-units', installed: false }]));
  for (const [index, scale] of Object.entries(mqttScaleByRegister)) {
    if (!H66_REGISTERS[index] || !Number.isFinite(scale) || scale === 0) throw new TypeError(`Invalid MQTT scale for ${index}`);
    verification.set(index, { scale, offset: 0, evidence: 'configured-MQTT-scale', installed: false });
  }
  for (const [index, config] of Object.entries(verifiedRegisters)) {
    if (!H66_REGISTERS[index] || !config || !Number.isFinite(config.scale) || config.scale === 0 ||
      !Number.isFinite(config.offset ?? 0) || typeof config.evidence !== 'string' || !config.evidence.trim()) {
      throw new TypeError(`Invalid installed-device verification for ${index}`);
    }
    verification.set(index, { ...config, offset: config.offset ?? 0, installed: true });
  }
  const seen = new Map();
  function decode(message) {
    const { topic, payload, receivedAt, sourceAt = null, retained = false, dup = false, messageId = null } = message;
    if (typeof topic !== 'string' || !topic.startsWith(`${deviceId}/HP/`)) return null;
    const index = topic.slice(deviceId.length + 4);
    if (!/^[0-9A-Fa-f]{4}$/.test(index)) return null; // Excludes SET, CMD and status subtopics.
    if (index.toUpperCase() === '0008') return null; // This installation has no H66 indoor sensor.
    const register = H66_REGISTERS[index.toUpperCase()];
    const received = instantMs(receivedAt), source = sourceAt == null ? null : instantMs(sourceAt);
    const raw = Buffer.isBuffer(payload) ? payload.toString('utf8') : typeof payload === 'string' ? payload : '';
    const issues = [];
    if (!register) issues.push('unknown-register');
    if (raw.length > 512 || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw.trim())) issues.push('invalid-payload');
    const rawNumeric = issues.includes('invalid-payload') ? null : Number(raw.trim());
    if (rawNumeric !== null && !Number.isFinite(rawNumeric)) issues.push('invalid-payload');
    const config = verification.get(index.toUpperCase());
    if (!config) issues.push('unverified-scaling');
    if (retained) issues.push('retained');
    let freshness = 'unknown';
    if (source == null) freshness = retained ? 'unknown' : 'fresh';
    else if (source > received) { freshness = 'invalid'; issues.push('future-source-time'); }
    else if (received - source > maxAgeMs) { freshness = 'stale'; issues.push('stale'); }
    else freshness = 'fresh';
    for (const [key, entry] of seen) if (received - entry.received > duplicateWindowMs) seen.delete(key);
    // Identical ordinary readings are legitimate. Only source identity or MQTT DUP identifies repeats.
    const key = source != null ? `${topic}\u0000${source}\u0000${raw.slice(0, 512)}` :
      messageId != null ? `${topic}\u0000mqtt:${messageId}\u0000${raw.slice(0, 512)}` : null;
    const previous = key == null ? null : seen.get(key);
    const duplicate = Boolean(previous && (source != null || dup));
    if (duplicate) issues.push('duplicate');
    if (key !== null) {
      seen.delete(key); seen.set(key, { received });
      while (seen.size > maxDuplicates) seen.delete(seen.keys().next().value);
    }
    let value = config && !issues.includes('invalid-payload') ? rawNumeric * config.scale + config.offset : null;
    if (value != null && (!Number.isFinite(value) || !validRange(register, value))) {
      issues.push('invalid-value'); value = null;
    }
    return { deviceId, source: 'husdata-h66', register: index.toUpperCase(),
      signal: register?.signal ?? 'unknown', unit: register?.unit ?? null,
      value, raw: raw.slice(0, 512), rawNumeric: Number.isFinite(rawNumeric) ? rawNumeric : null,
      receivedAt: received, sourceAt: source,
      observedAt: source ?? received, timeBasis: source == null ? 'mqtt-received' : 'source-measured',
      sensorMeasuredAt: source, cached: Boolean(retained), retained: Boolean(retained), duplicate,
      freshness, quality: value != null && freshness === 'fresh' && !duplicate && !retained ? 'good' : 'uncertain',
      issues, verification: config?.evidence ?? null, installationVerified: config?.installed === true,
      provenance: H66_DOCUMENTATION.controller,
      usableForControl: value != null && freshness === 'fresh' && !duplicate && !retained };
  }
  return Object.freeze({ decode, subscriptionTopic: `${deviceId}/HP/+`,
    checkpoint() { return [...seen]; },
    restore(checkpoint) { seen.clear(); for (const [key, entry] of checkpoint.slice(-maxDuplicates)) seen.set(key, entry); },
    get duplicateCacheSize() { return seen.size; } });
}

function validRange(register, value) {
  if (!register) return false;
  if (register.unit === 'h') return value >= 0;
  if (register.unit === '%') return value >= 0 && value <= 100;
  if (register.unit === 'state') return Number.isInteger(value) && value >= 0 && value <= (register.index === '2201' ? 4 : 1);
  if (register.unit === '°C') return value >= -80 && value <= 160;
  if (register.unit === 'degree-minutes') return value >= -10000 && value <= 10000;
  if (register.unit === 'code') return Number.isInteger(value) && value >= 0;
  return true;
}
