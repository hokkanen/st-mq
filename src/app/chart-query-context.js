import { releaseStorageLease, checkStorageRequest } from '../storage/worker-admission.js';
import { recordedEnergyGroups, recordedEnergyStart } from '../storage/energy-history.js';
import { createChartVoltageReader } from './chart-voltage-cache.js';

export function garageIntentRevision(db, input, at) {
  const latest = db.prepare(`SELECT id,at,json_extract(payload,'$.input') AS input
    FROM active_events AS events WHERE type='garage-intent' ORDER BY id DESC LIMIT 1`).get();
  // If the largest active ID itself qualifies, it is also the largest eligible
  // ID. Otherwise retain the time-bounded lookup: occurrence order and journal
  // IDs can diverge, and an old selection must not scan every later event.
  if (latest && latest.input === input && latest.at <= at) return latest.id;
  return db.prepare(`SELECT MAX(id) AS revision FROM active_events AS events
    WHERE type='garage-intent' AND at<=? AND json_extract(payload,'$.input')=?`).get(at, input).revision;
}

// Retain complete cohorts in typed columns: a 22-day property history holds
// several hundred thousand cohorts, which as objects exceeded the budget and
// re-ran the complete energy scan for every chart pass. Replay reconstructs
// each cohort exactly, including absent conflict flags and missing phase IDs.
const STRING_NULL = -1, STRING_UNDEFINED = -2;
const PENDING = 1, GAP = 2, CONFLICT_PRESENT = 4, CONFLICT = 8;
const STRINGS = ['source', 'device', 'prefix', 'basis', 'transport'];
export const RETAINED_ENERGY_GROUP_BYTES = 3 * 8 + 3 * 8 + 3 * 8 + STRINGS.length * 4 + 4;
const phases = value => Array.isArray(value) && value.length <= 3;
class RetainedEnergyGroups {
  constructor() { this.size = 0; this.capacity = 0; this.strings = []; this.stringIds = new Map(); this.stringBytes = 0; }
  get bytes() { return this.capacity * RETAINED_ENERGY_GROUP_BYTES + this.stringBytes; }
  string(value) {
    if (value === null) return STRING_NULL;
    if (value === undefined) return STRING_UNDEFINED;
    let id = this.stringIds.get(value);
    if (id === undefined) {
      id = this.strings.push(value) - 1; this.stringIds.set(value, id);
      this.stringBytes += 64 + 2 * value.length;
    }
    return id;
  }
  text(id) { return id === STRING_NULL ? null : id === STRING_UNDEFINED ? undefined : this.strings[id]; }
  /** Return false for a cohort outside the supported shape; it is then streamed. */
  push(group) {
    const { values, observationIds: ids, seen } = group;
    const keys = Object.keys(group);
    if (keys.length !== 13 + Number(Object.hasOwn(group, 'conflict'))
      || !['start', 'end', 'receivedAt'].every(key => typeof group[key] === 'number')
      || typeof group.pending !== 'boolean' || typeof group.availabilityGap !== 'boolean'
      || Object.hasOwn(group, 'conflict') && typeof group.conflict !== 'boolean'
      || !STRINGS.every(key => Object.hasOwn(group, key) && (group[key] == null || typeof group[key] === 'string'))
      || !phases(values) || !values.every(value => value === null || Number.isFinite(value))
      || !phases(ids) || !Object.keys(ids).every(key => Number.isSafeInteger(ids[key]))
      || !(seen instanceof Set) || seen.size > 3 || ![...seen].every(phase => [0, 1, 2].includes(phase))) return false;
    if (this.size === this.capacity) {
      const capacity = Math.max(64, this.capacity * 2);
      const grow = (Type, width, previous) => { const next = new Type(capacity * width); if (previous) next.set(previous); return next; };
      this.times = grow(Float64Array, 3, this.times); this.values = grow(Float64Array, 3, this.values);
      this.ids = grow(Float64Array, 3, this.ids); this.refs = grow(Int32Array, STRINGS.length, this.refs);
      this.flags = grow(Uint8Array, 1, this.flags); this.lengths = grow(Uint8Array, 1, this.lengths);
      this.order = grow(Uint8Array, 1, this.order); this.capacity = capacity;
    }
    const index = this.size++;
    this.times.set([group.start, group.end, group.receivedAt], 3 * index);
    for (let phase = 0; phase < 3; phase++) {
      this.values[3 * index + phase] = values[phase] ?? NaN;
      this.ids[3 * index + phase] = Object.hasOwn(ids, phase) ? ids[phase] : NaN;
    }
    this.lengths[index] = values.length | ids.length << 2;
    STRINGS.forEach((key, offset) => { this.refs[STRINGS.length * index + offset] = this.string(group[key]); });
    let order = 0, shift = 0;
    for (const phase of seen) { order |= (phase + 1) << shift; shift += 2; }
    this.order[index] = order;
    this.flags[index] = (group.pending ? PENDING : 0) | (group.availabilityGap ? GAP : 0)
      | (Object.hasOwn(group, 'conflict') ? CONFLICT_PRESENT : 0) | (group.conflict ? CONFLICT : 0);
    return true;
  }
  prefix(index) { return this.text(this.refs[STRINGS.length * index + 2]); }
  group(index) {
    const flags = this.flags[index], lengths = this.lengths[index], text = offset => this.text(this.refs[STRINGS.length * index + offset]);
    const values = [], observationIds = [];
    for (let phase = 0; phase < (lengths & 3); phase++) {
      const value = this.values[3 * index + phase];
      values.push(Number.isNaN(value) ? null : value);
    }
    observationIds.length = lengths >> 2;
    for (let phase = 0; phase < observationIds.length; phase++) {
      const id = this.ids[3 * index + phase];
      if (!Number.isNaN(id)) observationIds[phase] = id;
    }
    const seen = new Set();
    for (let order = this.order[index]; order; order >>= 2) seen.add((order & 3) - 1);
    return { source: text(0), device: text(1), prefix: text(2), start: this.times[3 * index], end: this.times[3 * index + 1],
      basis: text(3), receivedAt: this.times[3 * index + 2], pending: Boolean(flags & PENDING), transport: text(4),
      availabilityGap: Boolean(flags & GAP), observationIds, values, seen,
      ...(flags & CONFLICT_PRESENT ? { conflict: Boolean(flags & CONFLICT) } : {}) };
  }
}

// Reuse source interpretation within an immutable chart request. The worker may
// retain a bounded context only while selection/import revisions, pending energy
// and receipt cutoffs still match. Dense histories retain the streaming path.
export function createChartQueryContext({ store, range, now, input, maxEnergyGroups = 1 << 20,
  maxEnergyBytes = 32 * 1024 * 1024 }) {
  const starts = new Map();
  let energy = null, energyStats = null, attempted = false;
  const options = { from: range.from, to: range.to, now, input };
  return {
    voltageReader: createChartVoltageReader(store, { input, now, pageRows: 192 }),
    // Energy groups are voltage-independent. A reused context starts a fresh
    // immutable voltage reader for each chart, preserving its actual as-of clock.
    resetVoltage(at) { this.voltageReader = createChartVoltageReader(store, { input, now: at, pageRows: 192 }); },
    energyStart(prefix) {
      if (!starts.has(prefix)) starts.set(prefix, recordedEnergyStart(store, prefix, input, now));
      return starts.get(prefix);
    },
    *energyGroups(stats = { rows: 0 }, prefix) {
      releaseStorageLease();
      if (energy) {
        // Drawing passes use the same full source-row accounting as the first
        // traversal. Extrema only need their selected logical prefix.
        Object.assign(stats, energyStats);
        const compact = !Array.isArray(energy), count = compact ? energy.size : energy.length;
        for (let index = 0; index < count; index++) {
          if ((index & 255) === 0) checkStorageRequest();
          if (compact) { if (prefix === undefined || energy.prefix(index) === prefix) yield energy.group(index); }
          else if (prefix === undefined || energy[index].prefix === prefix) yield energy[index];
        }
        return;
      }
      if (attempted || prefix !== undefined) {
        yield* recordedEnergyGroups(store, { ...options, ...(prefix === undefined ? {} : { prefix }) }, stats);
        return;
      }
      attempted = true;
      // Small histories retain the original cohort objects. Beyond that object
      // budget, retain the same cohorts compactly instead of re-reading them.
      let captured = [], bytes = 0;
      for (const group of recordedEnergyGroups(store, options, stats)) {
        if (Array.isArray(captured)) {
          // Supported cohort arrays are fixed at one/three phases. An unexpected
          // nested basis is not bounded metadata, so do not retain it for replay.
          if (group.basis != null && typeof group.basis !== 'string') captured = null;
          else if (captured.length >= maxEnergyGroups) captured = null;
          else {
            // Account for bounded arrays, object overhead and variable source
            // strings without allocating another serialized copy of every row.
            bytes += 640 + 2 * ((group.source?.length ?? 0) + (group.device?.length ?? 0)
              + (group.basis?.length ?? 0) + (group.transport?.length ?? 0));
            if (bytes <= maxEnergyBytes) captured.push(group);
            else {
              const compact = new RetainedEnergyGroups();
              captured = [...captured, group].every(item => compact.push(item)) && compact.bytes <= maxEnergyBytes ? compact : null;
            }
          }
        } else if (captured && (captured.size >= maxEnergyGroups || !captured.push(group) || captured.bytes > maxEnergyBytes))
          captured = null;
        yield group;
      }
      if (captured) {
        energy = captured;
        energyStats = { rows: stats.rows, ...(stats.conflicts === undefined ? {} : { conflicts: stats.conflicts }) };
      }
    },
  };
}
