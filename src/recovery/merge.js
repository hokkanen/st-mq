import { createHash } from 'node:crypto';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { LEARNING_ALGORITHM, LEARNING_WINDOW_MS, learningVersion, assertCurrentLearningSample } from '../app/committed-learning.js';
import { originalSensorSample } from '../app/sensor-samples.js';
import { pendingEnergyObservations } from '../storage/pending-energy.js';
import { isRecordedEnergyGap, recordedEnergyGroups, validEnergyQuality } from '../storage/energy-history.js';
import { Recorder, RECORDING_VERSION, isCaravanRecordingRecovery, isCaravanRecordingAdmission } from '../storage/recorder.js';
import { readStorageMetrics } from '../storage/recording-metrics.js';
import { recordingPolicy, recordingStreamKey, RECORDING_POLICIES } from '../domain/recording-policy.js';
import { ENERGY_SIGNALS } from '../domain/history-series.js';
import { assertCurrentChargingSessionCheck } from '../app/charging-session-checks.js';
import { temperatureReportMaxAge } from '../domain/temperature-reports.js';
import { observationTimeAdmitted, validateAdmittedSourceTime } from '../domain/time-evidence.js';
import { validCaravanCoverageEvidence } from '../domain/caravan-recording-evidence.js';
import { rememberContribution, rejectedContribution, sourceFingerprint, pinnedSourceFingerprints } from './ledger.js';
import { verifyCycleEvidencePages } from './cycle-validation.js';

import { ScratchMap, ScratchList, initializeScratch } from './scratch.js';
import { learningJournalRow } from './incremental-source.js';

export const RECOVERY_POLICY = 'current-wins-reversible-gaps-v2';
const json = JSON.stringify;
const finite = Number.isFinite;
const instant = value => Number.isSafeInteger(value) && Math.abs(value) <= 8640000000000000;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 1024;
const flags = value => Array.isArray(value) && value.every(flag => typeof flag === 'string');
const usable = row => {
  try { return row && finite(row.value) && flags(decode(row.quality)) && !decode(row.quality).some(flag => /missing|invalid|stale|unavailable|failed/.test(flag)); }
  catch { return false; }
};
const decode = value => value === null ? null : JSON.parse(value);
const same = (a, b) => learningVersion(a) === learningVersion(b);
const without = (row, keys) => Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key)));
const digest = value => createHash('sha256').update(json(value)).digest('hex');
const dispositions = ['missing', 'conflicts', 'duplicates', 'skipped'];
const firstUsable = rows => { for (const row of rows) if (usable(row)) return row; return null; };
const sameObservation = (a, b) => a && b
  && same(without(a, ['id', 'quality', 'raw']), without(b, ['id', 'quality', 'raw']))
  && same(decode(a.quality), decode(b.quality)) && same(decode(a.raw), decode(b.raw));
const PENDING_ENERGY = 'recorder_pending_energy';
// A recent clock has few later coverage spans. Beyond this many, the stream
// start query is cheaper for the same exact answer.
const COVERAGE_SUFFIX_LIMIT = 1024;
const HOUR = 3_600_000;
const caravanBoundary = (row, raw) => {
  const observation = { source: row.source, device: row.device,
    signal: row.signal, unit: row.unit, value: row.value, sourceTime: row.source_time,
    receivedAt: row.received_at, quality: decode(row.quality), raw };
  return isCaravanRecordingRecovery(observation) || isCaravanRecordingAdmission(observation);
};
const matchingRecordingWait = (gap, raw) => {
  const gapRaw = decode(gap.raw), quality = decode(gap.quality);
  return gap.value === null && gap.received_at === raw.sourceTimeWait.startedAt
    && same(gapRaw?.sourceTimeWait, raw.sourceTimeWait) && quality.includes('location-unconfirmed')
    && quality.every(flag => ['location-unconfirmed', 'missing', 'unavailable'].includes(flag));
};
// These receipt-time boundaries retain the genuine measurement clock. A held
// value deliberately repeats its source timestamp; admission may add a new one.
const reportBoundary = (row, raw) => raw?.recorder?.version === RECORDING_VERSION
  && Object.hasOwn(RECORDING_POLICIES, raw.recorder.policy) && ['fresh', 'unavailable'].includes(raw.recorder.status)
  && (raw.recorder.temporalBasis === 'policy-change' && raw.recorder.reason === 'report-policy-change'
    && raw.timeBasis === 'report-policy-change' && raw.reportPolicyChangedAt === row.received_at
    || raw.recorder.temporalBasis === 'transport-recovery' && raw.recorder.reason === 'mqtt-transport-recovery'
    && raw.timeBasis === 'mqtt-transport-recovery' && raw.transportRecoveredAt === row.received_at
    || caravanBoundary(row, raw))
  && temperatureReportMaxAge({ raw }) !== null
  && instant(raw.originalReportSourceTime) && instant(raw.originalReportReceivedAt)
  && observationTimeAdmitted({ sourceTime: raw.originalReportSourceTime, receivedAt: raw.originalReportReceivedAt,
    raw: { timeAdmission: raw.originalReportTimeAdmission } }, row.received_at)
  && (row.source_time === raw.originalReportSourceTime || row.source_time === null && row.value === null);
const phaseSignals = row => /^(property|ev1|ev2)_energy_l[123]$/.test(row.signal)
  ? [1, 2, 3].map(phase => row.signal.replace(/l[123]$/, `l${phase}`)) : null;
const energyEquivalent = (old, row, raw) => {
  if (old.value !== row.value || old.unit !== row.unit || old.source_time !== row.source_time
    || !same(decode(old.quality), decode(row.quality))) return false;
  const previous = decode(old.raw);
  // Finalizing an already recovered open interval changes storage provenance,
  // not its measured energy. Its original basis and endpoints still must match.
  return raw?.intervalStart === previous?.intervalStart && raw?.intervalEnd === previous?.intervalEnd
    && raw?.basis === previous?.basis && raw?.timeBasis === previous?.timeBasis;
};
const ID_TABLES = ['imports', 'observations', 'recorder_coverage', 'provider_snapshot_contents',
  'provider_snapshot_fetches', 'fireplace_events', 'learning_cycles', 'learning_cycle_definitions', 'learning_cycle_samples', 'learning_cycle_observations', 'learning_journal'];

export function emptyReport() {
  return { policy: RECOVERY_POLICY, counts: Object.fromEntries(dispositions.map(key => [key, 0])),
    period: { from: null, to: null }, tables: [], model: { status: 'unchanged', acceptedSamples: 0, unsupported: 0 } };
}

/** The input database is frozen. Target writes are short, restartable batches.
 * Only accepted source history is inserted; mutable controller state, recorder
 * accumulators and old adaptive checkpoints are never copied from the donor.
 * Valid frozen energy tails become immutable history with separate provenance. */
export class HistoryMerge {
  constructor({ target, donor, donorDigest, input, recoveryId, progress = () => {}, now = Date.now(), yieldControl = yieldTurn, signal }) {
    this.target = target; this.donor = donor; this.digest = donorDigest; this.input = input;
    if (!target.readOnly) initializeScratch(target.db);
    this.progress = progress; this.report = emptyReport();
    this.maps = Object.fromEntries(ID_TABLES.map(table => [table, new ScratchMap(target.db, table)]));
    if (!target.readOnly) for (const map of Object.values(this.maps)) map.initialize();
    this.journal = new ScratchList(target.db, 'accepted-journal'); this.processed = 0;
    this.now = now; this.metrics = new Recorder(target);
    this.recoveryId = recoveryId;
    this.yieldControl = yieldControl; this.signal=signal;
    // Per-signal recorded interval geometry, extended by observation ID.
    this.intervalBounds = new Map();
    this.fingerprintSession=donor.readOnly && donor.db.isTransaction && donorDigest
      ? pinnedSourceFingerprints(donor,{binding:donorDigest,isCurrent:()=>!signal?.aborted}) : null;
  }
  checkCancellation() {this.signal?.throwIfAborted();}
  /** A rolled-back write can return its observation IDs to later rows, so no
   * interval summary may retain rows read inside a failed transaction. */
  transact(fn) {
    try { return this.target.transaction(fn); }
    catch (error) { this.intervalBounds.clear(); throw error; }
  }
  /** Observations are immutable. For each signal remember the longest regular
   * interval (integer bounds ending at its source clock) and every other
   * interval-shaped row, extending only by newer IDs. Rows with invalid JSON
   * or a missing bound cannot satisfy an interval overlap predicate. */
  intervalBound(signal) {
    let bound = this.intervalBounds.get(signal);
    if (!bound) this.intervalBounds.set(signal, bound = { after: 0, duration: 0, irregular: [] });
    // Read the highest ID first: a row committed meanwhile stays above it.
    const last = this.target.db.prepare('SELECT max(id) id FROM observations INDEXED BY observations_signal_id WHERE signal=?')
      .get(signal).id ?? bound.after;
    if (last <= bound.after) return bound;
    for (const row of this.target.db.prepare(`SELECT id,
        CASE WHEN json_type(raw,'$.intervalStart')='integer' AND json_type(raw,'$.intervalEnd')='integer'
          AND json_extract(raw,'$.intervalEnd') IS source_time AND abs(source_time)<=8640000000000000 THEN 1 ELSE 2 END shape,
        source_time-json_extract(raw,'$.intervalStart') duration
      FROM observations INDEXED BY observations_signal_id WHERE signal=? AND id>? AND id<=? AND json_valid(raw)
        AND json_extract(raw,'$.intervalStart') IS NOT NULL AND json_extract(raw,'$.intervalEnd') IS NOT NULL ORDER BY id`)
      .iterate(signal, bound.after, last)) {
      if (row.shape === 1) bound.duration = Math.max(bound.duration, row.duration); else bound.irregular.push(row.id);
    }
    bound.after = last;
    return bound;
  }
  /** Active recorded intervals of one signal overlapping [start, end), newest
   * ID first. A regular row overlapping it ends after start and begins at most
   * the signal's longest regular interval before its source clock, so only
   * that source-time window and the irregular rows can match. */
  recordedIntervals(row, start, end, physical, hourly) {
    const bound = this.intervalBound(row.signal), db = this.target.db;
    const namespace = physical ? `observations.source${row.source === 'simulation' ? '=' : '<>'}'simulation'` : 'observations.device=?';
    const scope = physical ? [] : [row.device];
    const predicate = `${namespace} AND observations.signal=? AND observations.value IS NOT NULL
      AND json_valid(observations.raw) AND json_extract(observations.raw,'$.intervalStart')<?
      AND (CASE WHEN json_valid(observations.raw) THEN json_extract(observations.raw,'$.intervalEnd') END)>?
      AND COALESCE(json_extract(observations.raw,'$.timeBasis')='completed-hour',0)=?`;
    const args = [...scope, row.signal, end, start, Number(hourly)];
    const until = Math.min(end + bound.duration, Number.MAX_SAFE_INTEGER);
    const rows = new Map();
    for (const match of db.prepare(`SELECT observations.* FROM observations AS candidate INDEXED BY observations_signal_time
      CROSS JOIN active_observations AS observations ON observations.id=candidate.id
      WHERE candidate.signal=? AND candidate.source_time>? AND candidate.source_time<? AND ${predicate}`)
      .iterate(row.signal, start, until, ...args)) rows.set(match.id, match);
    if (bound.irregular.length) for (const match of db.prepare(`SELECT * FROM active_observations AS observations
      WHERE observations.id IN (SELECT value FROM json_each(?)) AND ${predicate}`)
      .iterate(JSON.stringify(bound.irregular), ...args)) rows.set(match.id, match);
    return [...rows.values()].sort((a, b) => b.id - a.id);
  }
  /** Active coverage spans of a signal that end after a clock (or at it) can
   * be read through its end index. Spans grow in place, so their end is the
   * exact bound; a stream start bound is not. When many spans end later,
   * keep the stream query. Either source yields the same rows. */
  coverageSource(alias, signal, at, inclusive = false) {
    const after = `end_at${inclusive ? '>=' : '>'}?`;
    const later = this.target.db.prepare(`SELECT count(*) n FROM (SELECT 1 FROM recorder_coverage INDEXED BY recorder_coverage_signal_time
      WHERE signal=? AND ${after} LIMIT ${COVERAGE_SUFFIX_LIMIT + 1})`).get(signal, at).n;
    if (later > COVERAGE_SUFFIX_LIMIT) return { from: `active_recorder_coverage AS ${alias}`, where: '', args: [] };
    return { from: `recorder_coverage AS later INDEXED BY recorder_coverage_signal_time
      CROSS JOIN active_recorder_coverage AS ${alias} ON ${alias}.id=later.id`,
    where: `later.signal=? AND later.${after} AND `, args: [signal, at] };
  }
  fingerprint(table,row) {
    if(this.preparedRow?.table===table && this.preparedRow.row===row) return this.preparedRow.fingerprint;
    if(this.preparedRow?.definition?.row===row && table==='learning_cycle_definitions') return this.preparedRow.definition.fingerprint;
    if(this.preparedRow?.parent?.row===row && table==='learning_cycles') return this.preparedRow.parent.fingerprint;
    if(this.applyingRows) throw new Error('Donor fingerprints must be prepared before writer admission');
    this.checkCancellation();
    return this.fingerprintSession?.fingerprint(table,row) ?? sourceFingerprint(this.donor,table,row);
  }
  prepareFingerprint(table,row) {
    const value={table,row,fingerprint:this.fingerprint(table,row)};
    if(table==='learning_cycles') {
      const definition=this.donor.db.prepare('SELECT * FROM active_learning_cycle_definitions WHERE id=?').get(row.id);
      if(definition) value.definition={row:definition,fingerprint:this.fingerprint('learning_cycle_definitions',definition)};
    } else if(table==='learning_cycle_samples' || table==='learning_cycle_observations') {
      const parent=this.donor.db.prepare('SELECT * FROM active_learning_cycles WHERE id=?').get(row.cycle_id);
      if(parent) value.parent={row:parent,fingerprint:this.fingerprint('learning_cycles',parent)};
    }
    return value;
  }
  count(table, disposition, at = null) {
    let row = this.report.tables.find(value => value.name === table);
    if (!row) { row = { name: table, ...Object.fromEntries(dispositions.map(key => [key, 0])) }; this.report.tables.push(row); }
    row[disposition]++; this.report.counts[disposition]++;
    if (disposition === 'missing' && instant(at)) {
      this.report.period.from = Math.min(this.report.period.from ?? at, at);
      this.report.period.to = Math.max(this.report.period.to ?? at, at);
    }
  }
  remember(table, id, target, disposition) {
    if (this.maps[table]) this.maps[table].set(id, { id: target, disposition });
    this.target.db.prepare(`INSERT INTO recovery_provenance(donor_digest,table_name,donor_id,target_id,disposition)
      VALUES(?,?,?,?,?) ON CONFLICT(donor_digest,table_name,donor_id) DO UPDATE SET
      target_id=excluded.target_id,disposition=excluded.disposition`)
      .run(this.digest, table, String(id), target === null ? null : String(target), disposition);
  }
  known(table, id) {
    if (this.maps[table]?.has(id)) return this.maps[table].get(id);
    const row = this.target.db.prepare('SELECT target_id,disposition FROM recovery_provenance WHERE donor_digest=? AND table_name=? AND donor_id=?')
      .get(this.digest, table, String(id));
    if (!row) return null;
    return { id: ['learning_cycles','learning_cycle_definitions'].includes(table) ? row.target_id : row.target_id === null ? null : Number(row.target_id), disposition: row.disposition };
  }
  insert(table, row, preparedFingerprint) {
    const fingerprint = this.recoveryId ? preparedFingerprint ?? this.fingerprint(table,this.sourceRow ?? row) : undefined;
    const columns = Object.keys(row);
    const result = this.target.db.prepare(`INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`).run(...columns.map(key => row[key]));
    const id = row.id ?? Number(result.lastInsertRowid);
    rememberContribution(this.target, this.recoveryId, table, { ...row, id }, this.sourceRow ?? row, this.donor, fingerprint);
    if (table === 'observations') this.countRecoveredObservation(row);
    return id;
  }
  countRecoveredObservation(row) {
    if (row.import_id !== null) return;
    const raw = decode(row.raw), policy = raw?.recorder?.policy;
    if (raw?.recorder?.version !== RECORDING_VERSION || !Object.hasOwn(RECORDING_POLICIES, policy)
      || !RECORDING_POLICIES[policy].recorded) return;
    const observation = { ...row, raw, recordingPolicy: policy };
    if (recordingPolicy(observation).id !== policy) return;
    const boundary = readStorageMetrics(this.target.db)?.metricsPrunedBefore;
    // Older history is read from raw records by status(). Do not recreate
    // pruned metric buckets, donor poll counts, or donor adaptive state.
    if (Number.isFinite(boundary) && Math.floor(row.received_at / HOUR) * HOUR < boundary) return;
    this.metrics.count({ key: recordingStreamKey(observation) }, row.received_at,
      { saved: true, polls: 0, bytes: Buffer.byteLength(json(row)) });
  }
  async rows(table, fn, { query = `SELECT * FROM active_${table} ORDER BY id`, map = true, group, prepare, sourceEvidence = true } = {}) {
    let batch = [], size = 0;
    const grouped = new ScratchMap(this.target.db, 'phase-cohorts'); grouped.initialize();
    const flush = async () => {
      // Resolve source graphs with no target writer held. Keep only a bounded
      // cohort's digest receipts; cancellation can stop before admission.
      const prepared=new WeakMap();let preparedAt=performance.now();
      for(const cohort of batch) for(const row of cohort) {
        this.checkCancellation();
        try {prepared.set(row,sourceEvidence?this.prepareFingerprint(table,row):{table,row});}
        catch(error) {
          if(!(error instanceof TypeError || error instanceof SyntaxError || error?.code==='RECOVERY_ROW_INVALID')) throw error;
          prepared.set(row,{error});
        }
        if(performance.now()-preparedAt>=16) {await this.yieldControl();this.checkCancellation();preparedAt=performance.now();}
      }
      await this.yieldControl();this.checkCancellation();
      let next = 0;
      while (next < batch.length) {
        const started = performance.now();
        this.checkCancellation();this.applyingRows=true;
        try { this.transact(() => {
          do {
            const cohort = batch[next++];
            const forced = prepare?.(cohort);
            for (const row of cohort) {
            try {
              this.sourceRow = row;this.preparedRow=prepared.get(row);
              if(this.preparedRow.error) throw this.preparedRow.error;
              if (sourceEvidence && rejectedContribution(this.target, table, row, this.donor,this.preparedRow.fingerprint)) {
                this.count(table, 'conflicts');
                if (map && this.maps[table]) this.maps[table].set(row.id, { id: null, disposition: 'conflicts' });
                continue;
              }
              if (forced) {
                this.count(table, forced);
                const prior = map ? this.known(table, row.id) : null;
                if (map && prior?.disposition !== 'missing') this.remember(table, row.id, prior?.id ?? null, forced);
                // Keep the persisted deletion tombstone, but reject this run's
                // dependent coverage and journal references to every lost phase.
                if (map && this.maps[table]) this.maps[table].set(row.id, { id: null, disposition: forced });
                continue;
              }
              const prior = map ? this.known(table, row.id) : null;
              if (prior?.id !== null && prior && this.target.db.prepare(`SELECT 1 FROM ${table} WHERE id=?`).get(prior.id)) {
                if (this.maps[table]) this.maps[table].set(row.id, prior);
                this.count(table, prior.disposition === 'conflicts' ? 'conflicts' : 'duplicates'); continue;
              }
              // A previously accepted source row deliberately removed on the
              // master stays removed. An interrupted/skipped record may retry.
              if (prior?.id !== null && prior?.disposition === 'missing') {
                if (this.maps[table]) this.maps[table].set(row.id, { id: null, disposition: 'conflicts' });
                this.count(table, 'conflicts'); continue;
              }
              const result = fn(row);
              this.count(table, result.disposition, result.at);
              if (map) this.remember(table, row.id, result.id ?? null, result.disposition);
            } catch (error) {
              // Invalid donor payloads are not copied. Database errors (disk
              // full, locks, malformed schema) abort instead of claiming success.
              if (!(error instanceof TypeError || error instanceof SyntaxError || error?.code === 'RECOVERY_ROW_INVALID')) throw error;
              this.count(table, 'skipped'); if (map) this.remember(table, row.id, null, 'skipped');
            } finally {
              if(table.startsWith('learning_cycle_') && row.cycle_id && ['conflicts','skipped'].includes(this.known(table,row.id)?.disposition)) {
                const cycle=this.known('learning_cycles',row.cycle_id);
                if(cycle) this.maps.learning_cycles.set(row.cycle_id,{...cycle,disposition:'conflicts'});
              }
              this.sourceRow = null;this.preparedRow=null;
            }
            }
          // Keep a phase cohort indivisible, but release the writer promptly even
          // when comparison/provenance work makes a nominal 64-row batch costly.
          } while (next < batch.length && performance.now() - started < 16);
        }); } finally {this.applyingRows=false;}
        if (next === batch.length) {
          this.processed += size;
          this.progress({ phase: 'importing', processed: this.processed });
        }
        await this.yieldControl();
      }
      batch = []; size = 0;
    };
    for (const row of this.donor.db.prepare(query).iterate()) {
      if (group && grouped.delete(row.id)) continue;
      const cohort = group ? group(row) : [row];
      if (cohort.length > 1) for (const member of cohort) if (member.id !== row.id) grouped.set(member.id, true);
      batch.push(cohort); size += cohort.length; if (size >= 64) await flush();
    }
    if (batch.length) await flush();
  }
  require(test) { if (!test) throw Object.assign(new TypeError('Invalid donor source record'), { code: 'RECOVERY_ROW_INVALID' }); }
  async imports() {
    await this.rows('imports', row => {
      this.require(['stmq', 'easee'].includes(row.kind) && row.status === 'complete' && /^[a-f0-9]{64}$/.test(row.sha256)
        && instant(row.started_at) && instant(row.completed_at) && Number.isSafeInteger(row.row_count) && row.row_count >= 0);
      const old = this.target.db.prepare('SELECT * FROM active_imports AS imports WHERE kind=? AND sha256=?').get(row.kind, row.sha256);
      if (old) return { id: old.id, disposition: old.status === 'complete' ? 'duplicates' : 'conflicts' };
      const id = this.insert('imports', { ...without(row, ['id']), status: 'recovering' }); return { id, disposition: 'missing' };
    });
    await this.rows('import_rows', row => {
      const mapped = this.known('imports', row.import_id);
      this.require(mapped?.id != null && mapped.disposition !== 'conflicts' && Number.isSafeInteger(row.row_number) && row.row_number >= 0
        && (row.source_time === null || instant(row.source_time)) && typeof row.raw === 'string' && flags(decode(row.quality)));
      const old = this.target.db.prepare('SELECT * FROM active_import_rows AS import_rows WHERE import_id=? AND row_number=?').get(mapped.id, row.row_number);
      if (old) return { disposition: same(without(old, ['import_id']), without(row, ['import_id'])) ? 'duplicates' : 'conflicts' };
      this.insert('import_rows', { ...row, import_id: mapped.id }); return { disposition: 'missing', at: row.source_time };
    }, { query: 'SELECT * FROM active_import_rows AS import_rows ORDER BY import_id,row_number', map: false });
  }
  /** Answer whether usable recorded intervals overlap many rows with one scan
   * per logical stream. A restore needs only that existence, not the matching
   * row; one full-history query per recovered interval made restores take
   * minutes. Add rows first, then finish; rows outside the interval branch
   * or not added return undefined. */
  recordedOverlaps() {
    const keyOf = (row, raw) => {
      if (reportBoundary(row, raw) || !instant(raw?.intervalStart) || !instant(raw?.intervalEnd)
        || raw.intervalEnd <= raw.intervalStart) return null;
      const hourly = raw.timeBasis === 'completed-hour', physical = !hourly && ENERGY_SIGNALS.includes(row.signal);
      return JSON.stringify([physical ? row.source === 'simulation' : null, physical ? null : row.device, row.signal, hourly]);
    };
    const streams = new Map(), answers = new Map();
    const add = (row, raw) => {
      const key = keyOf(row, raw);
      if (key === null) return;
      const hourly = raw.timeBasis === 'completed-hour';
      const stream = streams.get(key) ?? { physical: !hourly && ENERGY_SIGNALS.includes(row.signal),
        simulation: row.source === 'simulation', device: row.device, signal: row.signal, hourly, from: Infinity, to: -Infinity };
      stream.from = Math.min(stream.from, raw.intervalStart); stream.to = Math.max(stream.to, raw.intervalEnd);
      streams.set(key, stream);
    };
    const finish = () => {
      for (const [key, stream] of streams) {
        // The same predicate as the per-row query over the union of the rows'
        // intervals. SQLite orders TEXT after every number: a text start never
        // precedes an end, while a text end follows every start.
        const namespace = stream.physical ? `source${stream.simulation ? '=' : '<>'}'simulation'` : 'device=?';
        const candidates = [];
        for (const candidate of this.target.db.prepare(`SELECT value,quality,json_extract(raw,'$.intervalStart') interval_start,
            CASE WHEN json_valid(raw) THEN json_extract(raw,'$.intervalEnd') END interval_end
          FROM active_observations AS observations WHERE ${namespace} AND signal=? AND value IS NOT NULL
          AND json_valid(raw) AND json_extract(raw,'$.intervalStart')<?
          AND (CASE WHEN json_valid(raw) THEN json_extract(raw,'$.intervalEnd') END)>?
          AND COALESCE(json_extract(raw,'$.timeBasis')='completed-hour',0)=?`)
          .iterate(...(stream.physical ? [] : [stream.device]), stream.signal, stream.to, stream.from, Number(stream.hourly))) {
          if (usable(candidate) && typeof candidate.interval_start === 'number')
            candidates.push([candidate.interval_start, typeof candidate.interval_end === 'number' ? candidate.interval_end : Infinity]);
        }
        candidates.sort((a, b) => a[0] - b[0]);
        const starts = candidates.map(([start]) => start), reach = [];
        for (const [, end] of candidates) reach.push(Math.max(reach.at(-1) ?? -Infinity, end));
        answers.set(key, (start, end) => {
          // Candidates starting before this end; does any of them end after its start?
          let low = 0, high = starts.length;
          while (low < high) { const middle = (low + high) >> 1; if (starts[middle] < end) low = middle + 1; else high = middle; }
          return low > 0 && reach[low - 1] > start;
        });
      }
      return (row, raw) => {
        const key = keyOf(row, raw);
        return key === null || !answers.has(key) ? undefined : answers.get(key)(raw.intervalStart, raw.intervalEnd);
      };
    };
    return { add, finish };
  }
  observationOverlap(row, raw, { pendingAt = Math.max(this.now, Date.now()), recordedOverlap } = {}) {
    const db = this.target.db;
    if (reportBoundary(row, raw)) {
      // Master receipt decisions, intervening outages, contrary values and
      // newer measurements win over the donor's held-value event.
      const atReceipt = db.prepare(`SELECT * FROM active_observations AS observations WHERE source=? AND device=? AND signal=?
        AND received_at=? ORDER BY id DESC LIMIT 1`).get(row.source, row.device, row.signal, row.received_at);
      if (atReceipt) return atReceipt;
      const latest = db.prepare(`SELECT * FROM active_observations AS observations WHERE source=? AND device=? AND signal=?
        AND received_at>=? AND received_at<? ORDER BY received_at DESC,id DESC LIMIT 1`)
        .get(row.source, row.device, row.signal, raw.originalReportReceivedAt, row.received_at);
      const caravan = caravanBoundary(row, raw);
      if (latest && !usable(latest) && !(caravan && matchingRecordingWait(latest, raw))) return latest;
      if (caravan) {
        const newReport = raw.recorder.temporalBasis === 'source-admission';
        const previousSource = newReport ? raw.recorder.previousSourceTime : row.source_time;
        let since = newReport ? raw.recorder.previousReportReceivedAt : raw.originalReportReceivedAt;
        for (const restored of db.prepare(`SELECT * FROM active_observations WHERE source=? AND device=? AND signal=?
          AND source_time=? AND received_at>=? AND received_at<? ORDER BY received_at DESC,id DESC`)
          .iterate(row.source, row.device, row.signal, previousSource, since, raw.sourceTimeWait.startedAt)) {
          const restoredRaw = decode(restored.raw);
          if ((newReport || restored.value === row.value) && restored.unit === row.unit && caravanBoundary(restored, restoredRaw)
            && restoredRaw.identity === raw.identity && restoredRaw.locationEvidence.meterSignature === raw.locationEvidence.meterSignature) {
            since = restored.received_at; break;
          }
        }
        // Importing the donor's own wait gap must not hide an earlier master
        // fault or outage, even when the new report arrived after that gap.
        // A previously accepted availability recovery repairs
        // its own earlier wait, while retaining the original measurement clocks.
        for (const attempt of db.prepare(`SELECT * FROM active_observations WHERE source=? AND device=? AND signal=?
          AND received_at>=? AND received_at<? ORDER BY received_at,id`)
          .iterate(row.source, row.device, row.signal, since, row.received_at)) {
          if (!usable(attempt) && !matchingRecordingWait(attempt, raw)) return attempt;
        }
      }
      const newer = firstUsable(db.prepare(`SELECT * FROM active_observations AS observations WHERE source=? AND device=? AND signal=?
        AND source_time>? AND received_at<=? ORDER BY source_time DESC,id DESC`)
        .iterate(row.source, row.device, row.signal, raw.originalReportSourceTime, row.received_at));
      if (newer) return newer;
      const covered = firstUsable(db.prepare(`SELECT o.* FROM active_recorder_coverage c JOIN active_observations o ON o.id=c.observation_id
        WHERE c.source=? AND c.device=? AND c.signal=? AND c.status='fresh'
        AND c.source_time>? AND c.end_at<=? ORDER BY c.id DESC`)
        .iterate(row.source, row.device, row.signal, raw.originalReportSourceTime, row.received_at));
      if (covered) return covered;
      for (const previous of db.prepare(`SELECT * FROM active_observations AS observations WHERE source=? AND device=? AND signal=?
        AND source_time=? AND received_at<=? AND value IS NOT NULL ORDER BY id DESC`)
        .iterate(row.source, row.device, row.signal, raw.originalReportSourceTime, row.received_at)) {
        if (!reportBoundary(previous, decode(previous.raw)) && usable(previous)
          && row.value !== null && (previous.value !== row.value || previous.unit !== row.unit
            || !same(decode(previous.quality), decode(row.quality)))) return previous;
      }
      return null;
    }
    if (instant(raw?.intervalStart) && instant(raw?.intervalEnd) && raw.intervalEnd > raw.intervalStart) {
      // Source unavailability is preserved evidence, not a competing energy
      // total. Exact record identity still deduplicates it across snapshots.
      if (ENERGY_SIGNALS.includes(row.signal) && isRecordedEnergyGap(row, raw, decode(row.quality))) return null;
      // Never prorate donor totals over partially overlapping master energy.
      const hourly = raw.timeBasis === 'completed-hour';
      const physical = !hourly && ENERGY_SIGNALS.includes(row.signal);
      // Physical chart/model streams have one logical installation scope. A
      // changed native device ID or acquisition provider cannot overlap it.
      // An existence-only caller may answer from recordedOverlaps; the result
      // is then true rather than the matching row.
      const known = recordedOverlap?.(row, raw);
      const recorded = known !== undefined ? known || null
        : firstUsable(this.recordedIntervals(row, raw.intervalStart, raw.intervalEnd, physical, hourly));
      if (recorded || hourly) return recorded;
      // Pending energy is already durable master history. Check it under the
      // same write transaction as the insert, including other source labels.
      return pendingEnergyObservations(this.target, { now: pendingAt,
        ...(physical ? { input: row.source === 'simulation' ? 'simulated' : 'providers' } : { device: row.device }) })
        .find(pending => pending.signal === row.signal && validEnergyQuality(decode(pending.quality))
          && decode(pending.raw).intervalStart < raw.intervalEnd && pending.source_time > raw.intervalStart) ?? null;
    }
    const point = firstUsable((function* () {
      for (const previous of db.prepare(`SELECT * FROM active_observations AS observations WHERE source=? AND device=? AND signal=? AND source_time IS ?
        AND value IS NOT NULL ORDER BY id DESC`).iterate(row.source, row.device, row.signal, row.source_time))
        if (!reportBoundary(previous, decode(previous.raw))) yield previous;
    })());
    if (point) return point;
    if (row.source_time === null) return null;
    const coverage = this.coverageSource('c', row.signal, row.source_time);
    return firstUsable(db.prepare(`SELECT o.* FROM ${coverage.from} CROSS JOIN active_observations o ON o.id=c.observation_id
      WHERE ${coverage.where}c.source=? AND c.device=? AND c.signal=?
      AND c.start_at<=? AND c.end_at>? AND c.status='fresh' AND o.value IS NOT NULL ORDER BY c.id DESC`)
      .iterate(...coverage.args, row.source, row.device, row.signal, row.source_time, row.source_time));
  }
  existingObservation(row, raw, mappedRaw, importId) {
    // Presence is separate from usable measurement coverage. An unavailable
    // record still has an exact source/receipt identity; mirroring it into a
    // new snapshot must not turn it into another gap on every comparison.
    // Prefer a shared row ID only after every evidence field matches. This
    // also preserves coverage pointers in snapshots containing repeated rows.
    // A stream index has the policy expression before its receipt clock. With
    // no policy predicate SQLite otherwise scans that entire stream for each
    // donor row. Resolve the small exact-receipt candidate set first, then keep
    // the active view's selected-history interpretation (including previews).
    for (const old of this.target.db.prepare(`SELECT observations.*
      FROM observations AS candidate INDEXED BY observations_receipt
      CROSS JOIN active_observations AS observations ON observations.id=candidate.id
      WHERE candidate.received_at=? AND observations.source=? AND observations.device=? AND observations.signal=?
        AND observations.unit=? AND observations.source_time IS ? AND observations.value IS ?
        AND observations.import_id IS ? AND observations.row_number IS ?
      ORDER BY CASE WHEN observations.id=? THEN 0 ELSE 1 END,observations.id`)
      .iterate(row.received_at, row.source, row.device, row.signal, row.unit, row.source_time,
        row.value, importId, row.row_number, row.id)) {
      if (same(decode(old.quality), decode(row.quality))
        && (same(decode(old.raw), raw) || same(decode(old.raw), mappedRaw))) return old;
    }
    return null;
  }
  sameObservationReference(left, right) {
    return left === right || left !== null && right !== null
      && sameObservation(this.target.db.prepare('SELECT * FROM active_observations AS observations WHERE id=?').get(left),
        this.target.db.prepare('SELECT * FROM active_observations AS observations WHERE id=?').get(right));
  }
  observationCohort(row) {
    const signals = phaseSignals(row);
    let raw, quality; try { raw = decode(row.raw); } catch { return [row]; }
    if (!signals || row.import_id !== null || raw?.timeBasis === 'completed-hour'
      || !instant(raw?.intervalStart) || !instant(raw?.intervalEnd) || raw.intervalEnd !== row.source_time) return [row];
    try { quality = decode(row.quality); } catch { quality = null; }
    const availabilityGap = isRecordedEnergyGap(row, raw, quality);
    const cohort = [];
    for (const member of this.donor.db.prepare(`SELECT * FROM active_observations AS observations WHERE signal IN (?,?,?) AND source_time=?
      AND source=? AND device=? AND import_id IS NULL AND json_valid(raw)
      AND json_extract(raw,'$.intervalStart')=? AND json_extract(raw,'$.intervalEnd')=? ORDER BY id`)
      .iterate(...signals, row.source_time, row.source, row.device, raw.intervalStart, raw.intervalEnd)) {
      let matches;
      try { matches = isRecordedEnergyGap(member, decode(member.raw), decode(member.quality)) === availabilityGap; }
      catch { matches = !availabilityGap; }
      if (!matches) continue;
      cohort.push(member);
      // Measured energy and outage cohorts may share bounds. Filter their
      // meanings first, retaining at most one valid three-phase cohort.
      if (cohort.length > 3) return [row];
    }
    return cohort;
  }

  prepareObservationCohort(cohort) {
    const row = cohort[0], signals = phaseSignals(row);
    let raw; try { raw = decode(row.raw); } catch { return null; }
    if (!signals || row.import_id !== null || raw?.timeBasis === 'completed-hour'
      || !instant(raw?.intervalStart) || !instant(raw?.intervalEnd)) return null;
    const removed = cohort.some(member => {
      const prior = this.known('observations', member.id);
      return prior?.disposition === 'missing' && prior.id !== null
        && !this.target.db.prepare('SELECT 1 FROM active_observations AS observations WHERE id=?').get(prior.id);
    });
    if (removed) return 'conflicts';
    // An existing unavailable or partial cohort is already recorded evidence.
    // Reporting its presence imports no energy and cannot complete a phase.
    // Only genuinely absent donor cohorts need the atomic acceptance checks.
    try {
      if (cohort.every(member => this.existingObservation(member, decode(member.raw), decode(member.raw), null))) return null;
      for (const member of cohort) {
        this.validateObservation(member);
        this.require(member.unit === 'kWh' && decode(member.raw).basis === raw.basis
          && same(decode(member.quality), decode(row.quality)));
      }
    } catch (error) {
      if (error instanceof TypeError || error instanceof SyntaxError) return 'skipped';
      throw error;
    }
    // Preflight every member before inserting any phase. A partial existing
    // master cohort wins as a whole; recovery never fills its other phases
    // with energy from an overlapping donor interpretation.
    const overlaps = cohort.map(member => this.observationOverlap(member, decode(member.raw)));
    if (overlaps.some(Boolean) && !overlaps.every((old, i) => old && energyEquivalent(old, cohort[i], decode(cohort[i].raw))))
      return 'conflicts';
    if (cohort.length !== 3 || new Set(cohort.map(member => member.signal)).size !== 3) return 'skipped';
    return null;
  }
  validateObservation(row) {
    const raw = decode(row.raw), quality = decode(row.quality);
    this.require([row.source, row.device, row.signal, row.unit].every(text) && (row.value === null || finite(row.value))
      && (row.source_time === null || instant(row.source_time)) && instant(row.received_at) && flags(quality)
      && (raw === null || object(raw)));
    if (['recording-availability-recovery', 'recording-source-admission'].includes(raw?.timeBasis)
      || ['availability-recovery', 'source-admission'].includes(raw?.recorder?.temporalBasis))
      this.require(caravanBoundary(row, raw));
    if (row.unit === 'kWh' && raw && ('intervalStart' in raw || 'intervalEnd' in raw))
      this.require(instant(raw.intervalStart) && instant(raw.intervalEnd) && raw.intervalEnd > raw.intervalStart
        && raw.intervalEnd === row.source_time
        && observationTimeAdmitted({ sourceTime: row.source_time, receivedAt: row.received_at, raw }, this.now)
        && (row.value === null || row.value >= 0));
  }
  async observations() {
    await this.rows('observations', row => {
      const raw = decode(row.raw), quality = decode(row.quality);
      let importId = null;
      if (row.import_id !== null) {
        const mapped = this.known('imports', row.import_id);
        this.require(mapped?.id != null && mapped.disposition !== 'conflicts'); importId = mapped.id;
        this.require(this.target.db.prepare('SELECT 1 FROM active_import_rows AS import_rows WHERE import_id=? AND row_number=?').get(importId, row.row_number));
      }
      // Recorder coverage pointers are local IDs. Persist the original record
      // interpretation; map its optional held-value provenance explicitly.
      let mappedRaw = structuredClone(raw);
      if (mappedRaw?.recorder?.coverageId != null) {
        const coverage = this.known('recorder_coverage', raw.recorder.coverageId);
        mappedRaw.recorder = { ...raw.recorder, ...(coverage?.id ? { coverageId: coverage.id } : { coverageId: null }),
          recoverySourceCoverage: String(raw.recorder.coverageId) };
      }
      if (mappedRaw) mappedRaw = this.remap(mappedRaw);
      const existing = this.existingObservation(row, raw, mappedRaw, importId);
      if (existing) return { id: existing.id, disposition: 'duplicates' };
      this.validateObservation(row);
      const old = this.observationOverlap(row, raw);
      if (old) {
        const equivalent = raw?.intervalStart != null ? energyEquivalent(old, row, raw)
          : old.value === row.value && old.unit === row.unit && old.source_time === row.source_time
          && same(decode(old.quality), quality)
          && (same(decode(old.raw), raw) || same(decode(old.raw), mappedRaw));
        return { id: old.id, disposition: equivalent ? 'duplicates' : 'conflicts' };
      }
      const id = this.insert('observations', { ...without(row, ['id']), raw: mappedRaw === null ? null : json(mappedRaw), import_id: importId });
      return { id, disposition: 'missing', at: row.source_time };
    }, { group: row => this.observationCohort(row), prepare: cohort => this.prepareObservationCohort(cohort) });
    await this.rows('recorder_coverage', row => {
      this.require([row.source, row.device, row.signal].every(text) && ['fresh', 'stale', 'failed', 'unavailable'].includes(row.status)
        && instant(row.start_at) && instant(row.end_at)
        && row.end_at >= row.start_at && Number.isSafeInteger(row.samples) && row.samples >= 0);
      const mapped = row.observation_id === null ? null : this.known('observations', row.observation_id);
      this.require(row.observation_id === null || mapped?.id != null && mapped.disposition !== 'conflicts');
      const needsObservation = row.evidence !== null || row.samples === 0
        || row.source === 'mqtt-equipment' && row.device === 'caravan_dehumidifier' && row.signal === 'caravan_dehumidifier_state';
      const observation = !needsObservation || mapped?.id == null ? null
        : this.target.db.prepare('SELECT * FROM active_observations AS observations WHERE id=?').get(mapped.id);
      const nativeEvidence = observation && { ...observation, raw: decode(observation.raw) };
      this.require(validCaravanCoverageEvidence(nativeEvidence, row));
      if (row.evidence !== null) {
        this.require(row.status === 'fresh' && observation && usable(observation)
          && observation.source === row.source && observation.device === row.device && observation.signal === row.signal
          && observation.received_at <= row.start_at && row.end_at <= this.now
          && observationTimeAdmitted({ sourceTime: observation.source_time, receivedAt: observation.received_at,
            raw: nativeEvidence.raw }, row.start_at));
        // An endpoint can extend unchanged evidence, never reopen an explicit
        // outage that occurred after its original observation/recovery event.
        this.require(!this.target.db.prepare(`SELECT 1 FROM active_recorder_coverage
          WHERE source=? AND device=? AND signal=? AND status<>'fresh' AND start_at>=? AND start_at<=? LIMIT 1`)
          .get(row.source, row.device, row.signal, observation.received_at, row.start_at));
      }
      if (row.samples === 0 && row.evidence === null) {
        this.require(observation && row.start_at === row.end_at && row.start_at === observation.received_at
          && row.source === observation.source && row.device === observation.device && row.signal === observation.signal
          && row.source_time === observation.source_time && row.status === decode(observation.raw)?.recorder?.status
          && reportBoundary(observation, decode(observation.raw)));
      }
      const observationId = mapped?.id ?? null;
      // Several retained spans can encompass the same time. An exact existing
      // source span must win the presence check before a newer, wider span is
      // considered as a competing interpretation of a genuinely absent row.
      for (const old of this.target.db.prepare(`SELECT * FROM active_recorder_coverage AS recorder_coverage
        WHERE source=? AND device=? AND signal=? AND status=? AND start_at=? AND end_at=?
          AND source_time IS ? AND samples=? ORDER BY CASE WHEN id=? THEN 0 ELSE 1 END,id`)
        .iterate(row.source, row.device, row.signal, row.status, row.start_at, row.end_at,
          row.source_time, row.samples, row.id)) {
        if (old.evidence === row.evidence && this.sameObservationReference(old.observation_id, observationId)) return { id: old.id, disposition: 'duplicates' };
      }
      // Only spans ending at or after this one can contain or overlap it.
      const containing = this.coverageSource('recorder_coverage', row.signal, row.end_at, true);
      const old = this.target.db.prepare(`SELECT recorder_coverage.* FROM ${containing.from}
        WHERE ${containing.where}recorder_coverage.source=? AND recorder_coverage.device=? AND recorder_coverage.signal=?
        AND recorder_coverage.start_at<=? AND recorder_coverage.end_at>=? ORDER BY recorder_coverage.id DESC LIMIT 1`)
        .get(...containing.args, row.source, row.device, row.signal, row.start_at, row.end_at);
      if (old) {
        return { id: old.id, disposition: old.status === row.status
          && this.sameObservationReference(old.observation_id, observationId) ? 'duplicates' : 'conflicts' };
      }
      const later = this.coverageSource('recorder_coverage', row.signal, row.start_at);
      const overlaps = this.target.db.prepare(`SELECT recorder_coverage.* FROM ${later.from}
        WHERE ${later.where}recorder_coverage.source=? AND recorder_coverage.device=? AND recorder_coverage.signal=?
        AND recorder_coverage.start_at<? AND recorder_coverage.end_at>?`)
        .iterate(...later.args, row.source, row.device, row.signal, row.end_at, row.start_at);
      let continued;
      for (const prior of overlaps) {
        if (continued === undefined) {
          const original = observationId === null ? null : this.target.db.prepare('SELECT * FROM active_observations WHERE id=?').get(observationId);
          const raw = original ? decode(original.raw) : null;
          continued = row.status === 'fresh' && (row.samples > 0 || row.evidence !== null) && mapped?.disposition === 'duplicates'
            && usable(original) && raw?.recorder?.version === RECORDING_VERSION
            && raw.recorder.status === 'fresh' && (raw.recorder.temporalBasis === 'source-observation'
              || row.evidence !== null && caravanBoundary(original, raw))
            && !raw.retained && !raw.cached && !raw.acquisitionOnly && !raw.auditOnly
            && !decode(original.quality).some(flag => ['retained', 'cached', 'acquisition-only', 'audit-only'].includes(flag))
            && original.source === row.source && original.device === row.device && original.signal === row.signal
            && instant(row.source_time) && row.source_time <= row.end_at && row.end_at <= this.now
            && observationTimeAdmitted({ sourceTime: original.source_time, receivedAt: original.received_at, raw }, row.start_at);
        }
        // Recorder extends fresh confirmations in place while keeping the
        // original saved observation. A frozen continuation of that exact
        // shared prefix is additional evidence, not a competing value. Retain
        // the intact donor row separately so reversal never owns the prefix.
        if (!continued || prior.status !== 'fresh' || prior.samples <= 0 && prior.evidence === null || prior.start_at !== row.start_at
          || prior.end_at >= row.end_at || !instant(prior.source_time) || prior.source_time > prior.end_at
          || row.source_time < prior.source_time || (row.evidence !== null ? row.samples < prior.samples : row.samples <= prior.samples)
          || !this.sameObservationReference(prior.observation_id, observationId)) return { disposition: 'conflicts' };
      }
      const id = this.insert('recorder_coverage', { ...without(row, ['id']), observation_id: mapped?.id ?? null });
      return { id, disposition: 'missing', at: row.start_at };
    });
    let completed = 0;
    for (const mapped of this.maps.imports.values()) if (mapped.id != null && mapped.disposition === 'missing') {
      // Keep incomplete CSV recovery invisible to consumers which require a
      // complete import. Row numbers, units and original source times survive.
      this.target.db.prepare("UPDATE imports SET status='complete' WHERE id=? AND status='recovering'").run(mapped.id);
      if (++completed % 64 === 0) await this.yieldControl();
    }
  }
  async pendingEnergy() {
    this.sourceRow = null;
    // The donor connection is a frozen, read-only snapshot. Its bounded open
    // interval contains accepted measurements that may span days; it is source
    // history even though the adaptive writer has not closed it yet.
    for (const checkpoint of this.donor.db.prepare(`SELECT key,value FROM ${this.donor.recoveryState ?? 'state'} WHERE key GLOB 'recorder:energy:*' ORDER BY key`).iterate()) {
      let identity, state, rows = [], valid = false;
      try {
        identity = decode(checkpoint.key.slice('recorder:energy:'.length)); state = decode(checkpoint.value);
        if (!state?.pending) continue;
        this.require(Array.isArray(identity) && identity.length === 3 && identity.every(text));
        const [source, device, prefix] = identity, pending = state.pending;
        this.require(instant(pending.start) && instant(pending.end) && instant(pending.receivedAt)
          && pending.end === state.lastEnd && pending.receivedAt === state.lastReceivedAt
          && validateAdmittedSourceTime({ sourceTime: pending.end, receivedAt: pending.receivedAt,
            admittedAt: pending.admittedAt, now: this.now }) && flags(pending.quality));
        rows = pendingEnergyObservations(this.donor, { now: this.now, source, device, prefix });
        this.require(rows.length > 0);
        const groups = [...recordedEnergyGroups(this.donor, { from: pending.start, to: pending.end,
          now: this.now, input: source === 'simulation' ? 'simulated' : 'providers', prefix })];
        this.require(groups.length === 1 && groups[0].pending && !groups[0].conflict
          && groups[0].source === source && groups[0].device === device
          && groups[0].start === pending.start && groups[0].end === pending.end
          && groups[0].observationIds.length === 0 && groups[0].values.every(finite));
        valid = true;
      } catch (error) {
        if (!(error instanceof TypeError || error instanceof SyntaxError)) throw error;
      }
      if (!valid) {
        this.transact(() => {
          this.count(PENDING_ENERGY, 'skipped');
          this.remember(PENDING_ENERGY, digest([checkpoint.key, 'invalid']), null, 'skipped');
        });
      } else {
        const fingerprints=rows.map(row=>this.fingerprint('observations',row));
        await this.yieldControl();this.checkCancellation();
        this.transact(() => {
        const ids = rows.map(row => digest([checkpoint.key, row.signal]));
        const prior = ids.map(id => this.known(PENDING_ENERGY, id));
        const removed = prior.some(value => value?.disposition === 'missing' && value.id !== null
          && !this.target.db.prepare('SELECT 1 FROM active_observations AS observations WHERE id=?').get(value.id));
        const overlaps = rows.map(row => this.observationOverlap(row, decode(row.raw)));
        const rejected = rows.some((row,i) => rejectedContribution(this.target,'observations',row,this.donor,fingerprints[i]));
        const disposition = removed || rejected ? 'conflicts' : overlaps.every((old, i) => old && energyEquivalent(old, rows[i], decode(rows[i].raw)))
          ? 'duplicates' : overlaps.some(Boolean) ? 'conflicts' : 'missing';
        for (let i = 0; i < rows.length; i++) {
          let id = overlaps[i]?.id ?? prior[i]?.id ?? null;
          if (disposition === 'missing') {
            const row = rows[i], raw = decode(row.raw);
            delete raw.pending;
            raw.recorder = { version: RECORDING_VERSION, policy: 'adaptive-energy', reason: 'recovered-open-interval', group: identity[2] };
            raw.recovery = { kind: 'frozen-recorder-energy', donorDigest: this.digest, donorState: digest(checkpoint.key) };
            id = this.insert('observations', { ...row, raw: json(raw), import_id: null, row_number: null },fingerprints[i]);
          }
          this.count(PENDING_ENERGY, disposition, rows[i].source_time);
          // A deliberate master deletion remains a durable tombstone, even if
          // only one member of a previously accepted phase cohort was removed.
          if (prior[i]?.disposition !== 'missing') this.remember(PENDING_ENERGY, ids[i], id, disposition);
        }
      });
      }
      this.processed += Math.max(rows.length, 1);
      this.progress({ phase: 'importing', processed: this.processed });
      await this.yieldControl();
    }
  }
  async snapshots() {
    await this.rows('provider_snapshot_contents', row => {
      this.require(/^[a-f0-9]{64}$/.test(row.digest) && object(decode(row.payload)));
      this.require(createHash('sha256').update(row.payload).digest('hex') === row.digest);
      const old = this.target.db.prepare('SELECT id FROM active_provider_snapshot_contents AS provider_snapshot_contents WHERE digest=?').get(row.digest);
      if (old) return { id: old.id, disposition: 'duplicates' };
      return { id: this.insert('provider_snapshot_contents', without(row, ['id'])), disposition: 'missing' };
    });
    await this.rows('provider_snapshot_fetches', row => {
      this.require(['market', 'weather'].includes(row.kind) && text(row.source) && instant(row.fetched_at)
        && (row.issued_at === null || instant(row.issued_at)) && /^[a-f0-9]{64}$/.test(row.digest));
      const mapped = this.known('provider_snapshot_contents', row.content_id);
      this.require(mapped?.id != null && Array.isArray(decode(row.fetch_metadata)));
      const content = this.donor.db.prepare('SELECT digest FROM active_provider_snapshot_contents AS provider_snapshot_contents WHERE id=?').get(row.content_id);
      this.require(content && createHash('sha256').update(json([content.digest,row.issued_at,row.fetch_metadata])).digest('hex') === row.digest);
      const old = this.target.db.prepare('SELECT * FROM active_provider_snapshot_fetches AS provider_snapshot_fetches WHERE kind=? AND source=? AND fetched_at=? ORDER BY id DESC LIMIT 1')
        .get(row.kind, row.source, row.fetched_at);
      if (old) return { id: old.id, disposition: old.digest === row.digest ? 'duplicates' : 'conflicts' };
      return { id: this.insert('provider_snapshot_fetches', { ...without(row, ['id']), content_id: mapped.id }),
        disposition: 'missing', at: row.fetched_at };
    });
  }
  async manual() {
    await this.rows('annotations', row => {
      this.require(text(row.kind) && instant(row.start_at) && (row.end_at === null || instant(row.end_at) && row.end_at > row.start_at)
        && typeof row.note === 'string' && ['exact', 'approximate', 'unknown'].includes(row.boundary_confidence)
        && [0, 1].includes(row.exclude_training) && text(row.provenance) && instant(row.created_at));
      const old = this.target.db.prepare(`SELECT * FROM active_annotations AS annotations WHERE (unique_key IS NOT NULL AND unique_key=?)
        OR (kind=? AND start_at<COALESCE(?,8640000000000000) AND COALESCE(end_at,8640000000000000)>?) ORDER BY id DESC LIMIT 1`)
        .get(row.unique_key, row.kind, row.end_at, row.start_at);
      if (old) return { id: old.id, disposition: same(without(old, ['id']), without(row, ['id'])) ? 'duplicates' : 'conflicts' };
      return { id: this.insert('annotations', without(row, ['id'])), disposition: 'missing', at: row.start_at };
    });
    await this.rows('counters', row => {
      this.require([row.device, row.signal, row.unit, row.provenance].every(text) && finite(row.value) && row.value >= 0
        && /^\d{4}-\d{2}-\d{2}$/.test(row.observed_date) && instant(row.created_at));
      const old = this.target.db.prepare('SELECT * FROM active_counters AS counters WHERE device=? AND signal=? AND observed_date=? ORDER BY id DESC LIMIT 1')
        .get(row.device, row.signal, row.observed_date);
      if (old) return { id: old.id, disposition: old.value === row.value && old.unit === row.unit ? 'duplicates' : 'conflicts' };
      return { id: this.insert('counters', without(row, ['id'])), disposition: 'missing', at: row.source_time };
    });
    await this.rows('fireplace_events', row => {
      this.require(['mqtt', 'providers', 'simulated'].includes(row.input) && text(row.request_id) && instant(row.at)
        && ['load', 'remove'].includes(row.kind));
      const old = this.target.db.prepare('SELECT * FROM active_fireplace_events AS fireplace_events WHERE input=? AND request_id=?').get(row.input, row.request_id);
      if (old) return { id: old.id, disposition: old.kind === row.kind && old.kg === row.kg && old.at === row.at ? 'duplicates' : 'conflicts' };
      if (row.kind === 'load') {
        this.require(Number.isSafeInteger(row.kg) && row.kg >= 2 && row.kg <= 10 && row.target_id === null);
        const overlap = this.target.db.prepare("SELECT * FROM active_fireplace_events AS fireplace_events WHERE input=? AND kind='load' AND at=? ORDER BY id DESC LIMIT 1").get(row.input, row.at);
        if (overlap) return { id: overlap.id, disposition: overlap.kg === row.kg ? 'duplicates' : 'conflicts' };
      } else {
        const target = this.known('fireplace_events', row.target_id);
        this.require(target?.id != null && target.disposition !== 'conflicts');
        // The master's existing correction wins. Otherwise a missing removal
        // of a shared or recovered load is itself a recoverable source event;
        // absence of that event is not an explicit master correction.
        const removed = this.target.db.prepare("SELECT * FROM active_fireplace_events AS fireplace_events WHERE input=? AND kind='remove' AND target_id=? ORDER BY id LIMIT 1")
          .get(row.input, target.id);
        if (removed) return { id: removed.id, disposition: 'duplicates' };
        row = { ...row, target_id: target.id };
      }
      return { id: this.insert('fireplace_events', without(row, ['id'])), disposition: 'missing', at: row.at };
    });
  }
  remap(value, { strict = false } = {}) {
    const result = structuredClone(value);
    const references = new Map();
    const reference = (table, id) => {
      if (id === null || id === undefined) return id;
      const mapped = this.known(table, id);
      if (strict) this.require(mapped?.id != null && mapped.disposition !== 'conflicts' && mapped.disposition !== 'skipped');
      if (mapped?.id == null || mapped.disposition === 'conflicts')
        references.set(`${table}:${id}`, { table, id });
      return mapped?.id ?? null;
    };
    const visit = node => {
      if (!node || typeof node !== 'object') return;
      for (const [key, item] of Object.entries(node)) {
        if (['observationId', 'sourceObservationId'].includes(key)) node[key] = reference('observations', item);
        else if (key === 'coverageId') node[key] = reference('recorder_coverage', item);
        else if (key === 'snapshotId') node[key] = reference('provider_snapshot_fetches', item);
        else if (key === 'importId') node[key] = reference('imports', item);
        else if (key === 'episodeId' || key === 'cycleId') node[key] = reference('learning_cycles', item);
        else if (['observations', 'coverage', 'journal'].includes(key) && Array.isArray(item)) {
          const table = { observations: 'observations', coverage: 'recorder_coverage', journal: 'learning_journal' }[key];
          node[key] = item.map(entry => {
            if (entry && typeof entry === 'object') { visit(entry); return entry; }
            return reference(table, entry);
          });
        }
        else if (['forecastVersion','forecast_version','lastForecastVersion'].includes(key) && object(item)) {
          node[key] = { ...item, id: reference('provider_snapshot_fetches', item.id), contentId: reference('provider_snapshot_contents', item.contentId) };
        } else visit(item);
      }
    };
    visit(result);
    if (references.size && object(result)) result.recoveryReferences = {
      donorDigest: this.digest, entries: [...references.values()],
      // Retain the original provenance without treating donor IDs as local
      // edges. The committed journal is independently remapped at publication.
      original: json(value),
    };
    return result;
  }
  async evidence() {
    await this.rows('learning_cycles', row => {
      const payload = decode(row.payload);
      const definition = this.preparedRow?.definition?.row ?? this.donor.db.prepare('SELECT * FROM active_learning_cycle_definitions WHERE id=?').get(row.id);
      this.require(text(row.id) && text(row.input) && instant(row.started_at) && instant(row.model_at)
        && [null,0,1].includes(row.trial) && definition && object(decode(definition.payload))
        && (row.ended_at === null || instant(row.ended_at) && row.ended_at >= row.started_at)
        && ['active','completed','incomplete'].includes(row.status) && object(payload)
        && payload.id === row.id && payload.status === row.status && payload.startedAt === row.started_at
        && !Object.hasOwn(payload,'observations') && Number.isSafeInteger(payload.observationCount) && payload.observationCount >= 0);
      const frozenSource=decode(definition.payload),trained=frozenSource.plan?.model?.trainedAt;
      const trainedAt=typeof trained==='number'?trained:Date.parse(trained);
      this.require(row.model_at===(Number.isSafeInteger(trainedAt)?trainedAt:row.started_at)
        && row.trial===(typeof frozenSource.plan?.trial==='boolean'?Number(frozenSource.plan.trial):null));
      const old = this.target.db.prepare(`SELECT * FROM active_learning_cycles WHERE id=? OR
        (input=? AND started_at<=COALESCE(?,?) AND COALESCE(ended_at,started_at)>=?) ORDER BY started_at DESC LIMIT 1`)
        .get(row.id,row.input,row.ended_at,row.started_at,row.started_at);
      const id = old?.id ?? `recovered:${digest([this.digest,row.id]).slice(0,32)}`;
      this.maps.learning_cycles.set(row.id,{id,disposition:'missing'});
      const mapped = this.remap(payload); mapped.id = id;
      const original = structuredClone(mapped), frozen = this.remap(decode(definition.payload));
      if (mapped.status === 'active') { mapped.status='incomplete'; mapped.incompleteReason='recovered-interrupted-cycle'; }
      const remembered = old && this.target.db.prepare(`SELECT 1 FROM recovery_members
        WHERE table_name='learning_cycles' AND record_key=? AND fingerprint=? LIMIT 1`)
        .get(old.id,this.fingerprint('learning_cycles',row));
      if (old) {
        const existing = this.target.db.prepare('SELECT payload FROM active_learning_cycle_definitions WHERE id=?').get(old.id);
        return {id:old.id,disposition: remembered || old.input === row.input && old.started_at === row.started_at
          && old.model_at === row.model_at && old.trial === row.trial && existing && same(decode(existing.payload),frozen)
          && (same(decode(old.payload),original) || same(decode(old.payload),mapped)) ? 'duplicates' : 'conflicts'};
      }
      // The definition and header are one root publication. Later bounded
      // phases add immutable samples and intervals, never an inline tape.
      this.insert('learning_cycles',{...row,id,status:mapped.status,payload:json(mapped)});
      const previous = this.sourceRow; this.sourceRow=definition;
      try { this.insert('learning_cycle_definitions',{id,payload:json(frozen)}); }
      finally { this.sourceRow=previous; }
      this.remember('learning_cycle_definitions',row.id,id,'missing');
      this.count('learning_cycle_definitions','missing');
      return {id,disposition:'missing',at:row.started_at};
    },{query:'SELECT * FROM active_learning_cycles ORDER BY started_at,id'});
    let parentCache = null;
    const parent = cycleId => {
      if (parentCache?.sourceId === cycleId) return parentCache;
      const mapped = this.known('learning_cycles',cycleId);
      this.require(mapped?.id != null && ['missing','duplicates'].includes(mapped.disposition));
      const source = this.preparedRow?.parent?.row ?? this.donor.db.prepare('SELECT * FROM active_learning_cycles WHERE id=?').get(cycleId);
      this.require(source);
      // A matching, locally recorded root is comparison-only. Only a root
      // accepted from this exact evidence may resume interrupted child import.
      const writable = mapped.disposition === 'missing' || Boolean(this.target.db.prepare(`SELECT 1 FROM recovery_members
        WHERE table_name='learning_cycles' AND record_key=? AND fingerprint=? LIMIT 1`)
        .get(mapped.id,this.fingerprint('learning_cycles',source)));
      return parentCache={sourceId:cycleId,id:mapped.id,writable};
    };
    await this.rows('learning_cycle_samples',row => {
      this.require(Number.isSafeInteger(row.id) && instant(row.sample_at)
        && (decode(row.provenance) === null || object(decode(row.provenance))) && object(decode(row.context)));
      const cycle=parent(row.cycle_id);
      const mapped={cycle_id:cycle.id,sample_at:row.sample_at,provenance:json(this.remap(decode(row.provenance))),context:json(this.remap(decode(row.context)))};
      const old=this.target.db.prepare('SELECT * FROM active_learning_cycle_samples WHERE cycle_id=? AND sample_at=?').get(cycle.id,row.sample_at);
      if(old) return {id:old.id,disposition:same(without(old,['id']),mapped)?'duplicates':'conflicts'};
      if(!cycle.writable) return {id:null,disposition:'conflicts'};
      return {id:this.insert('learning_cycle_samples',mapped),disposition:'missing',at:row.sample_at};
    },{query:'SELECT * FROM active_learning_cycle_samples ORDER BY cycle_id,sample_at,id'});
    await this.rows('learning_cycle_observations',row => {
      this.require(Number.isSafeInteger(row.id) && Number.isSafeInteger(row.ordinal) && row.ordinal>=0
        && instant(row.start_at) && instant(row.end_at) && row.end_at>row.start_at && object(decode(row.payload)));
      const cycle=parent(row.cycle_id),sample=this.known('learning_cycle_samples',row.sample_id);
      this.require(sample?.id != null && ['missing','duplicates'].includes(sample.disposition));
      const group=this.target.db.prepare('SELECT cycle_id,sample_at FROM active_learning_cycle_samples WHERE id=?').get(sample.id);
      this.require(group?.cycle_id === cycle.id && row.end_at <= group.sample_at);
      const mapped={cycle_id:cycle.id,sample_id:sample.id,ordinal:row.ordinal,start_at:row.start_at,end_at:row.end_at,payload:json(this.remap(decode(row.payload)))};
      const old=this.target.db.prepare('SELECT * FROM active_learning_cycle_observations WHERE cycle_id=? AND ordinal=?').get(cycle.id,row.ordinal);
      if(old) return {id:old.id,disposition:same(without(old,['id']),mapped)?'duplicates':'conflicts'};
      if(!cycle.writable) return {id:null,disposition:'conflicts'};
      return {id:this.insert('learning_cycle_observations',mapped),disposition:'missing',at:row.end_at};
    },{query:'SELECT * FROM active_learning_cycle_observations ORDER BY cycle_id,ordinal'});
    await this.rows('events', row => {
      const payload = decode(row.payload);
      this.require(text(row.type) && instant(row.at) && object(payload));
      if (row.type === 'charging-session-check') assertCurrentChargingSessionCheck(payload);
      const mapped = this.remap(payload);
      let old = null;
      for (const candidate of this.target.db.prepare('SELECT * FROM active_events AS events WHERE type=? AND at=? ORDER BY id DESC').iterate(row.type, row.at)) {
        old ??= candidate;
        if (same(decode(candidate.payload), mapped)) return { id: candidate.id, disposition: 'duplicates' };
      }
      if (old) return { id: old.id, disposition: 'conflicts' };
      if (row.type === 'charging-session-check') {
        this.require(instant(payload.start) && instant(payload.end) && payload.end > payload.start);
        const overlap = this.target.db.prepare(`SELECT id FROM active_events AS events WHERE type=? AND json_valid(payload)
          AND json_extract(payload,'$.source')=? AND json_extract(payload,'$.start')<? AND json_extract(payload,'$.end')>? LIMIT 1`)
          .get(row.type, payload.source, payload.end, payload.start);
        if (overlap) return { id: overlap.id, disposition: 'conflicts' };
      }
      return { id: this.insert('events', { type: row.type, at: row.at, payload: json(mapped) }), disposition: 'missing', at: row.at };
    });
    await this.rows('charging_session_keys', row => {
      const value = decode(row.value), event = this.known('events', value?.eventId);
      this.require(/^charging-session-check:[a-f0-9]{64}$/.test(row.key) && object(value)
        && /^[a-f0-9]{64}$/.test(value.fingerprint) && event?.id != null && event.disposition !== 'conflicts');
      if (this.target.getState(row.key)) return { disposition: 'duplicates' };
      this.target.setState(row.key, { ...value, eventId: event.id }); return { disposition: 'missing' };
    }, { query: `SELECT * FROM ${this.donor.recoveryState ?? 'state'} WHERE key LIKE 'charging-session-check:%' ORDER BY key`, map: false, sourceEvidence: false });
    await this.rows('energy_audits', row => {
      this.require(row.signal === 'property_import_energy_counter' && text(row.source) && text(row.device)
        && instant(row.source_time) && instant(row.received_at) && finite(row.value) && row.value >= 0 && flags(decode(row.quality)));
      const old = this.target.db.prepare('SELECT * FROM active_energy_audits AS energy_audits WHERE source=? AND device=? AND signal=? AND source_time=? ORDER BY id DESC LIMIT 1')
        .get(row.source, row.device, row.signal, row.source_time);
      if (old) return { id: old.id, disposition: old.value === row.value ? 'duplicates' : 'conflicts' };
      return { id: this.insert('energy_audits', { ...without(row, ['id']), comparison: null }), disposition: 'missing', at: row.source_time };
    });

  }
  async verifyCycleEvidence() {
    // A crash can leave a durably imported prefix. Resume that prefix on the
    // next attempt, but never publish a header whose promised tape is partial.
    for(const source of this.donor.db.prepare('SELECT * FROM active_learning_cycles ORDER BY id').iterate()) {
      const mapped=this.known('learning_cycles',source.id);
      if(!mapped?.id) continue;
      const admitted=this.target.db.prepare(`SELECT 1 FROM recovery_members WHERE table_name='learning_cycles'
        AND record_key=? AND fingerprint=? LIMIT 1`).get(mapped.id,this.fingerprint('learning_cycles',source));
      const accepted=this.target.db.prepare(`SELECT 1 FROM recovery_provenance WHERE donor_digest=? AND table_name='learning_cycles'
        AND donor_id=? AND target_id=? AND disposition='missing'`).get(this.digest,source.id,mapped.id);
      if(!admitted && !accepted) continue;
      const payload=decode(source.payload);
      try {
        for(const _ of verifyCycleEvidencePages(this.target.db,{id:mapped.id,startedAt:source.started_at,
          observationCount:payload.observationCount,lastSampleAt:payload.lastSample?.timestamp,selected:true})) await this.yieldControl();
      } catch(error) {
        if(error.code!=='database_integrity_failed') throw error;
        throw Object.assign(new Error('Recovered cycle evidence is incomplete. Preserve the source and retry recovery.'),{code:'RECOVERY_INVALID'});
      }
      await this.yieldControl();
    }
  }
  async scanJournal() {
    // Context identity uses timestamp + type, never the machine-local row ID.
    // Samples cover half-open windows; a donor window with any usable master
    // overlap is rejected in full, without invented prorated model inputs.
    for (const row of this.donor.db.prepare(`SELECT * FROM ${this.donor.recoveryJournal ?? 'learning_journal'} WHERE input=? ORDER BY at,id`).iterate(this.input)) {
      let disposition = 'skipped';
      try {
        if (rejectedContribution(this.target,'learning_journal',row,this.donor,this.fingerprint('learning_journal',row))) {
          this.maps.learning_journal.set(row.id, { id: null, disposition: 'conflicts' });
          this.count('learning_journal', 'conflicts', row.at); continue;
        }
        const payload = decode(row.payload), configuration = payload?.configuration;
        let value = payload?.value;
        this.require(object(payload) && object(configuration) && object(value) && instant(row.at)
          && ['sample', 'context', 'episode'].includes(row.kind));
        if (row.algorithm_version !== LEARNING_ALGORITHM) { this.report.model.unsupported++; throw new TypeError('Unsupported donor algorithm'); }
        this.require(decode(row.config_version) === learningVersion(configuration));
        if (value.sensorRevert) {
          const target = this.known('learning_journal', value.sensorRevert.id);
          this.require(row.kind === 'context' && Number.isSafeInteger(value.sensorRevert.id) && value.sensorRevert.id > 0
            && target?.id != null && ['duplicates', 'missing'].includes(target.disposition));
          const reverted = learningJournalRow(this.donor.db, value.sensorRevert.id);
          const change = reverted && decode(reverted.payload).value?.sensorChange;
          this.require(reverted?.input === this.input && reverted.kind === 'context'
            && reverted.algorithm_version === LEARNING_ALGORITHM && change && typeof change === 'object' && !Array.isArray(change));
          value = { ...value, sensorRevert: { ...value.sensorRevert, id: target.id } };
        }
        // Local provenance IDs change when source history is imported and
        // again when a combined journal is published. Compare the resolved
        // references, not coincidentally equal/different machine-local IDs.
        const mapped = this.remap(value, { strict: row.kind !== 'context' });
        if (row.kind === 'episode') {
          const cycle = this.known('learning_cycles', value.id);
          this.require(cycle?.id != null && cycle.disposition !== 'conflicts');
          mapped.id = cycle.id;
        }
        let old = null, identical = false;
        const identity = this.journalIdentity(mapped);
        for (const candidate of this.target.db.prepare('SELECT * FROM learning_journal WHERE input=? AND kind=? AND at=? ORDER BY id DESC')
          .iterate(this.input, row.kind, row.at)) {
          old ??= candidate;
          if (candidate.config_version === row.config_version
            && same(this.journalIdentity(decode(candidate.payload).value), identity)) {
            old = candidate; identical = true; break;
          }
        }
        if (identical) {
          this.maps.learning_journal.set(row.id, { id: old.id, disposition: 'duplicates' }); disposition = 'duplicates';
        } else {
          if (row.kind === 'sample') {
            assertCurrentLearningSample(value);
            const start = value.windowStart, end = value.windowEnd;
            const measured = originalSensorSample(value);
            this.require(instant(start) && instant(end) && end > start && end - start <= LEARNING_WINDOW_MS && end === row.at);
            this.require(finite(measured.indoorC) && finite(measured.outdoorC) && flags(measured.quality ?? [])
              && !(measured.quality ?? []).some(flag => /missing|invalid|stale|unavailable|failed/.test(flag)));
            const overlap = this.target.db.prepare(`SELECT 1 FROM learning_journal WHERE input=? AND kind='sample' AND at>? AND at<?
              AND json_valid(payload) AND json_extract(payload,'$.value.sensorInputVersion')=1
              AND json_type(payload,'$.value.inputSegments')='array' AND json_type(payload,CASE
                WHEN json_type(payload,'$.value.measurementInputs')='object'
                THEN '$.value.measurementInputs.indoorC' ELSE '$.value.indoorC' END) IN ('integer','real')
              AND json_type(payload,CASE
                WHEN json_type(payload,'$.value.measurementInputs')='object'
                THEN '$.value.measurementInputs.outdoorC' ELSE '$.value.outdoorC' END) IN ('integer','real')
              AND NOT EXISTS (SELECT 1 FROM json_each(learning_journal.payload,CASE
                WHEN json_type(payload,'$.value.measurementInputs')='object'
                THEN '$.value.measurementInputs.quality' ELSE '$.value.quality' END) q
                WHERE q.value LIKE '%missing%' OR q.value LIKE '%invalid%' OR q.value LIKE '%stale%'
                  OR q.value LIKE '%unavailable%' OR q.value LIKE '%failed%')
              AND json_extract(payload,'$.value.windowStart')<?
              AND json_extract(payload,'$.value.windowEnd')>? LIMIT 1`)
              .get(this.input, start, end+LEARNING_WINDOW_MS, end, start);
            if (overlap) { disposition = 'conflicts'; this.maps.learning_journal.set(row.id, { id: old?.id ?? null, disposition }); }
            else {
              // Master conflicts in resolved provenance cannot sneak in through
              // a donor model. Exclude such inputs rather than inventing them.
              this.journal.push({ row, payload: { ...payload, value: mapped }, replacesMissing: old?.id ?? null });
              disposition = 'missing'; this.report.model.acceptedSamples++;
            }
          } else if (old) { disposition = 'conflicts'; this.maps.learning_journal.set(row.id, { id: old.id, disposition }); }
          else if (row.kind === 'episode') {
            this.journal.push({ row, payload: { ...payload, value: mapped } }); disposition = 'missing';
          } else {
            this.journal.push({ row, payload: { ...payload, value: mapped } }); disposition = 'missing';
          }
          if (disposition === 'missing') this.maps.learning_journal.set(row.id, { id: -row.id, disposition });
        }
      } catch (error) { if (!(error instanceof TypeError || error instanceof SyntaxError)) throw error; }
      this.count('learning_journal', disposition, row.at);
      if (++this.processed % 64 === 0) { this.progress({ phase: 'importing', processed: this.processed }); await this.yieldControl(); }
    }
    if (this.journal.length || this.report.tables.find(row => row.name === 'fireplace_events')?.missing)
      this.report.model.status = 'rebuild-required';
  }
  journalIdentity(value) {
    const result = structuredClone(value);
    const source = id => this.target.db.prepare('SELECT COALESCE(source_entry_id,id) id FROM learning_journal_entries WHERE id=?').get(id)?.id ?? id;
    const visit = node => {
      if (!node || typeof node !== 'object') return;
      for (const [key, item] of Object.entries(node)) {
        if (key === 'journal' && Array.isArray(item)) node[key] = item.map(source);
        else if (key === 'sensorRevert' && object(item)) node[key] = { ...item, id: source(item.id) };
        else visit(item);
      }
    };
    // Published epochs use direct immutable source pointers. Resolve only for
    // comparison: neither original journal bytes nor their references change.
    visit(result);
    return result;
  }
  async run() {
    await this.imports(); await this.snapshots(); await this.observations(); await this.pendingEnergy();
    await this.manual(); await this.evidence(); await this.verifyCycleEvidence(); await this.scanJournal();
    this.report.unsupported = ['charging_reports', 'charging_report_events', 'charging_report_contexts'].map(table => ({
      name: table, count: this.donor.incremental ? this.donor.db.prepare('SELECT COUNT(*) count FROM recovery_source_keys WHERE table_name=?').get(table).count : this.donor.db.prepare(`SELECT COUNT(*) count FROM ${table}`).get().count,
      reason: 'Saved charging reports are not included in history recovery.' })).filter(row => row.count > 0);
    return this.report;
  }
}
