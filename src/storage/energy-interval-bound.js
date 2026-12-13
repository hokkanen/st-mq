import { readCheckpoint, checkpointAt, matchingCheckpoint } from './journal.js';
import { ENERGY_SIGNALS } from '../domain/history-series.js';

// The longest recorded native energy interval (source clock minus numeric
// interval start) across all energy signals. A row ending after a boundary
// that started before another boundary must end within this duration of it, so
// the value bounds energy reads exactly; it is derived from recorded rows,
// never assumed. One value for every group keeps its single index pass cheap.
// Rows without a numeric start fail every energy reader's interval checks and
// are not counted.
const GEOMETRY = "json_extract(CASE WHEN json_valid(raw) THEN raw ELSE '{}' END,'$.intervalStart')";
const NATIVE_ENERGY = `signal IN (${ENERGY_SIGNALS.map(signal => `'${signal}'`).join(',')}) AND import_id IS NULL`;
const NUMERIC = `typeof(${GEOMETRY}) IN ('integer','real')`;
// Each native step reads at most one window of interval starts or IDs.
const START_WINDOW = 3 * 86_400_000, ID_WINDOW = 32_768, BATCH = 128;

// Every observation change after the cached checkpoint must insert a new row
// above its ID. A changed, removed or reinserted lower row needs a rebuild.
function appendedSince(db, sequence, head, after) {
  const changes = db.prepare(`SELECT sequence,ordinal,record_key,json_extract(payload,'$.beforeHash') before_hash
    FROM journal_changes WHERE sequence>=? AND (sequence>? OR ordinal>?) AND sequence<=? AND table_name='observations'
    ORDER BY sequence,ordinal LIMIT ${BATCH}`);
  let ordinal = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const rows = changes.all(sequence, sequence, ordinal, head);
    if (!rows.length) return true;
    for (const row of rows) {
      let id; try { [id] = JSON.parse(row.record_key); } catch { return false; }
      if (row.before_hash !== null || !Number.isSafeInteger(id) || id <= after) return false;
    }
    sequence = rows.at(-1).sequence; ordinal = rows.at(-1).ordinal;
  }
}

function build(db, last) {
  let duration = 0;
  const edge = order => db.prepare(`SELECT ${GEOMETRY} at FROM observations INDEXED BY observations_energy_geometry
    WHERE ${NATIVE_ENERGY} AND ${NUMERIC} AND id<=? ORDER BY ${GEOMETRY} ${order} LIMIT 1`).get(last)?.at;
  const low = edge('ASC'), high = edge('DESC');
  if (low === undefined) return duration;
  const window = db.prepare(`SELECT max(source_time-${GEOMETRY}) d FROM observations INDEXED BY observations_energy_geometry
    WHERE ${NATIVE_ENERGY} AND ${GEOMETRY}>=? AND ${GEOMETRY}<? AND ${NUMERIC} AND id<=?`);
  for (let start = low; start <= high; start += START_WINDOW) {
    const d = window.get(start, start + START_WINDOW, last)?.d;
    if (d !== null && d !== undefined && d > duration) duration = d;
  }
  return duration;
}

function extend(db, duration, after, last) {
  const window = db.prepare(`SELECT max(source_time-${GEOMETRY}) d FROM observations INDEXED BY observations_signal_id
    WHERE signal=? AND id>? AND id<=? AND import_id IS NULL AND ${NUMERIC}`);
  for (let from = after; from < last; from += ID_WINDOW) for (const signal of ENERGY_SIGNALS) {
    const d = window.get(signal, from, Math.min(last, from + ID_WINDOW))?.d;
    if (d !== null && d !== undefined && d > duration) duration = d;
  }
  return duration;
}

/** Return the current { head, after, duration } of a journaled database,
 * reusing a cached value only when the journal proves that history since its
 * checkpoint merely appended observations above its ID. Returns null for a
 * source without a transaction journal; callers then read unbounded. The
 * highest ID is read before the checkpoint, so a later commit appears only as
 * rows above it, which the next extension reads. */
export function energyIntervalBound(db, cached = null) {
  const last = db.prepare('SELECT max(id) id FROM observations').get().id ?? 0;
  let head;
  try { head = readCheckpoint(db); } catch { return null; }
  const reusable = cached && cached.head.databaseId === head.databaseId && last >= cached.after
    && matchingCheckpoint(checkpointAt(db, cached.head.sequence), cached.head)
    && appendedSince(db, cached.head.sequence, head.sequence, cached.after);
  if (reusable && cached.head.sequence === head.sequence && cached.after === last) return cached;
  return { head, after: last, duration: reusable ? extend(db, cached.duration, cached.after, last) : build(db, last) };
}
