import { parentPort, workerData } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { yieldToController as yieldTurn } from './scheduler.js';
import { storageStep } from '../storage/worker-admission.js';
import { Store } from '../storage/store.js';
import { RECOVERABLE_TABLES } from '../storage/schema.js';
import { selectedHistory, recoverySource, recoveryEvidenceVersion, recoveryCoverageEvidence } from './ledger.js';
import { applyLearningRecord, sealLearningCheckpoint, learningVersion, LEARNING_ALGORITHM } from '../app/committed-learning.js';
import { fireplaceLearningContext } from '../app/fireplace-inputs.js';
import { sensorRevision } from '../app/sensor-inputs.js';
import { HistoryMerge } from './merge.js';
import { laterObservation, compatiblePendingStates, coverageAfter, compatibleCoverage, publicationRestorationProof } from './restoration-evidence.js';
import { recoveryFailure } from './errors.js';
import { RECOVERY_MODEL_TIME } from './dependencies.js';
import { findLearningPrefix, retainLearningPrefix, prefixSourceId, withPrefixRevisions } from './learning-prefix.js';
import { projectedSensorContext } from './state.js';
import { recoveryRevisionImpact } from './impact-report.js';
import { coefficientProjectionAt, readCoefficientCoverage, createCoefficientGeneration, appendCoefficientEvents, discardCoefficientGeneration } from '../storage/coefficient-history.js';
import { projectCoefficientTransition, compactCoefficientProjection } from '../domain/coefficient-projection.js';

const previewOnly = workerData.mode === 'revision-preview';
parentPort.postMessage({ type: 'progress', phase: 'validating', processed: 0 });
const store = storageStep(()=>new Store(workerData.masterPath, { readOnly: previewOnly,
  managedCheckpoints:workerData.managedCheckpoints,storageAdmission:storageStep }));
store.db.exec('PRAGMA temp_store=FILE; PRAGMA temp.cache_size=-8192;');
if (previewOnly) {
  // SQLite opened MAIN read-only. Permit private TEMP writes while retaining a
  // pinned source read transaction; a review never copies the historical DB.
  store.db.exec(`PRAGMA query_only=OFF; BEGIN;
    CREATE TEMP TABLE recovery_exclusions (
      generation TEXT NOT NULL,table_name TEXT NOT NULL,record_key TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT 'rejected',PRIMARY KEY(generation,table_name,record_key)) WITHOUT ROWID;
    INSERT INTO temp.recovery_exclusions SELECT * FROM main.recovery_exclusions
      WHERE generation=(SELECT generation FROM main.history_selection WHERE id=1);`);
  store.transaction = callback => callback();
}
const db = store.db, input = workerData.input;
const generation = randomUUID();
let epoch = `revision:${generation}`, modelChanged = true;
const decode = row => ({ id: row.id, key: row.key, kind: row.kind, at: row.at,
  algorithmVersion: row.algorithm_version, configVersion: row.config_version === null ? null : JSON.parse(row.config_version),
  forecastVersion: row.forecast_version === null ? null : JSON.parse(row.forecast_version), payload: JSON.parse(row.payload) });
const fail = (message, code) => { throw Object.assign(new Error(message), { public: true, code }); };
const head = () => store.learningJournalHead(input);
const selection = selectedHistory(store), sourceEpoch = store.learningEpoch(input);
const sourceFireplace = fireplaceLearningContext(store, input).fireplaceRevision, sourceSensor = sensorRevision(store, input);
let sourceHead = head(), checkpoint = null, prefix = null, prefixCheckpoint = null, report, source, processed = 0, busy = false, closed = false;
let coefficientGeneration = null, coefficientSource = null, coefficients = null;
let restorationToken = null, restorationVerified = null;
const pendingStates = source => source.db.prepare("SELECT key,value FROM state WHERE key GLOB 'recorder:energy:*' ORDER BY key").all();
const observationHead = source => source.db.prepare('SELECT COALESCE(MAX(id),0) n FROM observations').get().n;
const excluded = db.prepare('SELECT 1 FROM recovery_exclusions WHERE generation=? AND table_name=? AND record_key=?');
const exclude = db.prepare('INSERT OR IGNORE INTO recovery_exclusions(generation,table_name,record_key) VALUES(?,?,?)');
const conflict = db.prepare("INSERT INTO recovery_exclusions(generation,table_name,record_key,reason) VALUES(?,?,?,'conflict') ON CONFLICT DO UPDATE SET reason='conflict'");
const rootId = id => db.prepare('SELECT COALESCE(source_entry_id,id) id FROM learning_journal_entries WHERE id=?').get(id)?.id ?? id;
const hidden = (table, id) => id != null && Boolean(excluded.get(generation, table, String(table === 'learning_journal' ? rootId(id) : id)));
let progressAt = 0, progressPhase = null;
const progress = (phase, values = {}) => {
  if (Date.now() - progressAt < 100 && phase === progressPhase && values.processed !== values.total) return;
  parentPort.postMessage({ type: 'progress', phase, processed,
    ...(phase === 'checking' ? { unit: 'records' } : {}), ...values });
  progressAt = Date.now(); progressPhase = phase;
};
const publishedRoot = `(e.epoch='original' OR e.epoch=?
  OR EXISTS(SELECT 1 FROM recovery_runs r WHERE r.epoch=e.epoch AND r.status='complete')
  OR EXISTS(SELECT 1 FROM recovery_decisions d WHERE d.epoch=e.epoch)
  OR EXISTS(SELECT 1 FROM recovery_members m WHERE m.table_name='learning_journal' AND m.record_key=CAST(e.id AS TEXT)))`;

function assertSource() {
  if (selectedHistory(store) !== selection || store.learningEpoch(input) !== sourceEpoch)
    fail('Selected history changed. Review this recovery again.');
  // The temporary views select the proposed fireplace history. Read the actual
  // source through an independent connection when checking concurrent edits.
  const current = new Store(workerData.masterPath, { readOnly: true });
  try {
    if (fireplaceLearningContext(current, input).fireplaceRevision !== sourceFireplace || sensorRevision(current, input) !== sourceSensor)
      fail('Source corrections changed. Review this recovery again.');
  } finally { current.close(); }
}

function selectProposedViews() {
  // Temporary views affect only this worker's read interpretation. Live charts,
  // control and other readers keep the previously published selection.
  for (const table of RECOVERABLE_TABLES) {
    const sql=db.prepare("SELECT sql FROM main.sqlite_schema WHERE type='view' AND name=?").get(`active_${table}`).sql;
    db.exec(sql.replace(/^CREATE VIEW/i,'CREATE TEMP VIEW')
      .replaceAll('(SELECT generation FROM history_selection WHERE id=1)',`'${generation}'`));
  }
}

async function prepareSelection() {
  progress('checking',{processed:0,unit:'records'});
  const operation = db.prepare('SELECT * FROM history_recoveries WHERE id=? AND input=?').get(workerData.recoveryId, input);
  if (!operation || typeof workerData.active !== 'boolean') fail('Choose an existing recovery.');
  if (Boolean(operation.active) === workerData.active) fail('This recovery already has the selected state.');
  let rejectedAfter = '';
  for (;;) {
    const rejectedRows = db.prepare('SELECT id FROM history_recoveries WHERE CASE WHEN id=? THEN ? ELSE active END=0 AND id>? ORDER BY id LIMIT 64')
      .all(operation.id, Number(workerData.active), rejectedAfter);
    if (!rejectedRows.length) break;
    for (const rejected of rejectedRows) {
      let table = '', key = '';
      for (;;) {
        const rows = db.prepare(`SELECT table_name,record_key FROM recovery_members WHERE recovery_id=?
          AND (table_name,record_key)>(?,?) ORDER BY table_name,record_key LIMIT 128`).all(rejected.id, table, key);
        if (!rows.length) break;
        store.transaction(() => { for (const row of rows) {
          if (!['provider_snapshot_contents', 'imports'].includes(row.table_name)) exclude.run(generation, row.table_name, row.record_key);
          table = row.table_name; key = row.record_key;
        } });
        await yieldTurn();
      }
      rejectedAfter = rejected.id;
    }
  }
  // Content-addressed blobs and CSV container metadata remain when another
  // source refers to them. Their rejected observations/fetches/rows are excluded.
  let conflictTable = '', conflictKey = '';
  for (;;) {
    const rows = db.prepare(`SELECT x.table_name,x.record_key FROM recovery_exclusions x
      WHERE x.generation=? AND x.reason='conflict' AND (x.table_name,x.record_key)>(?,?)
      AND EXISTS(SELECT 1 FROM recovery_members m JOIN history_recoveries r ON r.id=m.recovery_id
        WHERE m.table_name=x.table_name AND m.record_key=x.record_key AND r.id<>? AND r.active=1)
      ORDER BY x.table_name,x.record_key LIMIT 128`).all(selection, conflictTable, conflictKey, operation.id);
    if (!rows.length) break;
    store.transaction(() => { for (const row of rows) {
      conflict.run(generation, row.table_name, row.record_key); conflictTable = row.table_name; conflictKey = row.record_key;
    } });
    await yieldTurn();
  }
  selectProposedViews();
  // A reverted gap may since have acquired independent local evidence. Current
  // records keep precedence when restoring, including full phase-energy cohorts.
  if (workerData.active) {
    restorationToken = restorationVerified = await restorationConflicts({ apply: true });
  }
  for (const [table, parent, field] of [['recorder_coverage', 'observations', 'observation_id'], ['fireplace_events', 'fireplace_events', 'target_id']]) {
    let after = 0;
    for (;;) {
      const rows = db.prepare(`SELECT r.id FROM ${table} r JOIN recovery_exclusions x ON x.table_name=?
        AND x.record_key=CAST(r.${field} AS TEXT) WHERE x.generation=? AND r.id>? ORDER BY r.id LIMIT 128`).all(parent, generation, after);
      if (!rows.length) break;
      store.transaction(() => { for (const row of rows) { exclude.run(generation, table, String(row.id)); after = row.id; } });
      await yieldTurn();
    }
  }
  await scanDependencies();
  await invalidateAssessments();
  await checkOtherInputs();
  const tables = db.prepare(`SELECT table_name name,COUNT(*) count FROM recovery_exclusions WHERE generation=?
    AND NOT EXISTS(SELECT 1 FROM recovery_exclusions old WHERE old.generation=?
      AND old.table_name=recovery_exclusions.table_name AND old.record_key=recovery_exclusions.record_key)
    GROUP BY table_name`).all(workerData.active ? selection : generation, workerData.active ? generation : selection);
  const saved = operation.report ? JSON.parse(operation.report) : {};
  report = { recoveryId: operation.id, active: workerData.active, source: recoverySource(JSON.parse(operation.source)),
    sourceSelection: selection, sourceEpoch, sourceHead, sourceFireplace, sourceSensor,
    decisionHead: db.prepare('SELECT COALESCE(MAX(id),0) n FROM recovery_decisions').get().n,
    contributionHead: db.prepare('SELECT COUNT(*) n FROM recovery_members').get().n,
    conflictVersion: restorationToken?.token ?? null,
    period: saved.period ?? { from: null, to: null }, tables,
    counts: { affected: tables.reduce((sum, row) => sum + row.count, 0) }, model: { status: 'rebuild-required' } };
  report.impact = await recoveryRevisionImpact({ db, recoveryId: operation.id, generation, selection,
    active: workerData.active, tables });
  modelChanged = tables.some(row => ['learning_journal','fireplace_events'].includes(row.name));
  report.model.status = modelChanged ? 'rebuild-required' : 'unchanged';
  report.previewId = learningVersion(report);
}

async function scanDependencies() {
  // Walk structural and evidence edges in bounded batches. A sample's source
  // can invalidate a completed episode even though the episode header no
  // longer embeds that sample. Keep original cycle evidence; invalidate its
  // assessment and any journal decisions that used the affected cycle.
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS recovery_affected_sources(
    table_name TEXT NOT NULL,record_key TEXT NOT NULL,visited INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(table_name,record_key)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS temp.recovery_affected_unvisited ON recovery_affected_sources(visited,table_name,record_key);
    `);
  db.prepare(`INSERT OR IGNORE INTO recovery_affected_sources(table_name,record_key)
    SELECT table_name,record_key FROM recovery_exclusions WHERE generation=? AND table_name<>'cycle_assessments'`).run(generation);
  const add=db.prepare(`INSERT OR IGNORE INTO recovery_affected_sources(table_name,record_key)
    SELECT owner_table,owner_key FROM recovery_dependencies WHERE source_table=? AND source_key=?`);
  for(;;) {
    const rows=db.prepare('SELECT table_name,record_key FROM recovery_affected_sources WHERE visited=0 LIMIT 64').all();
    if(!rows.length) {
      // Existing affected rows can gain new dependants during live catch-up.
      // Discover only unseen owners; an unchanged scan needs no writer yield.
      const added=db.prepare(`INSERT OR IGNORE INTO recovery_affected_sources(table_name,record_key)
        SELECT d.owner_table,d.owner_key FROM recovery_affected_sources a JOIN recovery_dependencies d
        ON d.source_table=a.table_name AND d.source_key=a.record_key
        WHERE NOT EXISTS(SELECT 1 FROM recovery_affected_sources known WHERE known.table_name=d.owner_table AND known.record_key=d.owner_key)`).run().changes;
      if(!added) break;
      continue;
    }
    store.transaction(()=>{for(const row of rows) {
      add.run(row.table_name,row.record_key);
      db.prepare('UPDATE recovery_affected_sources SET visited=1 WHERE table_name=? AND record_key=?').run(row.table_name,row.record_key);
    }});
    progress('checking');await yieldTurn();
  }
  let after=0;
  for(;;) {
    const rows=db.prepare(`SELECT e.id FROM recovery_affected_sources a JOIN learning_journal_entries e
      ON e.id=CAST(a.record_key AS INTEGER) WHERE a.table_name='learning_journal' AND e.input=?
      AND e.source_entry_id IS NULL AND e.id>? AND ${publishedRoot}
      AND NOT EXISTS(SELECT 1 FROM recovery_exclusions x WHERE x.generation=? AND x.table_name='learning_journal' AND x.record_key=a.record_key)
      ORDER BY e.id LIMIT 64`).all(input,after,sourceEpoch,generation);
    if(!rows.length) break;
    store.transaction(()=>{for(const row of rows) {exclude.run(generation,'learning_journal',String(row.id));after=row.id;processed++;}});
    progress('checking');await yieldTurn();
  }
}

async function checkOtherInputs() {
  const row = db.prepare(`SELECT 1 FROM recovery_affected_sources a
    JOIN learning_journal_entries e ON e.id=CAST(a.record_key AS INTEGER)
    WHERE a.table_name='learning_journal' AND e.input<>?
      AND (e.epoch=COALESCE((SELECT epoch FROM learning_epochs WHERE input=e.input),'original')
        OR EXISTS(SELECT 1 FROM learning_journal_all selected WHERE (selected.source_entry_id=e.id OR selected.id=e.id)
          AND selected.input=e.input AND selected.epoch=COALESCE((SELECT epoch FROM learning_epochs WHERE input=e.input),'original')))
    LIMIT 1`).get(input);
  if (row) fail('This recovery affects saved learning in another input. Keep it active or use a separate database for that input.',
    'recovery_other_input');
}

async function invalidateAssessments() {
  // Catch-up can revisit this scan while learning keeps advancing. Previously
  // invalidated assessments need no further batch or yield in this generation.
  const earliest = db.prepare(`SELECT MIN(e.at) at FROM recovery_exclusions x
    JOIN learning_journal_entries e ON e.id=CAST(x.record_key AS INTEGER)
    WHERE x.generation=? AND x.table_name='learning_journal' AND e.input=?`).get(generation,input).at;
  let after = '';
  for (;;) {
    const rows = db.prepare(`WITH affected(id) AS (
      SELECT record_key FROM recovery_affected_sources WHERE table_name='learning_cycles'
      UNION SELECT d.owner_key FROM recovery_exclusions x JOIN recovery_dependencies d
        ON d.source_table=x.table_name AND d.source_key=x.record_key
        WHERE x.generation=? AND d.owner_table='learning_cycles'
      UNION SELECT d.source_key FROM recovery_exclusions x JOIN recovery_dependencies d
        ON d.owner_table=x.table_name AND d.owner_key=x.record_key
        WHERE x.generation=? AND x.table_name='learning_journal' AND d.source_table='learning_cycles'
      UNION SELECT id FROM learning_cycles WHERE input=? AND ? IS NOT NULL
        AND ${RECOVERY_MODEL_TIME}>=? AND EXISTS(SELECT 1 FROM learning_cycle_definitions d
          WHERE d.id=learning_cycles.id AND json_type(d.payload,'$.plan.model')='object'))
      SELECT c.id FROM affected a JOIN learning_cycles c ON c.id=a.id
      WHERE c.input=? AND c.id>? AND NOT EXISTS(SELECT 1 FROM recovery_exclusions done
        WHERE done.generation=? AND done.table_name='cycle_assessments' AND done.record_key=c.id)
      ORDER BY c.id LIMIT 64`).all(generation,generation,input,earliest,earliest,input,after,generation);
    if (!rows.length) break;
    store.transaction(() => { for (const row of rows) { exclude.run(generation,'cycle_assessments',row.id); after=row.id; } });
    await yieldTurn();
  }
}

async function restorationConflicts({ apply = false } = {}) {
  const current = new Store(workerData.masterPath, { readOnly: true });
  // One consistent source snapshot makes this digest meaningful even while
  // the recorder continues to append independent observations.
  current.db.exec('BEGIN');
  try {
    const merge = new HistoryMerge({ target: current, donor: current, donorDigest: '', input });
    // Seek each recovered row by ID. Joining on the text key instead reads the
    // whole observation history to reach a short recovery at its end.
    db.exec(`CREATE TEMP TABLE IF NOT EXISTS revision_observations(id INTEGER PRIMARY KEY);
      DELETE FROM revision_observations;`);
    db.prepare(`INSERT INTO revision_observations SELECT CAST(record_key AS INTEGER) FROM recovery_members
      WHERE recovery_id=? AND table_name='observations'`).run(workerData.recoveryId);
    const members = after => db.prepare(`SELECT o.* FROM temp.revision_observations m CROSS JOIN observations o ON o.id=m.id
      WHERE m.id>? ORDER BY m.id LIMIT 64`).all(after);
    // Conflicts need only whether recorded intervals overlap. Answer all
    // recovered intervals with one scan per stream in this same snapshot.
    const overlaps = merge.recordedOverlaps();
    for (let after = 0, rows; (rows = members(after)).length; after = rows.at(-1).id) {
      for (const row of rows)
        if (!current.db.prepare('SELECT 1 FROM active_observations WHERE id=?').get(row.id))
          overlaps.add(row, row.raw === null ? null : JSON.parse(row.raw));
      await yieldTurn();
    }
    const recordedOverlap = overlaps.finish();
    let after = 0, token = null, maximumAt = -Infinity;
    for (;;) {
      const rows = members(after);
      if (!rows.length) break;
      for (const row of rows) {
        // Every overlap predicate is bounded by a source or receipt clock in
        // the recovered row. Future live evidence can be verified as a suffix
        // without rescanning all these immutable contributions.
        const raw = row.raw === null ? null : JSON.parse(row.raw);
        maximumAt = Math.max(maximumAt, row.received_at, row.source_time ?? -Infinity,
          Number.isFinite(raw?.intervalEnd) ? raw.intervalEnd : -Infinity);
        const own = current.db.prepare('SELECT 1 FROM active_observations WHERE id=?').get(row.id);
        const old = own ? null : merge.observationOverlap(row, raw, { pendingAt: merge.now, recordedOverlap });
        if (apply && old) {
          const rejected = [row.id];
          if (/^(property|ev1|ev2)_energy_l[123]$/.test(row.signal)) {
            for (const peer of db.prepare(`SELECT id FROM observations WHERE source=? AND device=?
              AND signal IN (?,?,?) AND source_time IS ? AND received_at=?`).iterate(row.source, row.device,
                ...[1,2,3].map(n => row.signal.replace(/l[123]$/, `l${n}`)), row.source_time, row.received_at))
              rejected.push(peer.id);
          }
          store.transaction(() => { for (const id of rejected) conflict.run(generation, 'observations', String(id)); });
        }
        token = learningVersion({ previous: token, id: row.id, conflicting: Boolean(old) });
        after = row.id;
      }
      await yieldTurn();
    }
    return { token, version: recoveryEvidenceVersion(current, { now: merge.now }), observationHead: observationHead(current),
      pendingStates: pendingStates(current), pendingAt: merge.now, coverage: recoveryCoverageEvidence(current), maximumAt };
  } finally { current.close(); }
}

async function laterCoverage(current, previous, next, maximumAt) {
  if (!compatibleCoverage(current, previous, next, maximumAt)) return false;
  let cursor = previous.head;
  for (;;) {
    const rows = current.db.prepare('SELECT id,start_at,end_at FROM recorder_coverage WHERE id>? AND id<=? ORDER BY id LIMIT 64')
      .all(cursor, next.head);
    if (!rows.length) return true;
    if (!rows.every(row => coverageAfter(row, maximumAt))) return false;
    if (rows.length < 64) return true;
    cursor = rows.at(-1).id; await yieldTurn();
  }
}

async function verifyRestoration() {
  const previous = restorationVerified, current = new Store(workerData.masterPath, { readOnly: true });
  current.db.exec('BEGIN');
  let tail = null;
  try {
    const pendingAt = Date.now();
    const version = recoveryEvidenceVersion(current, { now: pendingAt });
    if (version === previous.version) return previous;
    const states = pendingStates(current);
    let later = compatiblePendingStates(previous, states, pendingAt);
    const coverage = recoveryCoverageEvidence(current);
    if (later) later = await laterCoverage(current, previous.coverage, coverage, previous.maximumAt);
    let cursor = previous.observationHead, checked = 0;
    while (later) {
      const rows = current.db.prepare('SELECT id,source_time,received_at,raw FROM observations WHERE id>? ORDER BY id LIMIT 64').all(cursor);
      if (!rows.length) break;
      later = rows.every(row => laterObservation(row, previous.maximumAt)); cursor = rows.at(-1).id;
      checked += rows.length;
      progress('catching-up', { processed: checked, unit: 'records' });
      // The pinned final short page is complete. Yield between full batches,
      // before more work, rather than needlessly ageing this completed proof.
      if (!later || rows.length < 64) break;
      await yieldTurn();
    }
    if (later) tail = { ...previous, version, observationHead: observationHead(current), pendingStates: states, pendingAt, coverage };
  } finally { current.close(); }
  // Backdated, overlapping or unknown evidence requires the full conservative
  // check. Keep its exact verified snapshot boundary: a later retry then checks
  // only what arrived during this scan, never guesses a newer version token.
  restorationVerified = tail ?? await restorationConflicts();
  return restorationVerified;
}

async function buildProjection() {
  processed = 0; progress('projecting', { processed: 0, unit: 'entries' });
  db.exec('CREATE TEMP TABLE revision_map(original INTEGER PRIMARY KEY,projected INTEGER NOT NULL)');
  const changed=db.prepare(`SELECT MIN(CASE WHEN json_type(e.payload,'$.value.sensorRevert')='object'
      THEN MIN(e.at,COALESCE(target.at,${Number.MIN_SAFE_INTEGER})) ELSE e.at END) earliest
    FROM recovery_exclusions x JOIN learning_journal_entries e ON e.id=CAST(x.record_key AS INTEGER)
    LEFT JOIN learning_journal_entries target ON target.id=json_extract(e.payload,'$.value.sensorRevert.id')
    WHERE x.generation IN (?,?) AND x.table_name='learning_journal' AND e.input=?
      AND NOT EXISTS(SELECT 1 FROM recovery_exclusions other WHERE other.generation=CASE WHEN x.generation=? THEN ? ELSE ? END
        AND other.table_name=x.table_name AND other.record_key=x.record_key)`).get(selection,generation,input,selection,generation,selection);
  const fireplace=db.prepare(`SELECT MIN(CASE WHEN e.kind='remove' THEN p.at ELSE e.at END) earliest
    FROM recovery_exclusions x JOIN fireplace_events e ON e.id=CAST(x.record_key AS INTEGER)
    LEFT JOIN fireplace_events p ON p.id=e.target_id
    WHERE x.generation IN (?,?) AND x.table_name='fireplace_events' AND e.input=?
      AND NOT EXISTS(SELECT 1 FROM recovery_exclusions other WHERE other.generation=CASE WHEN x.generation=? THEN ? ELSE ? END
        AND other.table_name=x.table_name AND other.record_key=x.record_key)`).get(selection,generation,input,selection,generation,selection);
  prefix=await findLearningPrefix(store,{input,epoch:sourceEpoch,
    earliest:Math.min(changed.earliest??Infinity,fireplace.earliest??Infinity),
    fireplaceRevision:sourceFireplace,sensorRevision:sourceSensor});
  coefficientSource=readCoefficientCoverage(store,{input,epoch:sourceEpoch});
  if(prefix&&(!coefficientSource||coefficientSource.cursor<prefix.cursor))prefix=null;
  coefficients=coefficientProjectionAt(store,{input,epoch:sourceEpoch,
    generation:coefficientSource?.generation,cursor:prefix?.cursor??0});
  retainLearningPrefix(store,{input,epoch,prefix}); checkpoint=prefix?.checkpoint??null;

  // Only original payloads participate, including new live records written in
  // later epochs. Compact copied ordering references never become new evidence.
  // The restored entries themselves can be newer than the selected head when no
  // learning was recorded since their recovery.
  let cursor = null;
  for (;;) {
    const rows = db.prepare(`SELECT e.*,CASE kind WHEN 'context' THEN 0 WHEN 'sample' THEN 1 ELSE 2 END rank
      FROM learning_journal_entries e WHERE input=? AND at>=? AND source_entry_id IS NULL
      AND (id<=? OR EXISTS(SELECT 1 FROM recovery_members own WHERE own.recovery_id=? AND own.table_name='learning_journal'
        AND own.record_key=CAST(e.id AS TEXT)))
      AND NOT EXISTS(SELECT 1 FROM recovery_exclusions x WHERE x.generation=? AND x.table_name='learning_journal' AND x.record_key=CAST(e.id AS TEXT))
      AND ${publishedRoot}
      AND (? IS NULL OR (at,CASE kind WHEN 'context' THEN 0 WHEN 'sample' THEN 1 ELSE 2 END,id)>(?,?,?))
      ORDER BY at,rank,id LIMIT 64`).all(input, prefix?.at??Number.MIN_SAFE_INTEGER, sourceHead, workerData.recoveryId, generation, sourceEpoch, cursor?.at ?? null, cursor?.at ?? 0, cursor?.rank ?? 0, cursor?.id ?? 0);
    if (!rows.length) break;
    store.transaction(() => { for (const row of rows) { stage(row); cursor = row; } });
    progress('projecting', { unit: 'entries' }); await yieldTurn();
  }
  await remapAndReplay();
}

function stage(row) {
  if(prefixSourceId(store,{input,epoch:sourceEpoch,prefix,id:row.id})!==undefined) return;
  if (row.algorithm_version !== LEARNING_ALGORITHM) fail('Unsupported learning history cannot be reconstructed.');
  const duplicate = db.prepare(`SELECT map.projected FROM recovery_members original
    JOIN recovery_members accepted ON accepted.table_name=original.table_name AND accepted.fingerprint=original.fingerprint
    JOIN revision_map map ON CAST(map.original AS TEXT)=accepted.record_key
    WHERE original.table_name='learning_journal' AND original.record_key=? LIMIT 1`).get(String(row.id));
  if (duplicate) {
    db.prepare('INSERT INTO revision_map(original,projected) VALUES(?,?)').run(row.id, duplicate.projected);
    return;
  }
  // Recoveries can replace a missing local placeholder. Prefer the usable
  // accepted window while it is active, restoring the original on reversal.
  if (row.kind === 'sample') {
    const sample = JSON.parse(row.payload).value;
    const usable = value => {
      const m = value.measurementInputs ?? value;
      return Number.isFinite(m.indoorC) && Number.isFinite(m.outdoorC)
        && !(m.quality ?? []).some(flag => /missing|invalid|unavailable|stale|failed/.test(flag));
    };
    const selected = db.prepare("SELECT * FROM learning_journal WHERE input=? AND kind='sample' AND at=? ORDER BY id DESC LIMIT 1").get(input, row.at);
    if (selected && rootId(selected.id) !== row.id && !hidden('learning_journal', selected.id)
      && usable(JSON.parse(selected.payload).value)) return;
    const old = db.prepare("SELECT * FROM learning_journal_all WHERE epoch=? AND input=? AND kind='sample' AND at=?").get(epoch, input, row.at);
    if (old) {
      if (usable(JSON.parse(old.payload).value) || !usable(sample)) return;
      db.prepare('DELETE FROM revision_map WHERE projected=?').run(old.id);
      db.prepare('DELETE FROM learning_journal_entries WHERE id=? AND epoch=?').run(old.id, epoch);
    }
  }
  const first = !prefix && !db.prepare('SELECT 1 FROM revision_map LIMIT 1').get();
  let payload = JSON.parse(row.payload);
  // If all earlier source history was rejected, restart from documented passive
  // priors. Never adopt the rejected recovery's trained checkpoint as a seed.
  const explicit = first && !Object.hasOwn(payload, 'seed');
  if (explicit) payload = { ...payload, seed: null };
  const id = Number(db.prepare(`INSERT INTO learning_journal_entries(epoch,input,key,kind,at,algorithm_version,config_version,forecast_version,payload,source_entry_id)
    VALUES(?,?,?,?,?,?,NULL,NULL,?,?)`).run(epoch, input, `revision:${row.id}`, row.kind, row.at, row.algorithm_version,
      explicit ? JSON.stringify(payload) : null, row.id).lastInsertRowid);
  db.prepare('INSERT INTO revision_map(original,projected) VALUES(?,?)').run(row.id, id); processed++;
}

async function remapAndReplay(after = prefix?.cursor??0) {
  for (;;) {
    const rows = db.prepare('SELECT * FROM learning_journal_all WHERE epoch=? AND input=? AND id>? ORDER BY id LIMIT 64').all(epoch,input,after);
    if (!rows.length) break;
    store.transaction(() => {
      for (const row of rows) {
        const payload = JSON.parse(row.payload);
        if (payload.value?.sensorRevert) {
          const original=rootId(payload.value.sensorRevert.id);
          const target=db.prepare('SELECT projected FROM revision_map WHERE original=?').get(original)?.projected
            ??prefixSourceId(store,{input,epoch:sourceEpoch,prefix,id:original});
          if (!target) fail('A sensor correction has no remaining source entry.');
          payload.value.sensorRevert.id = target;
          db.prepare('UPDATE learning_journal_entries SET payload=? WHERE id=?').run(JSON.stringify(payload), row.id);
        }
        after = row.id;
      }
    });
    await yieldTurn();
  }
  source = { ...fireplaceLearningContext(store, input), ...projectedSensorContext(store, input, epoch) };
  checkpoint=withPrefixRevisions(checkpoint,source);
  if (prefix && checkpoint?.journalCursor === prefix.cursor) prefixCheckpoint = checkpoint;
  if(!coefficientGeneration){
    coefficientGeneration=store.transaction(()=>createCoefficientGeneration(store,input,{epoch,
      fireplaceRevision:source.fireplaceRevision,sensorRevision:source.sensorRevision,selection:generation,
      prefixCursor:prefix?.cursor??0,sourceGeneration:coefficientSource?.generation,projection:coefficients}));
  }
  // New corrections are fenced; catch-up only appends samples/contexts and
  // replays the appended suffix with the same selected source revision.
  after = checkpoint?.journalCursor ?? 0;
  let replayed = 0;
  const total = db.prepare('SELECT COUNT(*) total FROM learning_journal_entries WHERE epoch=? AND id>?').get(epoch, after).total;
  progress('rebuilding', { processed: 0, total, unit: 'entries' });
  for (;;) {
    const rows = db.prepare('SELECT * FROM learning_journal_all WHERE epoch=? AND input=? AND id>? ORDER BY id LIMIT 64').all(epoch,input,after);
    if (!rows.length) break;
    const events=[];
    for (const row of rows) {
      const prior=checkpoint,entry=decode(row);
      checkpoint=applyLearningRecord(prior,entry,source,{digest:false});
      const event=projectCoefficientTransition(coefficients,entry,prior,checkpoint);
      if(event)events.push({...event,projection:compactCoefficientProjection(coefficients)});
      after=row.id;replayed++;
    }
    store.transaction(()=>appendCoefficientEvents(store,coefficientGeneration,{events,projection:compactCoefficientProjection(coefficients)}));
    progress('rebuilding', { processed: replayed, total, unit: 'entries' }); await yieldTurn();
  }
  // Intermediate pages are not published, so only the replayed result is sealed.
  sealLearningCheckpoint(checkpoint);
}

async function catchup() {
  if (!modelChanged) return catchupUnchanged();
  progress('catching-up', { processed: 0, unit: 'entries' });
  assertSource();
  const through = head();
  const previousHead = sourceHead;
  await scanDependencies(sourceHead);
  await invalidateAssessments();
  await checkOtherInputs();
  for (;;) {
    const rows = db.prepare('SELECT * FROM learning_journal_all WHERE epoch=? AND input=? AND id>? AND id<=? ORDER BY id LIMIT 64')
      .all(sourceEpoch, input, sourceHead, through);
    if (!rows.length) break;
    store.transaction(() => {
      for (const row of rows) {
        if (row.at < (checkpoint?.cursor ? Date.parse(checkpoint.cursor) : -Infinity)) fail('Backdated learning requires a new recovery review.');
        const root = rootId(row.id);
        if (!hidden('learning_journal', root) && !db.prepare('SELECT 1 FROM revision_map WHERE original=?').get(root))
          stage(db.prepare('SELECT * FROM learning_journal_entries WHERE id=?').get(root));
        sourceHead = row.id;
      }
    });
    progress('catching-up'); await yieldTurn();
  }
  if (sourceHead !== previousHead) await remapAndReplay(checkpoint?.journalCursor ?? 0);
  // Verify after potentially lengthy dependency scans and replay so their
  // execution cannot repeatedly age an otherwise unchanged evidence proof.
  // Publication still checks this exact version and the caught-up journal head
  // atomically on the live connection.
  let evidenceVersion = null;
  if (workerData.active) {
    const current = await verifyRestoration();
    if (current.token !== restorationToken.token) fail('New local evidence changes this restoration. Review its impact again.');
    evidenceVersion = current.version;
  }
  progress('publishing', { processed: 0 });
  parentPort.postMessage({ type: 'ready', revision: true, generation, epoch, sourceEpoch, sourceHead,
    sourceSelection: selection, sourceFireplace, sourceSensor, fireplaceRevision: source.fireplaceRevision,
    sensorRevision: source.sensorRevision, checkpoint, prefixCheckpoint, coefficientGeneration, evidenceVersion,
    evidenceProof: workerData.active ? publicationRestorationProof(restorationVerified) : null, report, modelChanged });
}

async function catchupUnchanged() {
  progress('catching-up',{processed:0,unit:'records'}); await yieldTurn();
  assertSource();
  const through = head();
  await scanDependencies(); await invalidateAssessments(); await checkOtherInputs();
  const affected = db.prepare(`SELECT 1 FROM recovery_exclusions x WHERE x.generation=?
    AND x.table_name IN ('learning_journal','fireplace_events')
    AND NOT EXISTS(SELECT 1 FROM recovery_exclusions old WHERE old.generation=?
      AND old.table_name=x.table_name AND old.record_key=x.record_key) LIMIT 1`).get(generation,selection);
  if (affected) fail('New learning depends on this recovery. Review its impact again.');
  // Admit pending recording before taking the final evidence snapshot. A yield
  // after verification can make every ready proof stale under a continuous
  // stream, so publication never reaches its exact-version transaction fence.
  progress('publishing',{processed:0}); await yieldTurn();
  let evidenceVersion = null;
  if (workerData.active) {
    const current = await verifyRestoration();
    if (current.token !== restorationToken.token) fail('New local evidence changes this restoration. Review its impact again.');
    evidenceVersion = current.version;
  }
  sourceHead = through; epoch = sourceEpoch;
  checkpoint = store.getState(`adaptive:${input}`) ?? null;
  parentPort.postMessage({ type:'ready',revision:true,generation,epoch,sourceEpoch,sourceHead,
    sourceSelection:selection,sourceFireplace,sourceSensor,fireplaceRevision:sourceFireplace,
    sensorRevision:sourceSensor,checkpoint,evidenceVersion,
    evidenceProof: workerData.active ? publicationRestorationProof(restorationVerified) : null, report,modelChanged:false });
}

function close() { if (!closed) { closed = true; store.close(); parentPort.close(); } }
function failed(error) { parentPort.postMessage({ type: 'failed', ...recoveryFailure(error) }); close(); }
async function start() {
  await prepareSelection();
  if (workerData.mode === 'revision-preview') {
    db.prepare('DELETE FROM recovery_exclusions WHERE generation=?').run(generation);
    parentPort.postMessage({ type: 'complete', report }); close(); return;
  }
  const { previewId, ...checked } = workerData.preview ?? {};
  if (previewId !== learningVersion(checked) || checked.recoveryId !== report.recoveryId || checked.active !== report.active
    || checked.sourceSelection !== selection || checked.sourceEpoch !== sourceEpoch
    || checked.sourceFireplace !== sourceFireplace || checked.sourceSensor !== sourceSensor
    || checked.conflictVersion !== report.conflictVersion
    || checked.decisionHead !== report.decisionHead || checked.contributionHead !== report.contributionHead)
    fail('Recovery review is stale. Review the impact again.');
  if (modelChanged) { await discardUnpublished(); await buildProjection(); }
  await catchup();
}

async function discardUnpublished() {
  // Only abandoned projections are disposable. Every published decision keeps
  // its epoch and exclusion generation so earlier interpretations remain valid.
  for (;;) {
    const rows=db.prepare(`SELECT id FROM coefficient_generations c WHERE c.input=? AND c.epoch>='revision:' AND c.epoch<'revision;'
      AND NOT EXISTS(SELECT 1 FROM recovery_decisions d WHERE d.epoch=c.epoch)
      AND NOT EXISTS(SELECT 1 FROM learning_epochs selected WHERE selected.epoch=c.epoch) LIMIT 64`).all(input);
    if(!rows.length)break;
    for(const row of rows){
      let result;
      do{
        result=store.transaction(()=>discardCoefficientGeneration(store,row.id,{limit:128}));
        if(!result.complete&&!result.removed)fail('Abandoned coefficient history is still referenced; preserve its source history.');
        await yieldTurn();
      }while(!result.complete);
    }
  }
  for (;;) {
    const rows = db.prepare(`SELECT generation,table_name,record_key FROM recovery_exclusions x
      WHERE generation<>? AND generation<>(SELECT generation FROM history_selection WHERE id=1)
      AND NOT EXISTS(SELECT 1 FROM recovery_decisions d WHERE d.generation=x.generation) LIMIT 128`).all(generation);
    if (!rows.length) break;
    store.transaction(() => { for (const row of rows)
      db.prepare('DELETE FROM recovery_exclusions WHERE generation=? AND table_name=? AND record_key=?')
        .run(row.generation,row.table_name,row.record_key); });
    await yieldTurn();
  }
  for (;;) {
    const rows=db.prepare(`SELECT DISTINCT epoch FROM learning_epoch_segments s WHERE epoch>='revision:' AND epoch<'revision;'
      AND NOT EXISTS(SELECT 1 FROM recovery_decisions d WHERE d.epoch=s.epoch)
      AND NOT EXISTS(SELECT 1 FROM learning_epochs selected WHERE selected.epoch=s.epoch) LIMIT 64`).all();
    if(!rows.length) break;
    store.transaction(()=>{for(const row of rows) db.prepare('DELETE FROM learning_epoch_segments WHERE epoch=?').run(row.epoch);});
    await yieldTurn();
  }
  for (;;) {
    const rows = db.prepare(`SELECT id FROM learning_journal_entries e WHERE epoch>='revision:' AND epoch<'revision;'
      AND NOT EXISTS(SELECT 1 FROM recovery_decisions d WHERE d.epoch=e.epoch)
      AND NOT EXISTS(SELECT 1 FROM learning_epochs selected WHERE selected.epoch=e.epoch) LIMIT 64`).all();
    if (!rows.length) break;
    store.transaction(() => { for (const row of rows) db.prepare('DELETE FROM learning_journal_entries WHERE id=?').run(row.id); });
    await yieldTurn();
  }
}
await start().catch(failed);
parentPort.on('message', async message => {
  if (closed || busy) return;
  if (message.type === 'close') { close(); return; }
  if (message.type !== 'catchup') return;
  busy = true;
  try { await catchup(); } catch (error) { failed(error); } finally { busy = false; }
});
