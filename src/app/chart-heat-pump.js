import { H66_MAX_AGE_MS } from '../domain/reading-freshness.js';
import { auxiliaryPowerFromOutput, validAuxiliaryStages } from '../domain/telemetry.js';
import { selectedCoverageSpan } from '../storage/coverage-history.js';

export const HEAT_PUMP_CONFIG_EVENT = 'heat-pump-power-config';
export const HEAT_PUMP_POWER_CORRECTION_EVENT = 'heat-pump-power-correction';
const AGE = H66_MAX_AGE_MS, HOUR = 3_600_000;
const SIGNALS = ['compressor_active', 'auxiliary_output'];
const CONFIG_KEYS = ['heatPumpCompressorKw', 'circulationKw', 'auxRatedKw'];
const parse = (text, fallback) => { try { return JSON.parse(text); } catch { return fallback; } };

function powerConfiguration(value) {
  if (value?.version !== 1 || CONFIG_KEYS.some(key => !Number.isFinite(value[key]) || value[key] < 0)
    || value.heatPumpCompressorKw <= 0 || value.auxRatedKw <= 0
    || Object.hasOwn(value, 'auxStageKw') && !validAuxiliaryStages(value.auxStageKw, value.auxRatedKw)) return null;
  return value;
}

/** Nominal assumptions are historical data, rather than today's settings applied
 * to old readings. One immutable event per change; the small state is only a
 * restart-safe deduplication marker. No model estimate is captured here. */
export function recordHeatPumpConfiguration(store, input, config, at) {
  if (input === 'offline') return;
  // A measured AUX stage table is recorded only when configured, so nominal
  // installations keep their existing assumption records.
  const value = { input, version: 1, ...Object.fromEntries(CONFIG_KEYS.map(key => [key, config[key]])),
    ...(config.auxStageKw != null ? { auxStageKw: [...config.auxStageKw] } : {}) };
  if (!powerConfiguration(value)) throw new TypeError('Invalid historical heat-pump power assumptions');
  const key = `heat-pump-power-config:${input === 'simulated' ? 'simulated' : 'physical'}`;
  if (JSON.stringify(store.getState(key)) === JSON.stringify(value)) return;
  store.transaction(() => {
    store.event(HEAT_PUMP_CONFIG_EVENT, value, at);
    store.setState(key, value);
  });
}

const CORRECTION_KEYS = ['version', 'scope', 'from', 'to', 'auxStageKw', 'reason'];
const correctionScope = input => input === 'simulated' ? 'simulated' : 'physical';

/** A dated correction of the AUX stage power assumed for a past interval, for
 * example a heater element later found disconnected. `auxStageKw: null` restores
 * nominal thirds of the recorded rating. It supersedes the recorded assumption in
 * charts and energy reconstruction only: recorded assumptions, estimates and
 * learning journal entries stay unchanged, and a later correction supersedes it. */
export function validPowerCorrection(value) {
  const stages = value?.auxStageKw;
  return value?.version === 1 && ['physical', 'simulated'].includes(value.scope)
    && Number.isSafeInteger(value.from) && Number.isSafeInteger(value.to) && value.from < value.to
    && (stages === null || Array.isArray(stages) && stages.length === 3
      && stages.every((kw, index) => Number.isFinite(kw) && kw > 0 && kw <= 20 && (index === 0 || kw >= stages[index - 1])))
    && typeof value.reason === 'string' && value.reason.trim().length >= 3 && value.reason.length <= 500
    && Object.keys(value).length === CORRECTION_KEYS.length && CORRECTION_KEYS.every(key => Object.hasOwn(value, key));
}

/** Records one past-interval correction; the interval must already have ended. */
export function recordHeatPumpPowerCorrection(store, input, { from, to, auxStageKw, reason } = {}, at) {
  const value = { version: 1, scope: correctionScope(input), from, to,
    auxStageKw: Array.isArray(auxStageKw) ? [...auxStageKw] : auxStageKw === null ? null : undefined,
    reason: typeof reason === 'string' ? reason.trim() : reason };
  if (input === 'offline' || !validPowerCorrection(value) || !Number.isFinite(at) || to > at)
    throw new TypeError('Invalid heat-pump power correction');
  return { id: store.event(HEAT_PUMP_POWER_CORRECTION_EVENT, value, at), ...value };
}

/** Corrections overlapping a range, oldest first; a later one supersedes it. */
export function powerCorrections(db, from, to, input) {
  return db.prepare(`SELECT id,payload FROM active_events AS events WHERE type=?
    AND json_extract(payload,'$.scope')=? AND json_extract(payload,'$.from')<? AND json_extract(payload,'$.to')>? ORDER BY id`)
    .all(HEAT_PUMP_POWER_CORRECTION_EVENT, correctionScope(input), to, from)
    .map(row => ({ id: row.id, value: parse(row.payload, null) })).filter(row => validPowerCorrection(row.value))
    .map(row => ({ id: row.id, ...row.value }));
}

/** The correction in force at a time: the newest one covering it. */
export function powerCorrectionAt(corrections, time) {
  let found = null;
  for (const correction of corrections) if (correction.from <= time && time < correction.to) found = correction;
  return found;
}

/** The AUX stage table for an interval: a correction replaces the recorded one. */
export function correctedStageKw(config, correction) {
  return correction ? correction.auxStageKw : config?.auxStageKw ?? null;
}

/** Auxiliary power under the corrections in force. Recorded controller
 * estimates are change-only, so a stage change that kept the old estimate has no
 * row of its own; inside a corrected interval the line is therefore rebuilt from
 * the original verified H66 output readings, the corrected stage table and the
 * rating recorded with the dated power assumptions. Outside every correction the
 * recorded estimates are read unchanged. */
export function auxiliaryPowerCorrection(db, input, corrections) {
  if (!corrections.length) return null;
  const scope = input === 'simulated' ? "json_extract(payload,'$.input')='simulated'"
    : "json_extract(payload,'$.input') IN ('mqtt','providers')";
  const configuration = db.prepare(`SELECT payload FROM active_events AS events WHERE type=? AND at<=? AND ${scope}
    ORDER BY at DESC,id DESC LIMIT 1`);
  const ratings = new Map();
  const rating = time => {
    if (!ratings.has(time)) ratings.set(time, powerConfiguration(parse(configuration.get(HEAT_PUMP_CONFIG_EVENT, time)?.payload, null))?.auxRatedKw ?? null);
    return ratings.get(time);
  };
  return {
    corrections,
    at: time => powerCorrectionAt(corrections, time),
    /** A recorded estimate that a correction replaces is omitted, not redrawn. */
    replaces: row => row.signal === 'auxiliary_power' && row.source === 'controller-estimate'
      && powerCorrectionAt(corrections, row.source_time) !== null,
    /** Corrected kW for an H66 output reading; undefined outside corrections and
     * null for an unverified reading or an unknown recorded rating. */
    fromOutput(time, percent, verified) {
      const correction = powerCorrectionAt(corrections, time);
      if (!correction) return undefined;
      const rated = rating(time);
      return verified && rated ? auxiliaryPowerFromOutput(percent, rated, correction.auxStageKw)?.kw ?? null : null;
    },
    boundaries: (from, to) => [...correctionBoundaries(corrections, from, to)].map(row => row.at),
  };
}

function* correctionBoundaries(corrections, from, to) {
  for (const at of [...new Set(corrections.flatMap(row => [row.from, row.to]))].sort((a, b) => a - b))
    if (at > from && at < to) yield { at, correctionBoundary: true };
}

function* configurations(db, from, to, input) {
  const scope = input === 'simulated' ? "json_extract(payload,'$.input')='simulated'"
    : "json_extract(payload,'$.input') IN ('mqtt','providers')";
  const previous = db.prepare(`SELECT id,at,payload FROM active_events AS events WHERE type=? AND at<=? AND ${scope}
    ORDER BY at DESC,id DESC LIMIT 1`).get(HEAT_PUMP_CONFIG_EVENT, from);
  if (previous) yield { at: from, config: powerConfiguration(parse(previous.payload, null)), configId: previous.id };
  for (const row of db.prepare(`SELECT id,at,payload FROM active_events AS events WHERE type=? AND at>? AND at<? AND ${scope}
    ORDER BY at,id`).iterate(HEAT_PUMP_CONFIG_EVENT, from, to))
    yield { at: row.at, config: powerConfiguration(parse(row.payload, null)), configId: row.id };
}

function reading(row, at, until, status = 'fresh') {
  const raw = parse(row.raw, {}), flags = parse(row.quality, ['missing']);
  const trusted = row.source === 'simulation' || row.source === 'husdata-h66'
    && raw?.verified && raw?.usableForControl === true && raw?.retained !== true && raw?.cached !== true;
  const valid = trusted && status === 'fresh' && !raw?.acquisitionOnly && !raw?.auditOnly
    && Array.isArray(flags) && flags.every(flag => ['good', 'simulated'].includes(flag))
    && Number.isFinite(row.value) && Number.isFinite(until) && until > at
    && (row.signal === 'compressor_active' ? row.unit === 'state' && row.value >= 0 && row.value <= 1
      && (row.source === 'simulation' || Number.isInteger(row.value)) : row.unit === '%' && row.value >= 0 && row.value <= 100);
  return { at, until, signal: row.signal, device: `${row.source}:${row.device}`,
    value: valid ? row.value : null, observationId: row.observation_id ?? row.id, coverageId: row.coverage_id ?? null };
}

/** Bounded SQL iterators, not a separate query for every reconstructed interval.
 * Coverage carries the saved value while fresh acquisitions confirm it. It never
 * exposes discarded acquisition values or extends an old source clock forever. */
function* observations(db, signal, from, to, input, now) {
  const source = input === 'simulated' ? 'simulation' : 'husdata-h66';
  for (const row of db.prepare(`SELECT id,source,device,signal,value,unit,source_time,received_at,quality,raw
    FROM active_observations AS observations WHERE signal=? AND source=? AND source_time>=? AND source_time<? AND received_at<=?
    AND import_id IS NULL AND COALESCE(json_extract(raw,'$.recorder.status'),'fresh')='fresh'
    ORDER BY source_time,id`).iterate(signal, source, from - AGE, to, now))
    yield reading(row, row.source_time, Math.min(row.source_time, row.received_at) + AGE);
}

function* coverage(db, signal, from, to, input, now) {
  const source = input === 'simulated' ? 'simulation' : 'husdata-h66';
  for (const row of db.prepare(`SELECT c.id AS coverage_id,c.source,c.device,c.signal,c.status,c.start_at,c.end_at,
    c.source_time AS confirmed_at,c.observation_id,o.value,o.unit,o.quality,o.raw
    FROM active_recorder_coverage c LEFT JOIN active_observations o ON o.id=c.observation_id
    WHERE c.signal=? AND c.source=? AND c.end_at>=? AND c.start_at<? AND c.end_at<=?
    AND (o.received_at IS NULL OR o.received_at<=?) AND ${selectedCoverageSpan('c', '?')}
    ORDER BY c.start_at,c.id`).iterate(signal, source, from - AGE, to, now, now, now)) {
    // Do not use a span whose latest confirmation arrived after the query's now;
    // its compact record cannot prove when the intermediate polls happened.
    const until = Number.isFinite(row.confirmed_at) ? Math.min(row.end_at, row.confirmed_at, now) + AGE : row.start_at;
    yield reading(row, row.start_at, until, row.status);
  }
}

function* merge(iterables) {
  const heads = iterables.map(iterable => {
    const iterator = iterable[Symbol.iterator](); return { iterator, next: iterator.next() };
  }).filter(head => !head.next.done);
  while (heads.length) {
    let index = 0;
    for (let i = 1; i < heads.length; i++) if (heads[i].next.value.at < heads[index].next.value.at) index = i;
    const head = heads[index]; yield head.next.value;
    head.next = head.iterator.next(); if (head.next.done) heads.splice(index, 1);
  }
}

/** Total estimated heat-pump electricity, including DHW operation. Compressor
 * activity multiplies the saved nominal compressor + circulation power; H66
 * auxiliary output uses the same documented nominal-stage calculation as the
 * learner. No learned/live fallback, whole-property subtraction, or request-only
 * DHWR energy is used. Missing either equipment input or historical assumptions
 * leaves a gap. Source/device pairs and simulation remain isolated. */
export function* historicalHeatPumpIntervals({ store, range, now, input }) {
  const end = Math.min(range.to, now);
  if (end <= range.from) return;
  const corrections = powerCorrections(store.db, range.from, end, input);
  const streams = [configurations(store.db, range.from, end, input), correctionBoundaries(corrections, range.from, end),
    ...SIGNALS.map(signal => observations(store.db, signal, range.from, end, input, now)),
    ...SIGNALS.map(signal => coverage(store.db, signal, range.from, end, input, now))];
  const devices = new Map();
  let at = range.from, config = null, configId = null, device = null;
  function* advance(until) {
    while (at < until) {
      const current = devices.get(device), compressor = current?.compressor_active, auxiliary = current?.auxiliary_output;
      const expires = [compressor?.until, auxiliary?.until].filter(value => value > at);
      const next = Math.min(until, ...expires);
      const usable = config && Number.isFinite(compressor?.value) && Number.isFinite(auxiliary?.value)
        && compressor.until > at && auxiliary.until > at;
      const correction = powerCorrectionAt(corrections, at);
      // A correction that the recorded rating cannot hold leaves a gap, never a guess.
      const auxiliaryKw = usable ? auxiliaryPowerFromOutput(auxiliary.value, config.auxRatedKw, correctedStageKw(config, correction))?.kw ?? null : null;
      const kw = auxiliaryKw === null ? null : compressor.value * (config.heatPumpCompressorKw + config.circulationKw) + auxiliaryKw;
      yield { start: at, end: next, kw, configId, ...(correction ? { correctionId: correction.id } : {}),
        quality: kw === null ? 'missing' : input === 'simulated' ? 'simulated-estimate'
          : correction ? 'corrected-nominal-power-estimate' : 'nominal-power-estimate' };
      at = next;
    }
  }
  for (const event of merge(streams)) {
    if (event.at >= end) break;
    yield* advance(Math.max(range.from, event.at));
    // A correction boundary only splits the interval; the next one reads it.
    if (event.correctionBoundary) continue;
    if (Object.hasOwn(event, 'config')) { config = event.config; configId = event.configId; }
    else {
      device = event.device;
      if (!devices.has(device)) devices.set(device, {});
      devices.get(device)[event.signal] = event;
    }
  }
  yield* advance(end);
}

export function addHistoricalHeatPump({ store, range, now, input, envelope, timing }) {
  let intervals = 0, coveredMs = 0;
  for (const row of historicalHeatPumpIntervals({ store, range, now, input })) {
    intervals++;
    const metadata = { estimated: true, basis: row.quality, configurationEventId: row.configId,
      ...(row.correctionId ? { correctionEventId: row.correctionId } : {}) };
    envelope?.add(row.start, row.kw, metadata);
    envelope?.add(row.end - 1, row.kw, metadata);
    if (row.kw !== null) {
      coveredMs += row.end - row.start;
      timing.addEnergy('heatPump', row.start, row.end, row.kw * (row.end - row.start) / HOUR,
        { key: input === 'simulated' ? 'simulated' : 'observed', energyBasis: 'reconstructed-equipment',
          auxiliaryAssumed: false, auxiliaryUnknown: false });
    }
  }
  return { intervals, coveredMs, basis: 'Recorded compressor activity and electric-heater output with dated nominal power assumptions and any dated electric-heater stage corrections',
    configuration: HEAT_PUMP_CONFIG_EVENT, corrections: HEAT_PUMP_POWER_CORRECTION_EVENT, maxSourceAgeMs: AGE,
    gaps: 'Missing, stale or unverified equipment data, or missing dated power assumptions; no model fallback' };
}
