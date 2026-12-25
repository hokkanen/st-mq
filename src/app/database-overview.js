import { statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { SIGNAL_INFO } from '../domain/history-series.js';
import { recordingPolicy, recordedSignalInfo, RECORDING_POLICIES } from '../domain/recording-policy.js';
import { RECOVERABLE_TABLES, recoveryRecordKey } from '../storage/schema.js';
import { physicalAllocationFromObjects } from '../storage/recording-metrics.js';
import { JOURNAL_RETENTION } from '../storage/journal.js';

const fields = (...pairs) => pairs.map(([name, description]) => ({ name, description }));
const observationFields = fields(['Value and unit', 'A numeric value, or an explicit missing value.'],
  ['Observation and receipt times', 'When the source measured it and when this application received it.'],
  ['Source and quality', 'Origin, availability and estimation flags; source details are not exposed here.']);
const learningFields = fields(
  ['Time window', 'Sample timestamp and the completed interval start/end.'],
  ['Temperatures and solar', 'Configured indoor average, contributing upstairs/downstairs/bedroom readings and weights, outdoor temperature and estimated solar radiation; unavailable values remain missing. Imported learning retains its original upstairs-only temperature.'],
  ['Control and occupancy context', 'Requested phase, room boost, target temperature, At home/Away selection and associated episode reference.'],
  ['Estimated electrical input', 'Compressor duty, nominal compressor power, electric-heater kW, total estimated heat-pump kW and their estimation basis.'],
  ['Heat destination and equipment evidence', 'Space-heating compressor duty and electric-heater kW, hot-water/space-heating route, electric-heater stage and basis, observed activity and known-mode flags.'],
  ['Heating context', 'Heating integral, supply-temperature shortfall, route and verification status.'],
  ['Property and charger energy context', 'Per-phase kWh, covered duration, contributing observation references and complete-coverage flags; not heat-pump metering.'],
  ['Interval inputs', 'Saved interval temperatures, radiation, phase, room boost, target and space-heating activity used by replay.'],
  ['Quality and lineage', 'Quality flags, source observation and availability-span references, forecast version, issue/fetch times and original content availability.'],
  ['Configuration and algorithm', 'Journal records also retain learning configuration, algorithm/configuration versions and an initial seed when required.']);
const episodeFields = fields(
  ['Episode identity and duration', 'Episode reference, start/end, completion and recovery-completion status, and observed control phases.'],
  ['Energy and equipment evidence', 'Estimated or measured basis, compressor kWh/runtime, total and recovery kWh, and observed activity, electric-heater and routing flags.'],
  ['Electric-heater energy', 'Space-heating, hot-water and recovery electric-heater kWh.'],
  ['Predictions and calibration context', 'Predicted total, recovery and electric-heater kWh and frozen recovery and electric-heater risk assumptions.'],
  ['Replay provenance', 'Committed-history basis, forecast reference, saved learning configuration, algorithm/configuration versions and initial seed when required.']);
const nonAdaptive = [
  ...['charger1', 'charger2'].map((id, index) => [`${id}_current_allowance`, `Charger ${index + 1} current allowance`, 'Nonnegative load-balancing allowance with separate mode, original source evidence and restrictions; not measured charging. Restart and unobserved periods stay unknown. Retained independently of charging reports.', 'Every changed allowance, mode or applicable restriction; unchanged valid observations extend the existing coverage row.']),
  ['controller_phase', 'Requested phase', 'Normal, preheat, reduced heating or recovery requested by the controller.', 'When the requested phase changes, its recorded coverage is renewed, or an orderly stop ends it.'],
  ['dhwr_request', 'Hot-water circulation request', 'Requested circulation pulse and its expected duration; not proof of measured pump operation.', 'When a circulation pulse is requested or its end is recorded.'],
  ['learning_profit', 'Space-heating benefit after recovery', 'Estimated mean space-heating benefit for comparable completed cycles, with sample count and uncertainty; excludes hot-water service changes and unfinished attempts.', 'When the set of learning metrics changes.'],
  ['learning_aux_profit', 'Space-heating benefit with electric-heater recovery', 'The completed-cycle space-heating estimate for cycles with observed electric-heater output for space heating during recovery.', 'When the set of learning metrics changes.'],
  ['learning_recovery_error', 'Space-heating recovery-cost prediction error', 'Calculated error between the original space-heating recovery-cost prediction and assessed space-heating recovery.', 'When the set of learning metrics changes.'],
  ['learning_indoor_temperature', 'Normal reference', 'The saved indoor average learned with Normal heating; a calculated result.', 'When the set of learning metrics changes.'],
];
const importedSignals = {
  stmq: ['spot_price', 'requested_heat_mode', 'indoor_temperature', 'garage_temperature', 'outdoor_temperature'],
  easee: ['ev1_current_l1', 'ev1_current_l2', 'ev1_current_l3', 'property_current_l1', 'property_current_l2', 'property_current_l3'],
};
const signalLabels = { ...Object.fromEntries(Object.entries(SIGNAL_INFO).map(([key, info]) => [key, info.label])),
  spot_price: 'Spot price excluding VAT and contract charges', requested_heat_mode: 'Requested legacy heating command',
  ...Object.fromEntries(importedSignals.easee.map(signal => [signal, `${signal.startsWith('ev1') ? 'Charger 1' : 'Property'} L${signal.at(-1)} current`])),
};
const empty = () => ({ count: 0, firstAt: null, lastAt: null, missingCount: 0 });
function stats(row) { return { count: Number(row?.count ?? 0), firstAt: row?.firstAt ?? null,
  lastAt: row?.lastAt ?? null, ...(row?.missingCount != null ? { missingCount: Number(row.missingCount) } : {}) }; }
function sum(rows) {
  const result = empty();
  for (const row of rows) {
    result.count += row.count; result.missingCount += row.missingCount ?? 0;
    if (row.firstAt != null) result.firstAt = result.firstAt === null ? row.firstAt : Math.min(result.firstAt, row.firstAt);
    if (row.lastAt != null) result.lastAt = result.lastAt === null ? row.lastAt : Math.max(result.lastAt, row.lastAt);
  }
  return result;
}
function item(id, label, description, values, options = {}) {
  return { id, label, description, retention: 'history', retentionDescription: 'Retained as historical records.',
    countLabel: 'records', dateBasis: 'recorded time', ...stats(values), status: values?.count ? 'present' : 'empty',
    basis: description, fields: [], ...options };
}
const quote = value => `'${value.replaceAll("'", "''")}'`;
const opaqueId = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
const fileSize = (path,{missingIsZero=false}={}) => {
  try { const file=statSync(path);return file.isFile()?file.size:null; }
  catch(error) { return missingIsZero&&error.code==='ENOENT'?0:null; }
};

/** Aggregate metadata only: no history payloads, credentials, device identifiers,
 * import paths, state keys or free-form notes leave SQLite. Every large scan is
 * performed by the read-only history worker and cached, never on control ticks. */
export function getDatabaseOverview(options) {
  const steps = databaseOverviewQueries(options);
  let next = steps.next();
  while (!next.done) {
    const { sql, params, mode } = next.value;
    let value;
    try { value = options.store.db.prepare(sql)[mode](...params); }
    catch (error) { next = steps.throw(error); continue; }
    next = steps.next(value);
  }
  return next.value;
}

/** Descriptions are available before any historical measurement. Missing
 * figures are deliberately unknown, rather than fabricated empty history. */
export function getDatabaseCatalogue({ store, now = Date.now() }) {
  const signals = new Set([...Object.keys(SIGNAL_INFO), ...nonAdaptive.map(([signal]) => signal)]);
  const streams = [...signals].map(signal => {
    const unit = SIGNAL_INFO[signal]?.unit ?? 'state', policy = recordingPolicy({ source: 'catalogue', signal, unit });
    return { source: 'catalogue', signal, unit, policyId: policy.id, count: 0, adaptiveEstimatedBytes: 0 };
  }).filter(row => !RECORDING_POLICIES[row.policyId].adaptive && RECORDING_POLICIES[row.policyId].recorded);
  const steps = databaseOverviewQueries({ store, now });
  let next = steps.next();
  while (!next.done) {
    const { sql, mode } = next.value;
    next = steps.next(mode === 'all' ? sql.includes('FROM observations GROUP BY') ? streams : [] : {});
  }
  const catalogue = next.value;
  for (const group of catalogue.groups) for (const row of group.items) {
    row.count = null; row.firstAt = null; row.lastAt = null; row.missingCount = null; row.status = 'unknown';
    row.facts = row.facts?.map(fact => typeof fact.value === 'number' ? { ...fact, value: null } : fact);
    if (row.breakdown) row.breakdown = [];
  }
  catalogue.groups.find(group => group.id === 'other_observations').description =
    'Recording descriptions are available immediately. Measure the complete inventory to list retained streams, counts and dates.';
  catalogue.catalogueComplete = false;
  catalogue.inventoryIssues = [];
  catalogue.accounting = null;
  catalogue.generatedAt = now;
  catalogue.database = getDatabaseFileMetrics({ store });
  return catalogue;
}

/** Header pragmas and filesystem metadata only; neither walks history pages. */
export function getDatabaseFileMetrics({ store }) {
  const db = store.db, pageSize = db.prepare('PRAGMA page_size').get().page_size;
  const fileBytes = store.path && store.path !== ':memory:' ? fileSize(store.path) : null;
  const walBytes = store.path && store.path !== ':memory:' ? fileSize(`${store.path}-wal`, { missingIsZero: true }) : 0;
  return { allocatedBytes: db.prepare('PRAGMA page_count').get().page_count * pageSize,
    reusableBytes: db.prepare('PRAGMA freelist_count').get().freelist_count * pageSize,
    fileBytes, walBytes, totalFileBytes: fileBytes === null || walBytes === null ? null : fileBytes + walBytes,
    physical: { available: false, reason: 'not-measured' }, journalRetention: null,
    adaptiveEstimatedBytes: null, adaptiveObservationCount: null };
}

/** The same inventory assembly serves direct offline checks and the bounded
 * background reader. Queries are explicit work items, so the latter can yield
 * between source batches without keeping an HTTP request or a chart lane open. */
export function* databaseOverviewQueries({ store, now = Date.now() }) {
  const request = function* (sql, mode = 'get', params = []) { return yield { sql, mode, params }; };
  const aggregate = function* (table, first, last = first, where = '1') { return stats(yield* request(
    `SELECT COUNT(*) count,MIN(${first}) firstAt,MAX(${last}) lastAt FROM ${table} WHERE ${where}`)); };
  const grouped = function* (table, expression, first, last = first, extra = '') { return new Map((yield* request(
    `SELECT ${expression} category,COUNT(*) count,MIN(${first}) firstAt,MAX(${last}) lastAt ${extra}
      FROM ${table} GROUP BY category`, 'all')).map(row => [row.category, stats(row)])); };
  const groups = [];
  const add = (id, label, description, items) => groups.push({ id, label, description, items });

  // Group metadata in SQLite: history payloads and private device identities never
  // leave the database. The same policy drives the recorder and this inventory.
  const raw = "CASE WHEN json_valid(raw) THEN raw ELSE '{}' END";
  const streams = yield* request(`SELECT source,signal,unit,import_id IS NOT NULL imported,
    json_extract(${raw},'$.recorder.policy') policyId,
    json_extract(${raw},'$.timeBasis') timeBasis,
    COUNT(*) count,MIN(COALESCE(source_time,received_at)) firstAt,
    MAX(COALESCE(source_time,received_at)) lastAt,SUM(value IS NULL) missingCount,
    SUM(CASE WHEN import_id IS NULL AND substr(source,1,4)!='csv:'
      AND json_extract(${raw},'$.recorder.policy') IN ('adaptive-value','adaptive-energy')
      THEN length(CAST(json_object('source',source,'device',device,'signal',signal,'value',value,
        'unit',unit,'sourceTime',source_time,'receivedAt',received_at,
        'quality',json(CASE WHEN json_valid(quality) THEN quality ELSE '[]' END),'raw',json(${raw})) AS BLOB))
      ELSE 0 END) adaptiveEstimatedBytes
    FROM observations GROUP BY source,signal,unit,imported,policyId,timeBasis`, 'all');
  const observations = new Map(), observedDatasets = new Map(), inventoryIssues = [];
  // Retained logical observation payload, including excluded recovery evidence.
  // This requested worker scan is separate from the prospective budget counter;
  // neither estimate claims SQLite table, index or free-page allocation.
  const adaptiveEstimatedBytes = streams.reduce((total,row)=>total+Number(row.adaptiveEstimatedBytes),0);
  const addCount = (map, key, row) => map.set(key, sum([map.get(key) ?? empty(), stats(row)]));
  for (const row of streams) {
    const imported = row.imported || row.source.startsWith('csv:');
    let policy = imported ? recordingPolicy({ ...row, importId: 1 })
      : row.policyId && RECORDING_POLICIES[row.policyId]
        ? { id: row.policyId, ...RECORDING_POLICIES[row.policyId] }
        : recordingPolicy({ ...row, raw: { timeBasis: row.timeBasis } });
    if (!imported && !RECORDING_POLICIES[row.policyId]
      && !['event', 'interval', 'hourly-energy'].includes(policy.id)) {
      inventoryIssues.push('Scalar observations without a registered current writer policy are present.');
      policy = { id: 'unclassified', adaptive: false, recorded: true, label: 'Unregistered writer',
        writeBehavior: 'No current recorder policy or recognized direct writer is recorded for this stream.',
        basis: 'Original stored scalar values; verify the producer before interpreting their saving rule.' };
    }
    const csvKind = row.source.slice(4);
    const category = imported ? importedSignals[csvKind]?.includes(row.signal) ? `${csvKind}:${row.signal}` : 'import-other'
      : policy.adaptive ? 'adaptive' : row.signal;
    addCount(observations, category, row);
    if (imported) continue;
    const signal = /^[a-z][a-z0-9_]{0,100}$/.test(row.signal) ? row.signal : `unrecognized_${opaqueId(row.signal)}`;
    if (signal !== row.signal) inventoryIssues.push('An unrecognized signal identifier is listed with an opaque reference.');
    const key = JSON.stringify([signal, row.unit, policy.id]);
    const previous = observedDatasets.get(key);
    observedDatasets.set(key, { ...row, signal, policy, ...sum([previous ?? empty(), stats(row)]) });
  }
  const totalObservations = sum([...observations.values()]);
  const scalarItems = [...observedDatasets.values()].filter(row => !row.policy.adaptive).map(row => {
    const info = recordedSignalInfo(row.signal, row.unit), definition = nonAdaptive.find(([signal]) => signal === row.signal);
    const reason = row.signal === 'auxiliary_power' ? 'Calculated from the exact electric-heater output and the nominal rating; every changed estimate is retained.'
      : row.signal.endsWith('_hours') || row.signal === 'garage_native_energy' ? 'Counter increments must remain exact; a learned tolerance must not skip a changed total.'
        : ['indoor_temperature', 'downstairs_temperature', 'bedroom_temperature', 'garage_temperature', 'garage_temperature_2'].includes(row.signal)
          ? 'Every real sensor change is retained for thermal learning; unchanged genuine reports extend availability coverage.'
          : row.signal.startsWith('floor_') ? info.basis : row.policy.basis;
    return item(row.signal, info.label, definition?.[2] ?? reason, row, {
      signal: row.signal, unit: row.unit, recordingPolicy: row.policy.id, policyLabel: row.policy.label,
      dateBasis: 'observation time, or receipt time when unavailable', retention: row.signal.startsWith('learning_') || row.signal === 'auxiliary_power' ? 'derived' : 'history',
      writeBehavior: definition?.[3] ?? row.policy.writeBehavior,
      basis: info.basis ?? row.policy.basis, fields: [...observationFields, ...fields(['Recording reason', reason])],
      facts: [{ label: 'Signal', value: row.signal }, { label: 'Unit', value: row.unit },
        { label: 'Recording policy', value: row.policy.label }, { label: 'Basis', value: info.basis ?? row.policy.basis }],
    });
  });
  // A signal may have multiple current producers or units; preserve each policy
  // without colliding disclosure identities or silently merging different units.
  const duplicateIds = new Map();
  for (const dataset of scalarItems) duplicateIds.set(dataset.id, (duplicateIds.get(dataset.id) ?? 0) + 1);
  for (const dataset of scalarItems) if (duplicateIds.get(dataset.id) > 1)
    dataset.id += `:${dataset.recordingPolicy}:${opaqueId(dataset.unit)}`;
  add('other_observations', 'Exact measurements, states and calculated history',
    'Each observed non-adaptive stream is listed below. Exact changes, circulation feedback, direct energy intervals and controller events have separate saving rules.',
    scalarItems.sort((a, b) => a.label.localeCompare(b.label)));

  const imports = yield* grouped('imports', "CASE WHEN kind IN ('stmq','easee') THEN kind ELSE 'other' END", 'started_at', 'COALESCE(completed_at,started_at)');
  const importRows = yield* aggregate('import_rows', 'source_time');
  const importFacts = new Map((yield* request(`SELECT CASE WHEN kind IN ('stmq','easee') THEN kind ELSE 'other' END category,
    SUM(status='complete') complete,SUM(status='failed') failed,SUM(status='importing') importing,
    SUM(row_count) sourceRows,SUM(rejected_count) rejected FROM imports GROUP BY category`, 'all')).map(row => [row.category, row]));
  const importItems = [];
  for (const [kind, signals] of Object.entries(importedSignals)) {
    const values = sum(signals.map(signal => observations.get(`${kind}:${signal}`) ?? empty()));
    const fact = importFacts.get(kind) ?? {};
    importItems.push(item(`csv-${kind}`, `${kind === 'stmq' ? 'Controller' : 'Easee'} CSV observations`,
      kind === 'stmq' ? 'Historical spot prices, requested heating commands, and upstairs, garage and outdoor temperatures.'
        : 'Historical charger and property currents for each of three phases. These are current snapshots, not metered kWh.', values, {
      dateBasis: 'observation time', writeBehavior: 'Once when each CSV is imported; file digests and row identities prevent duplicates.',
      fields: signals.map(signal => ({ name: signalLabels[signal], description: 'Saved value, unit, timestamp, quality and original CSV row reference.' })),
      facts: [{ label: 'Completed imports', value: fact.complete ?? 0 }, { label: 'Imports in progress', value: fact.importing ?? 0 },
        { label: 'Failed imports', value: fact.failed ?? 0 }, { label: 'Rejected source rows', value: fact.rejected ?? 0 },
        ...signals.map(signal => ({ label: `${signalLabels[signal]} records`, value: observations.get(`${kind}:${signal}`)?.count ?? 0 }))],
    }));
  }
  if (observations.get('import-other')?.count) importItems.push(item('csv-other', 'Other imported observations',
    'Imported observations outside the two supported CSV field sets.', observations.get('import-other'), { fields: observationFields }));
  importItems.push(item('original-csv-rows', 'Original CSV rows', 'Original source rows retained alongside decoded observations for provenance and re-import checks.', importRows, {
    dateBasis: 'source row time', writeBehavior: 'During CSV import.', fields: fields(['Source row', 'Original numeric CSV record, quality flags and row number.'],
      ['Import reference', 'Reference to the associated import; filenames and contents are not shown here.']) }));
  importItems.push(item('import-log', 'Import progress and deduplication', 'One record per distinct imported file; completed, incomplete and failed work remains distinguishable.', sum([...imports.values()]), {
    countLabel: 'imports', retention: 'mixed', retentionDescription: 'One retained import entry; its progress and outcome are updated in place.',
    writeBehavior: 'Created when import starts, updated as it progresses and finishes.',
    fields: fields(['Identity and provenance', 'CSV kind, file digest and private source path.'], ['Progress', 'Start/completion times, status, row count and rejected count.']) }));
  add('imports', 'Imported CSV history', 'Supported v0.7.5 controller and Easee CSVs can be imported as historical observations. Source rows and decoded observations are separate stored records, not additional measurements.', importItems);

  const snapshots = yield* grouped('provider_snapshot_fetches', "CASE WHEN kind IN ('weather','market') THEN kind ELSE 'other' END", 'fetched_at');
  const content = stats(yield* request(`SELECT COUNT(DISTINCT c.id) count,MIN(f.fetched_at) firstAt,MAX(f.fetched_at) lastAt
    FROM provider_snapshot_contents c LEFT JOIN provider_snapshot_fetches f ON f.content_id=c.id`));
  const contentCount = content.count;
  const contentStats = new Map((yield* request(`SELECT CASE WHEN kind IN ('weather','market') THEN kind ELSE 'other' END category,
    COUNT(DISTINCT content_id) versions,SUM(content_id IS NOT NULL) referenceCount FROM provider_snapshot_fetches GROUP BY category`,
    'all')).map(row => [row.category, row]));
  const snapshotItem = (kind, label, description, definitions) => {
    const c = contentStats.get(kind) ?? { versions: 0, referenceCount: 0 };
    return item(`${kind}-snapshots`, label, description, snapshots.get(kind), {
      countLabel: 'fetches', dateBasis: 'fetch time', writeBehavior: 'Each successful fetch gets a timestamped reference; changed content is stored once.',
      fields: definitions, facts: [{ label: 'Distinct referenced content versions', value: c.versions },
        { label: 'References reusing an existing version', value: Math.max(0, c.referenceCount - c.versions) }] });
  };
  add('forecasts', 'Weather forecasts', 'Forecast estimates are versioned separately from physical observations. Current solar radiation is reconstructed from the forecast available then; it is not a measured household radiation series.', [
    snapshotItem('weather', 'Temperature and solar forecasts', 'Saved forecasts from the configured weather sources, including their issuance and acquisition metadata.',
      fields(['Forecast intervals', 'Start/end time, outdoor temperature (°C) and solar radiation (W/m²), where supplied.'],
        ['Provenance and freshness', 'Provider, issue time and its basis, fetch time, acquisition health and content reference.']))]);
  const contractState = yield* aggregate('state', 'updated_at', 'updated_at', "key LIKE 'contract:%'");
  const periods = stats(yield* request(`SELECT COUNT(*) count,MIN(json_extract(p.value,'$.from')) firstAt,
    MAX(json_extract(p.value,'$.from')) lastAt FROM state s,json_each(CASE WHEN json_valid(s.value)
      THEN s.value ELSE '{}' END,'$.periods') p WHERE s.key LIKE 'contract:%'`));
  add('prices', 'Electricity prices and rates', 'Market prices and dated contract components are saved separately. All-in prices are calculated from them.', [
    snapshotItem('market', 'Spot-price snapshots', 'Published spot-price intervals and provider coverage information.',
      fields(['Price intervals', 'Interval start/end and spot price in c/kWh, with VAT/unit basis.'],
        ['Fetch and coverage', 'Provider, acquisition time, available date coverage and content version reference.'])),
    item('contract-periods', 'Dated electricity contract rates', 'The current contract document retains its dated rate periods; this is not a new document for every read.', periods, {
      countLabel: 'periods', dateBasis: 'effective start dates', retention: 'mixed',
      retentionDescription: 'Dated periods retained inside an updated current contract document; future scheduled periods can be replaced before they start.',
      writeBehavior: 'When configured rates change or a dated period is added.',
      facts: [{ label: 'Current contract documents', value: contractState.count }],
      fields: fields(['Effective period', 'Start/end and configuration provenance.'],
        ['Energy components', 'Margin and electricity tax excluding VAT; VAT rate.'],
        ['Network transfer', 'Tariff selection and dated day/night/seasonal transfer rates.']) })]);

  const journal = yield* grouped('learning_journal', "CASE WHEN input IN ('mqtt','providers','simulated','offline') THEN kind ELSE 'inactive-scope' END", 'at');
  const cycles = yield* aggregate('learning_cycles', 'started_at', 'COALESCE(ended_at,started_at)');
  const cycleDefinitions = yield* aggregate('learning_cycle_definitions','NULL');
  const cycleSamples = yield* aggregate('learning_cycle_samples','sample_at');
  const cycleObservations = yield* aggregate('learning_cycle_observations','start_at','end_at');
  const cycleFacts = yield* request(`SELECT SUM(status='completed') completed,SUM(status='incomplete') incomplete,
    SUM(json_type(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END,'$.assessment')='object') assessed FROM learning_cycles`);
  const learningItems = ['sample', 'episode', 'context'].map(kind => item(`journal-${kind}`, {
    sample: 'Reproducible learning samples', episode: 'Learning episodes', context: 'Learning context and configuration references',
  }[kind], { sample: 'Immutable causal samples constructed from committed history.', episode: 'Immutable completed episode inputs used for learning updates.',
    context: 'Immutable reference contexts, saved configurations, seeds and equipment-response reset information required to replay learning.' }[kind], journal.get(kind), {
    writeBehavior: kind === 'sample' ? 'For eligible committed 15-minute learning windows.' : kind === 'episode' ? 'When a learning episode completes.' : 'When learning context or its reference configuration must be journalled.',
      fields: kind === 'sample' ? learningFields : kind === 'episode' ? episodeFields : fields(
      ['Reference context', 'Reference timestamp, optional room observation and equipment-response reset time, or adopted historical model/baseline seed and its source.'],
      ['Sensor and control transitions', 'Sensor replacement/calibration and correction, floor circuits opened together, requested phase, room boost and occupancy changes.'],
      ['Learning configuration', 'Saved control/thermal assumptions associated with this context.'],
      ['Replay versions', 'Algorithm and configuration versions, forecast reference when present, and initial model seed when required.']) }));
  const inactiveJournal = journal.get('inactive-scope');
  if (inactiveJournal) learningItems.push(item('journal-inactive', 'Inactive journal scopes',
    'Retained original entries outside the current Home learning scopes. They are counted without interpreting obsolete models.',
    inactiveJournal, { writeBehavior: 'No current writer or replay; retained audit records.', fields: [] }));
  for (const [kind, values] of journal) if (!['sample', 'episode', 'context', 'inactive-scope'].includes(kind)) {
    inventoryIssues.push('An unrecognized learning journal kind needs a recording description.');
    learningItems.push(item(`journal-unrecognized-${opaqueId(kind)}`, `Unrecognized journal kind · ${opaqueId(kind)}`,
      'This distinct journal kind is counted separately; it has no current writer description.', values, {
        writeBehavior: 'Unrecognized writer; inspect the current producer before interpreting these records.', fields: learningFields }));
  }
  learningItems.push(item('learning-cycles', 'Cycle plans, execution and assessments', 'Each cycle retains a compact execution summary, a frozen original plan and forecast, and separately appended observations with shared sample provenance.', cycles, {
    countLabel: 'cycles', retention: 'mixed', retentionDescription: 'Only the compact summary changes while active. Frozen plans and appended source evidence remain after completion or interruption.',
    dateBasis: 'cycle start / end', writeBehavior: 'On planning and as a cycle progresses or completes.',
    facts: [{ label: 'Completed cycles', value: cycleFacts.completed ?? 0 }, { label: 'Incomplete cycles', value: cycleFacts.incomplete ?? 0 },
      { label: 'Cycles with saved assessments', value: cycleFacts.assessed ?? 0 },
      { label: 'Frozen cycle definitions', value: cycleDefinitions.count }, { label: 'Source sample groups', value: cycleSamples.count },
      { label: 'Recorded cycle intervals', value: cycleObservations.count }],
    fields: fields(['Original plan', 'Schedule, frozen model and configuration, weather and price assumptions.'],
      ['Execution', 'Committed observations, requested phases, adjustments and coverage.'], ['Assessment', 'Recorded cycle cost, comparable space-heating cost and benefit, space-heating recovery error and uncertainty; hot-water service is excluded from benefit.']) }));
  add('learning', 'Learning history', 'Journal samples, episodes and contexts describe the selected model history. Other retained model epochs are listed under storage support. Cycle records retain original plans and outcomes, including records excluded by recovery corrections.', learningItems);

  const fireplace = yield* grouped('fireplace_events', "CASE WHEN kind IN ('load','remove') THEN kind ELSE 'other' END", 'at');
  const retractedLoads = (yield* request(`SELECT COUNT(*) count FROM fireplace_events loads JOIN
    (SELECT input,target_id FROM fireplace_events WHERE kind='remove' GROUP BY input,target_id) corrections
    ON corrections.input=loads.input AND corrections.target_id=loads.id WHERE loads.kind='load'`)).count;
  add('fireplace', 'Fireplace history', 'Firewood additions and corrections are retained once. Delayed heat inputs are reconstructed from this history during learning; each correction does not store another copy of the training journal.', [
    item('fireplace-loads', 'Recorded firewood additions', 'Reported loads for either fireplace and subsequent additions. This inventory includes retained mistaken entries as well as current entries, beyond the dashboard’s 48-hour list.', fireplace.get('load'), {
      countLabel: 'additions', dateBasis: 'recording time', writeBehavior: 'Once per distinct submission; retrying the same request does not add another load.',
      retentionDescription: 'Original additions remain in history, including entries later marked mistaken.',
      facts: [{ label: 'Unretracted additions', value: (fireplace.get('load')?.count ?? 0) - retractedLoads },
        { label: 'Retracted additions', value: retractedLoads }],
      fields: fields(['Fuel addition', 'Whole kilograms of dry firewood and the server-recorded addition time; reported fuel is not measured delivered heat.'],
        ['Recording identity', 'Input stream and unique submission identity used to distinguish additions from retries; identifiers are not displayed here.']) }),
    item('fireplace-corrections', 'Mistaken-entry corrections', 'Retractions identify the original load and when the mistake was recorded. A correction changes effective learning inputs while retaining the original entry.', fireplace.get('remove'), {
      countLabel: 'corrections', dateBasis: 'correction time', writeBehavior: 'When a saved entry is marked mistaken; retries of the same request reuse its correction.',
      fields: fields(['Correction time', 'When the correction was received, separately from the original addition time.'],
        ['Original entry reference', 'The load being retracted and the correction’s submission identity; identifiers are not displayed here.']) }),
    ...(fireplace.get('other')?.count ? [item('fireplace-other', 'Additional fireplace records',
      'Other fireplace record kinds retained in this database; original contents are not displayed here.', fireplace.get('other'))] : []),
  ]);

  const stateCategories = [
    ['contract', "key LIKE 'contract:%'", 'Contract documents', 'Dated electricity rates; their periods are described above.'],
    ['heat-power', "key LIKE 'heat-pump-power-config:%'", 'Heat-pump power assumptions', 'Current nominal compressor, circulation and electric-heater power assumptions; historical changes are retained in configuration events.'],
    ['recorder', "key LIKE 'recorder:%'", 'Adaptive recorder checkpoints', 'Shared storage feedback, learned per-signal scales, last saved values, coverage cursors and pending phase or total energy intervals.'],
    ['voltage', "key LIKE 'voltage:estimate:%'", 'Phase voltage estimate checkpoints', 'Current per-phase smoothed estimates, accepted coverage, source identity and availability, bounded candidate readings and last published estimates. Historical voltage values are recorded separately.'],
    ['acquisition', "key LIKE 'provider:%' OR key='providers:health' OR key='electricity:acquisition'", 'Provider and electricity acquisition state', 'Latest provider responses, source health/backoff and unfinished electrical integration and charging sessions needed to resume acquisition.'],
    ['session-checks', "key LIKE 'charging-session-check:%' OR key LIKE 'easee:session-check:%' OR key LIKE 'easee:session-check-head:%'", 'Charging comparison identities', 'Hashed session identities prevent duplicate finalized comparisons; raw provider identifiers are not copied into checks.'],
    ['learning', "key LIKE 'learning:%' OR key LIKE 'adaptive:%'", 'Learning checkpoints and progress', 'Current fitted model, replay cursor, baseline, metrics and history rebuild progress.'],
    ['indoor-control', "key LIKE 'indoor-control-anchor:%' OR key LIKE 'indoor-control-state:%'", 'Indoor control estimates',
      'Last complete observed room anchor and separately predicted thermal control state, with source clocks and identity. Bounded outage fallback only; never measured history or learning evidence.'],
    ['fireplace', "key LIKE 'fireplace:%'", 'Fireplace reconstruction progress', 'Current correction revision, background reconstruction status and progress. A replacement model is activated after reconstruction completes.'],
    ['recovery', "key LIKE 'recovery:%' OR key='history-recovery:coordinator'", 'History recovery progress', 'Current recovery progress, reviewed sources, bounded request receipts and accepted, conflicting or skipped counts. The complete reconstructed model is published after catching up live learning; private paths and source identities are omitted.'],
    ['settings', "key LIKE 'settings:%' OR key LIKE 'occupancy:%'", 'Settings and temporary overrides', 'Current operating settings, occupancy and timed away selections; credentials remain in external configuration.'],
    ['automation', "key LIKE 'automation:%'", 'Heating automation choices', 'Home automatic-control permission bound to current equipment identity. Pause is the initial choice.'],
    ['heating-scenarios', "key LIKE 'heating-explorer:trial:%'", 'Approved cycle', 'Latest explicit admin approval, temporary limits, equipment binding, expiry and the cycle it started; that cycle owns the outcome. Hypothetical comparison snapshots stay in bounded memory and do not enter the database.'],
    ['control', "key LIKE 'executor:%' OR key LIKE 'h66:%' OR key LIKE 'applied:%' OR key LIKE 'pending-plan:%' OR key LIKE 'phase-snapshot:%' OR key LIKE 'dhwr:%' OR key LIKE 'heating-test:%' OR key LIKE 'cycle:%' OR key LIKE 'trials:%' OR key LIKE 'home-startup-reference:%' OR key LIKE 'manual-learning:%'", 'Control execution and active plans', 'Execution, confirmation and restoration state, active cycle, pending plan, phase coverage and bounded trial allowance.'],
    ['floor', "key='floor-override:v1'", 'Floor override restoration', 'Current ownership, sequence, outstanding release obligations and latest result. Individual floor output history is listed under exact measurements.'],
    ['equipment-tests', "key='equipment-tests:v1'", 'Equipment tests and manual operations', 'Current bounded equipment operation, restoration requirement and latest test result.'],
    ['equipment-doors', "key LIKE 'equipment:door:%'", 'Last reported door contacts', 'Latest event-only contact state and route identity retained across reconnects; original changes are recorded separately.'],
    ['caravan-restoration', "key LIKE 'equipment:caravan-probe-restoration:v1:%'", 'Caravan probe power restoration', 'Device-bound original power and pending restoration after a placement check. A fresh device report must confirm restoration; a completed obligation remains as an explicit null entry.'],
    ['caravan-power-timing', "key LIKE 'equipment:caravan-power-timing:v1:%'", 'Caravan native power timing', 'Last actual native power transition and separate first-Off confirmation after uncertain connection continuity, with original source, receipt and admission clocks bound to the appliance identity and route. Application On waits five minutes; unchanged healthy reports do not renew either boundary.'],
    ['caravan-qualification', "key LIKE 'equipment:caravan-qualification:v1:%' OR key LIKE 'equipment:caravan-qualification-current:v1:%'", 'Caravan electrical association', 'Original successful native power-check evidence bound to appliance, meter and wiring; admitted healthy checkpoints, continuous loss and failed-check latch survive restart. Historical association does not replace fresh reports, control authority or restoration.'],
    ['caravan-temperature-control', "key LIKE 'equipment:dehumidifier-temperature-control:v1:%'", 'Caravan automatic power choices', 'Durable Automatic power choice and OFF/ON temperature thresholds bound to the appliance and temperature-sensor connection. These dashboard choices are separate from configured wiring and live measurements.'],
    ['caravan-target-humidity', "key LIKE 'equipment:dehumidifier-target-humidity:v1:%'", 'Caravan target humidity', 'Last target humidity selected in the dashboard, bound to the appliance identity and connection. The master computer sets a different native target back to it. This dashboard choice is separate from the reported setting.'],
    ['equipment-energy', "key LIKE 'shelly:%energy:%' OR key LIKE 'mqtt:equipment-energy:%'", 'Equipment meter accumulation', 'Current counter baseline, reset/gap evidence and pending caravan or other metered-equipment accumulation.'],
    ['charging-ownership', "key LIKE 'charging:%:ownership' OR key LIKE 'charging:%:ownership:ocpp'", 'Charger ownership and restoration', 'Device-bound control permission, native baseline and unfinished current-limit restoration.'],
    ['charging', "key LIKE 'charging:%'", 'Charging choices, sessions and device state', 'Device-bound Automatic charging and shared priority choices survive restart and unplugging. Physical connections, energy baselines, vehicle observations, session edits, schedules and charger-controller state are also retained. Battery and ready-by defaults remain configured.'],
    ['easee-ocpp', "key LIKE 'easee:ocpp%'", 'Charger 1 OCPP setup', 'Current native OCPP setup verification, saved restoration baseline and control readiness.'],
    ['garage', "key LIKE 'garage:%'", 'Garage control state', 'Device-bound Normal/Away selection, normal target, warm-up advisory and recorded pump and freeze-protection sender status. Modes have no expiry; local protection remains independent.'],
    ['pairing', "key='pairing-lineage'", 'Paired database lineage', 'Current pairing lineage used to identify a published database and fence slave ownership; private identifiers are omitted.'],
    ['pair-mqtt', "key='pair:mqtt-source-context'", 'Paired MQTT source context', 'Current source identities and equipment-configuration binding preserved through verified pair handover. Saved context alone grants no control authority; private broker and equipment identities are omitted.'],
    ['backup', "key='backup:metadata' OR key='storage:backup-health'", 'Database copy metadata and receipts', 'Exporter version, schema, learning algorithm and export time on a copied database, plus saved-copy and browser-transfer outcomes. These are current metadata and receipts, not proof of current integrity or a file saved on the receiving device. Private filenames and payloads are omitted.'],
    ['derived-cache', "key LIKE 'derived-cache-anchor:household:%' OR key LIKE 'derived-cache-anchor:firewood:%'", 'Derived history cache proofs', 'Bounded current prefix proofs bind disposable household and firewood calculations to retained source history and its selection. They do not replace observations or learning inputs, and grant no control permission.'],
    ['web-sessions', "key='web:remembered-sessions'", 'Remembered browser sessions', 'Current bounded remembered-login records contain hashed session identifiers, access roles, password bindings and fixed expiry dates. Credentials remain in external configuration; session identifiers and contents are not displayed here.'],
    ['simulation', "key LIKE 'simulation:%'", 'Simulation state', 'Current simulated plant state for resuming a simulation.'],
  ];
  const state = yield* grouped('state', `CASE ${stateCategories.map(([id, where]) => `WHEN ${where} THEN ${quote(id)}`).join(' ')} ELSE 'other' END`, 'updated_at', 'updated_at', ",SUM(value='null') missingCount");
  const currentOptions = { retention: 'current', countLabel: 'current entries', dateBasis: 'last updates',
    retentionDescription: 'Updated in place. Previous versions of these current entries are not retained here.',
    writeBehavior: 'When the associated state changes.', fields: fields(['Current state', 'Latest saved state and update timestamp; private identifiers and values are omitted from this inventory.']) };
  add('settings', 'Current settings and checkpoints', 'These entries keep the application running across restarts. Counts are current entries, and date ranges are their last updates—not a complete history of earlier states.',
    [...stateCategories.map(([id, , label, description]) => item(`state-${id}`, label, description, state.get(id), {
      ...currentOptions, ...(id === 'settings' ? { fields: fields(
        ['Operating settings', 'Configured comfort target and permitted temperature drop.'],
        ['Occupancy', 'Occupied/away mode and planned return time.'],
        ['Temporary overrides', 'Override action and expiry; cleared state may remain as an explicit null entry.'],
        ['Last update', 'When each current settings document was last changed.']) } : id === 'charging' ? { fields: fields(
        ['Persistent charging choices', 'Automatic charging and shared priority, bound to the current equipment identity.'],
        ['Session edits', 'Ready-by time, starting charge, target charge and usable battery capacity for the physical session; these do not replace configured defaults.'],
        ['Session and device state', 'Connection, measured energy, vehicle observations, native readiness, schedule and current execution state.'],
        ['Last update', 'When the current state changed; private device identifiers and payload values are not exposed.']) } : {}) })),
      ...(state.get('other')?.count ? [item('state-other', 'Unrecognized current-state entries', 'Each unrecognized entry is identified below by an opaque reference to avoid exposing private device identifiers. No current writer description is available.', state.get('other'), currentOptions)] : [])]);
  if (state.get('other')?.count) {
    inventoryIssues.push('Current-state entries without a registered writer description are present.');
    groups.at(-1).items.at(-1).breakdown = (yield* request(`SELECT key,updated_at FROM state WHERE NOT
      (${stateCategories.map(([, where]) => `(${where})`).join(' OR ')}) ORDER BY key`, 'all'))
      .map(row => ({ label: `State entry ${opaqueId(row.key)}`, count: 1, firstAt: row.updated_at, lastAt: row.updated_at }));
  }

  const eventCategories = [
    ['charging-checks', "type='charging-session-check'", 'Finalized charging comparisons', 'One immutable reference and estimated energy comparison per Charger 1 session; incomplete coverage is excluded from averages.'],
    ['charging-unallocated', "type='charging-energy-unallocated'", 'Unallocated charger meter increments', 'Measured Charger 2 increments without usable phase shares. Retained as diagnostic evidence; phase energy, charging progress and cost remain unavailable for these intervals.'],
    ['heat-power-config', "type='heat-pump-power-config'", 'Historical heat-pump power assumptions', 'Versioned nominal power assumptions used to reconstruct heat-pump power and timing comparisons from recorded equipment states.'],
    ['decisions', "type='decision'", 'Controller decisions', 'Action, phase, reasons, commands and execution outcomes recorded for each decision.'],
    ['settings', "type IN ('settings-changed','configured-rates-applied','contract-period-added','occupancy-changed','occupancy-expired')", 'Settings and occupancy changes', 'Changes to settings, contract rates and occupied/away selections.'],
    ['heating-automation', "type IN ('heating-automation-changed','heating-pause-changed','heating-pause-ended','heating-phase-changed')", 'Home heating choices and phases', 'Changes to Home automatic-control permission, the scheduled Pause end and recorded controller phase. These describe control choices and requests, not measured heating or equipment power.'],
    ['charging-controls', "type='charging-control-changed'", 'Charging dashboard choices', 'Automatic preferences, shared priority and scoped session instructions committed with their saved state. These are instructions, not native confirmation or measured charging.'],
    ['caravan-controls', "type IN ('caravan-control-changed','caravan-target-humidity-changed')", 'Caravan dashboard choices', 'Automatic power permission, temperature thresholds and target humidity committed with the saved appliance choices. These choices do not establish native settings, power or recording qualification.'],
    ['caravan-target-lost', "type='caravan-target-humidity-lost'", 'Caravan target humidity changed elsewhere', 'One entry when the appliance first reports a target different from the saved one, with its reported power. Retries are not recorded, and the entry does not establish what changed the setting.'],
    ['cycles', "type LIKE 'cycle-%'", 'Cycle events', 'Cycle planning, progression, interruption and completion notifications.'],
    ['heating-scenarios', "type LIKE 'heating-scenario-%'", 'Approved cycle events', 'Explicit scenario approvals, cancellation, expiry and completion. These describe control intent and recorded outcomes, not evidence supplied by simulations.'],
    ['execution', "type LIKE 'h66-%' OR type LIKE 'floor-%' OR type LIKE 'heating-test-%' OR type LIKE 'control-%' OR type='restoration-pending' OR type='simulated-command-readback'", 'Equipment execution and confirmation events', 'Requests, confirmations, failures, restoration and manual-test outcomes.'],
    ['caravan-restoration', "type='caravan-shutdown-restoration-pending'", 'Caravan shutdown restoration', 'Recorded when the application shuts down while Caravan probe restoration is still unconfirmed. This historical event does not establish whether restoration remains pending now.'],
    ['garage-feed', "type='garage-external-temperature-diagnostic'", 'Garage external-temperature problems', 'Local sensor, temperature-control or freeze-protection feed faults and recovery. Fresh measurements remain separate from saved targets.'],
    ['garage-diagnostics', "type='garage-pump-diagnostic'", 'Garage native diagnostic bytes', 'Changes to raw native diagnostic bytes and their availability after genuine observation. These bytes are not interpreted as a diagnosed fault.'],
    ['garage', "type LIKE 'garage-%'", 'Garage control changes', 'Native-setting requests, Normal/Away selections, target changes and warm-up advisories.'],
    ['sensors', "type LIKE 'sensor-%' OR type='equipment-response-reset'", 'Sensor and temperature-reference changes', 'Sensor replacement, movement, calibration and correction boundaries used during reconstruction, and earlier native ROOM change records.'],
    ['mqtt', "type LIKE 'mqtt-%'", 'MQTT connection and acquisition events', 'Connection, subscription and transport failures or recovery, separate from scalar sensor coverage.'],
    ['learning', "type LIKE 'learning-%' OR type LIKE 'checkpoint-%' OR type='scheduled-cycle-rejected'", 'Learning and planning diagnostics', 'Learning worker faults, checkpoint reconstruction and rejected scheduled cycles.'],
    ['history', "type LIKE 'history%'", 'History import and recovery events', 'Import completion and atomic recovery outcomes; source files and private paths are not displayed.'],
    ['application', "type IN ('controller-error','provider-cache-rebuild','settings-reloaded','settings-reload-failed','storage-writer-recovered','storage-writer-recovery-failed','charging-session-check-conflict')", 'Application diagnostics', 'Controller errors, cache rebuilds, configuration reload results and conflicting charger checks.'],
  ];
  const eventTypes = yield* request(`SELECT CASE ${eventCategories.map(([id, where]) => `WHEN ${where} THEN ${quote(id)}`).join(' ')} ELSE 'other' END category,
    type,COUNT(*) count,MIN(at) firstAt,MAX(at) lastAt FROM events GROUP BY category,type ORDER BY type`, 'all');
  const events = new Map();
  for (const row of eventTypes) addCount(events, row.category, row);
  const eventItems = eventCategories.map(([id, , label, description]) => item(`events-${id}`, label, description, events.get(id), {
    writeBehavior: id === 'decisions' ? 'On every recorded controller decision.' : 'When the event occurs.',
    fields: id === 'charging-checks' ? fields(['Period and energy', 'Start/end, source, integrated kWh and final reference kWh.'], ['Coverage', 'Completeness and quality; Charger 2 compares its separate power estimate with native meter increments.'])
      : id === 'charging-unallocated' ? fields(['Interval and reference', 'Source, physical association, source interval and measured kWh increment.'], ['Unavailable allocation', 'Why the increment cannot be assigned to phases; not another energy series.'])
      : id === 'heat-power-config' ? fields(['Nominal powers', 'Compressor, circulation and rated electric-heater power in kW.'], ['Version and effective time', 'Algorithm/configuration version, input mode and effective timestamp.'])
      : fields(['Event type and time', 'What happened and when.'], ['Event context', 'Associated decision, configuration, command, assessment or failure details.']) }));
  if (events.get('other')?.count) eventItems.push(item('events-other', 'Unrecognized event types', 'Distinct event types without a current writer description.', events.get('other'), {
    writeBehavior: 'Unrecognized writer; inspect the current producer before interpreting these events.', fields: fields(['Event type and time', 'What happened and when.'], ['Event context', 'Relevant details; payloads are not exposed here.']) }));
  for (const dataset of eventItems) {
    const category = dataset.id.slice('events-'.length);
    dataset.breakdown = eventTypes.filter(row => row.category === category).map(row => ({
      label: category === 'other' ? `Unrecognized event ${opaqueId(row.type)}` : row.type,
      ...stats(row), writeBehavior: category === 'garage-feed' ? 'On abnormal-status or reason change, and once on recovery.' : dataset.writeBehavior,
    }));
  }
  if (events.get('other')?.count) {
    inventoryIssues.push('Event types without a registered writer description are present.');
    const unknown = eventItems.find(row => row.id === 'events-other');
    unknown.label = 'Unrecognized event types'; unknown.description = 'Each distinct unrecognized event type is counted separately below with an opaque reference; payloads remain private.';
  }
  const counters = yield* aggregate('counters', "COALESCE(source_time,CAST(strftime('%s',observed_date) AS INTEGER)*1000)");
  const annotations = yield* aggregate('annotations', 'start_at', 'COALESCE(end_at,start_at)');
  eventItems.push(item('manual-counters', 'Dated manual runtime counters', 'Manually entered compressor, electric-heater stage and hot-water runtime readings. A date alone does not imply a known time of day.', counters, {
    dateBasis: 'observation dates', datePrecision: 'date', writeBehavior: 'When manual history is added or seeded.',
    fields: fields(['Runtime counters', 'Compressor, electric heater 3 kW, electric heater 6 kW and hot-water hours.'], ['Provenance', 'Observation date, optional precise time, unit and source note.']) }));
  eventItems.push(item('annotations', 'Historical annotations', 'Notes about periods such as absence, heating off, uncertain boundaries and training exclusions.', annotations, {
    dateBasis: 'annotated period start / end', writeBehavior: 'When an annotation is added.',
    fields: fields(['Period and classification', 'Start/end, kind and confidence in the boundaries.'], ['Interpretation', 'Note, provenance and whether the period is excluded from training.']) }));
  add('events', 'Events, manual counters and annotations', 'Recorded decisions and context explain what happened without presenting calculated results as physical measurements.', eventItems);

  const coverage = yield* aggregate('recorder_coverage', 'start_at', 'end_at');
  const metrics = yield* aggregate('recorder_metrics', 'bucket');
  const audits = yield* aggregate('energy_audits', 'source_time');
  const journalEntries = yield* aggregate('learning_journal_entries', 'at');
  const epochs = yield* aggregate('learning_epochs', 'NULL');
  const chargingReports = yield* aggregate('charging_reports', 'started_at', 'COALESCE(ended_at,started_at)');
  const chargingEvents = yield* aggregate('charging_report_events', 'at');
  const chargingContexts = yield* aggregate('charging_report_contexts', 'NULL');
  const chargingReportCounts = yield* request(`SELECT SUM(ended_at IS NULL) active,
    SUM(saved_at IS NOT NULL) saved FROM charging_reports`);
  add('charging_reports', 'Charging session reports',
    'Session summaries and original diagnostic evidence, independent of recorded energy and charger control ownership.', [
      item('charging-reports', 'Session reports', 'Current assessment, observation coverage, finding summaries and saved-report protection.', chargingReports, {
        countLabel: 'sessions', dateBasis: 'connection / session end', retention: 'mixed',
        retentionDescription: 'Completed unsaved reports expire after the configured number of days (30 by default). Active and explicitly saved reports are protected. Completed reports can be explicitly deleted.',
        writeBehavior: 'Created when a connection is observed; bounded assessment and restart checkpoint updated as evidence changes.',
        facts: [{ label: 'Active reports', value: Number(chargingReportCounts.active ?? 0) },
          { label: 'Saved reports', value: Number(chargingReportCounts.saved ?? 0) }],
        fields: fields(['Assessment', 'Outcome, evidence coverage, current observations and recurring finding counts.'],
          ['Retention', 'Session end and explicit saved status; no charger actuation permission.']),
      }),
      item('charging-report-events', 'Session report events', 'Original observations, control transitions, finding episodes and planning snapshots.', chargingEvents, {
        countLabel: 'events', dateBasis: 'event recording time', retention: 'mixed',
        retentionDescription: 'All events survive while their report is retained. Whole-report expiry or deletion removes its owned events; display grouping and paging never discard evidence.',
        writeBehavior: 'Appended on meaningful diagnostic changes; unchanged polls do not produce new instructions.',
        fields: fields(['Evidence', 'Original source and receipt clocks, known values and explicit unavailable states.'],
          ['Planning', 'Recorded input changes and planning snapshots referencing unchanged shared context, separate from physical execution.']),
      }),
      item('charging-report-contexts', 'Shared report context', 'Immutable price arrays and shared forecast context stored once per report and referenced by its original events.', chargingContexts, {
        countLabel: 'contexts', dateBasis: 'dates belong to the referencing events', retention: 'mixed',
        retentionDescription: 'Owned by the session report. Whole-report expiry or deletion removes these contexts together with the referencing events; active and saved reports retain them.',
        writeBehavior: 'Appended only when a report first records distinct context; unchanged content is reused.',
        fields: fields(['Context and interpretation', 'Original price or forecast content, retained without exposing private payloads.'],
          ['Report ownership', 'Context belongs to one report and cannot extend its retention or grant control authority.']),
      }),
    ]);
  const recoveryRuns = yield* aggregate('recovery_runs', 'started_at', 'COALESCE(completed_at,started_at)');
  const recoverySources = yield* aggregate('recovery_provenance', 'NULL');
  const recoveries = yield* aggregate('history_recoveries', 'started_at', 'COALESCE(completed_at,started_at)');
  const recoveryMembers = yield* aggregate('recovery_members', 'NULL');
  const recoveryDecisions = yield* aggregate('recovery_decisions', 'at');
  const historySelections = yield* aggregate('history_selection', 'NULL');
  const recoveryExclusions = yield* aggregate('recovery_exclusions', 'NULL');
  const recoveryFacts = yield* request(`SELECT SUM(active=1) active,SUM(active=0) reverted,
    SUM(completed_at IS NULL) unfinished FROM history_recoveries`);
  // Only exclusions belonging to the published selection count as excluded
  // history. Cycle evidence also follows its selected definition and sample
  // owners. Physical keyset batches keep those checks bounded; stale references
  // to rows no longer retained do not count as excluded source records.
  const excludedRows = function* (table) {
    if (['learning_cycles','learning_cycle_definitions','learning_cycle_samples','learning_cycle_observations'].includes(table))
      return Number((yield* request(`SELECT COUNT(*) count FROM ${table} r
        WHERE NOT EXISTS(SELECT 1 FROM active_${table} selected WHERE selected.id=r.id)`)).count);
    const physical = table === 'learning_journal' ? 'learning_journal_entries' : table;
    const lookup = table === 'import_rows'
      ? "r.import_id=CAST(substr(x.record_key,1,instr(x.record_key,':')-1) AS INTEGER) AND r.row_number=CAST(substr(x.record_key,instr(x.record_key,':')+1) AS INTEGER)"
      : 'r.id=x.record_key';
    return Number((yield* request(`SELECT COUNT(*) count FROM recovery_exclusions x JOIN ${physical} r
      ON ${lookup} AND ${recoveryRecordKey(table)}=x.record_key
      WHERE x.generation=(SELECT generation FROM history_selection WHERE id=1) AND x.table_name=?`, 'get', [table])).count);
  };
  const exclusionsByTable = new Map();
  for (const table of RECOVERABLE_TABLES) exclusionsByTable.set(table, yield* excludedRows(table));
  const selectedExclusions = [...exclusionsByTable.values()].reduce((total, count) => total + count, 0);
  const excludedLearning = yield* excludedRows('learning_journal');
  add('recovery', 'Recovered history and corrections', 'Recoveries retain their original source evidence. Revert and restore change which records charts and learning use; they do not erase the stored source or undo recorded equipment actions. Counts here are records and references, not additional measurements.', [
    item('history-recoveries', 'Recovery operations', 'Persistent identities, sources and outcomes for accepted recoveries, including interrupted work and later reversals.', recoveries, {
      countLabel: 'recoveries', retention: 'mixed', dateBasis: 'recovery start / completion',
      retentionDescription: 'Operation identities and source contributions remain available after reversal; status and completion are updated as work progresses.',
      writeBehavior: 'Created when recovery is accepted; updated during completion, interruption, reversal or restoration.',
      facts: [{ label: 'Currently included recoveries', value: Number(recoveryFacts.active ?? 0) },
        { label: 'Reverted recoveries', value: Number(recoveryFacts.reverted ?? 0) },
        { label: 'Without a completed recovery', value: Number(recoveryFacts.unfinished ?? 0) }],
      fields: fields(['Identity and source', 'Recovery identity, source kind and donor digest; source names and private identifiers are not shown here.'],
        ['Outcome', 'Start/completion timestamps, progress status, current inclusion and aggregate recovery report.']) }),
    item('recovery-members', 'Recovery contributions', 'References bind each accepted contribution to its recovery and source fingerprint, including shared or dependent evidence.', recoveryMembers, {
      countLabel: 'references', dateBasis: 'no independent timestamps stored',
      retentionDescription: 'Retained across reversal and restart so a rejected contribution cannot silently return from another source.',
      writeBehavior: 'Once per distinct recovery and accepted source-record reference.',
      fields: fields(['Contribution reference', 'Recovery identity, dataset and local record reference; individual identities are omitted.'],
        ['Source fingerprint', 'Content identity used to recognize a repeated contribution without treating a different backup as new evidence.']) }),
    item('recovery-decisions', 'Recovery reversal and restoration decisions', 'Immutable decisions record when an entire recovery was excluded or restored.', recoveryDecisions, {
      countLabel: 'decisions', dateBasis: 'decision time', writeBehavior: 'When a verified reversal or restoration publishes its complete history and model.',
      fields: fields(['Decision', 'Recovery reference, include/exclude choice and publication time.'],
        ['Published interpretation', 'History generation and complete model epoch identify the interpretation retained for this decision.'],
        ['Impact', 'Reviewed aggregate impact and reconstruction report; private source details are omitted.']) }),
    item('history-selection', 'Current history selection', 'One current selection connects the charts to the published recovery interpretation. It exists even before any records are recovered.', historySelections, {
      countLabel: 'selection', retention: 'current', dateBasis: 'no independent timestamps stored',
      retentionDescription: 'Updated atomically with the reconstructed model when a reversal or restoration completes.',
      writeBehavior: 'Initialized with the empty database; changed only by complete recovery publication.',
      facts: [{ label: 'Source records excluded from current charts and learning', value: selectedExclusions },
        { label: 'Original learning entries excluded by recovery corrections', value: excludedLearning }],
      fields: fields(['Selection reference', 'Opaque published generation shared by history views; the private reference is not displayed.']) }),
    item('recovery-exclusions', 'Retained exclusion references', 'Each reference excludes one source record or dependent learning entry in one history selection. Previous selections and work in progress can retain additional references.', recoveryExclusions, {
      countLabel: 'references', retention: 'mixed', dateBasis: 'no independent timestamps stored',
      retentionDescription: 'Published selections retain their references; abandoned unpublished work can be removed without deleting original source evidence.',
      writeBehavior: 'Built in the background for a proposed reversal or restoration before atomic publication.',
      fields: fields(['Exclusion reference', 'History generation, dataset and original record reference; no duplicated source payload.']) }),
  ]);
  const otherEpochs = yield* aggregate('learning_journal_entries', 'at', 'at',
    "epoch<>COALESCE((SELECT epoch FROM learning_epochs WHERE input=learning_journal_entries.input),'original')");
  add('support', 'Recording and storage support', 'These support records are stored in addition to measurements. Charts read selected original committed records using SQLite indexes; excluded recovery evidence stays in storage. Display-point reduction and cached chart responses stay in memory; no separate chart summaries are stored in the database.', [
    item('adaptive-observations', 'Saved adaptive measurement history', 'Every saved adaptive dataset is listed here, including recovered history without a current recorder checkpoint. The Adaptive measurements table shows streams with a current checkpoint and their thresholds. Matching signals with the same unit and saving rule are combined across sources.', observations.get('adaptive'), {
      dateBasis: 'observation time, or receipt time when unavailable', writeBehavior: 'When a learned numeric change threshold, quality transition or accumulated-energy interval closure requires a record; unchanged values are not repeated.', fields: observationFields,
      breakdownLabel: 'Measurement / unit / saving rule',
      breakdown: [...observedDatasets.values()].filter(row => row.policy.adaptive).map(row => ({
        ...stats(row), signal: row.signal, unit: row.unit, recordingPolicy: row.policy.id,
        label: `${recordedSignalInfo(row.signal, row.unit).label} (${row.signal}) · ${row.unit} · ${row.policy.label}`,
        dateBasis: 'observation time, or receipt time when unavailable',
      })).sort((a, b) => a.label.localeCompare(b.label)),
    }),
    item('coverage', 'Availability and verification coverage', 'Compact spans distinguish fresh unchanged readings from stale, failed or unavailable acquisition.', coverage, {
      countLabel: 'spans', dateBasis: 'span start / end', retention: 'mixed', retentionDescription: 'New spans are retained; the current unchanged span is extended in place.',
      writeBehavior: 'Updated by acquisition; new span on a status or associated saved-reading change, or after a source-freshness gap.',
      fields: fields(['Status and time span', 'Availability classification, receipt coverage and latest source timestamp.'], ['References', 'Saved observation reference and number of acquisition samples represented.']) }),
    item('recorder-statistics', 'Recording statistics', 'Hourly counts and time-weighted pre-update change statistics used by the recording display and storage optimizer.', metrics, {
      countLabel: 'hourly buckets', dateBasis: 'bucket time', retention: 'rolling', retentionDescription: 'Hourly buckets updated in place; buckets older than seven days are pruned by the recorder.',
      writeBehavior: 'Each acquisition updates its current hourly bucket.',
      fields: fields(['Counts and saved times', 'Polls, saved records, first/last saved receipt times and stale/failed/unavailable acquisitions.'], ['Compression statistics', 'Approximate serialized observation bytes and accumulated normalized pre-update change/time; not per-table disk usage.']) }),
    item('snapshot-content', 'Shared provider snapshot content', 'Immutable deduplicated content shared by timestamped weather and market fetch references listed above.', content, {
      countLabel: 'versions', dateBasis: 'associated fetch times', writeBehavior: 'Once per new content digest.', fields: fields(['Content', 'Provider forecast/price intervals.'], ['Digest', 'Content identity used to reuse unchanged data.']) }),
    item('meter-audits', 'Property cumulative meter readings', 'Property import counters and diagnostic metadata. Charger 1 and Charger 2 use finalized session references instead of cumulative charger counters.', audits, {
      dateBasis: 'meter observation time', writeBehavior: 'When a changed cumulative counter is received; never used to correct estimates or train.',
      fields: fields(['Meter reading', 'Cumulative kWh, source and receipt timestamps, quality.'], ['Diagnostic context', 'Optional stored comparison metadata; current checks can also be calculated read-only from matching energy coverage.']) }),
    item('learning-archive', 'Other model history epochs', 'Original committed learning remains available after a successful recovery. A recovery in progress also stages its candidate history here until verification and publication.', otherEpochs, {
      retention: 'mixed', retentionDescription: 'Successful original epochs remain reconstructible. Compact ordering references reuse original inputs; abandoned unpublished candidates are removed on retry.',
      dateBasis: 'learning record time', writeBehavior: 'During current-format history recovery; source entries are referenced without duplicating their payload.', fields: learningFields }),
    item('learning-epochs', 'Selected model histories', 'One selection per recovered input identifies the complete learning history currently used by the model.', epochs, {
      retention: 'current', retentionDescription: 'Updated atomically with the completed model checkpoint.', countLabel: 'selections',
      writeBehavior: 'On atomic publication of a recovered learning history.', dateBasis: 'no independent timestamps stored' }),
    item('recovery-runs', 'Manual recovery records', 'Recovery boundaries and outcomes identify how combined model history was reconstructed. Counts and dates are shown without source identities or payloads.', recoveryRuns, {
      countLabel: 'recoveries', retention: 'mixed', writeBehavior: 'Created when recovery starts, updated at verified completion; abandoned incomplete runs are removed on retry.',
      retentionDescription: 'Completed recoveries retain their reconstruction boundary; abandoned incomplete jobs are removed on retry.' }),
    item('recovery-provenance', 'Recovered source references', 'Source-to-master reference mappings prevent duplicate imports and keep accepted record references consistent across interrupted recovery attempts.', recoverySources, {
      countLabel: 'references', writeBehavior: 'Once per recovered source record disposition; interruption retries reuse the mapping.', dateBasis: 'no independent timestamps stored',
      fields: fields(['Origin and disposition', 'Opaque source identity, mapped local record reference and whether it was accepted or rejected; values are not displayed.']) }),
  ]);
  if (snapshots.get('other')?.count) groups.at(-1).items.push(item('snapshot-other', 'Other provider fetch references',
    'Additional provider snapshot kinds present in the database.', snapshots.get('other'), { dateBasis: 'fetch time' }));

  const journalTables = [
    ['journal_meta', 'Current transaction checkpoint', 'The durable database identity, sequence and linked commit hash.', 'current', 'NULL'],
    ['journal_commits', 'Committed transactions', 'The retained suffix of ordered commit hashes verifies continuity at recent checkpoints.', 'mixed', 'at'],
    ['journal_changes', 'Recorded row changes', 'Reversible row patches reconstruct recent learning checkpoints and identify changed source records in related backups.', 'mixed', 'NULL'],
    ['journal_pending', 'Uncommitted capture', 'Transaction-local staging; a successfully committed database has no pending rows.', 'current', 'NULL'],
    ['journal_peer', 'Paired catch-up checkpoint', 'The last jointly accepted peer boundary and any interrupted reconciliation progress.', 'current', 'NULL'],
    ['journal_peer_changes', 'Consolidated peer changes', 'One retained base per changed record since the peer checkpoint, including deletions; repeated updates share that record.', 'current', 'NULL'],
    ['journal_peer_before', 'Peer base records', 'One immutable base value for each changed peer record, including deleted records, until acknowledgement.', 'current', 'NULL'],
    ['journal_peer_branches', 'Preserved peer branches', 'Protected divergence preserved by consolidated peer reconciliation.', 'history', 'created_at'],
    ['journal_peer_branch_rows', 'Preserved peer records', 'The affected base and divergent values needed to review a preserved peer branch.', 'history', 'NULL'],
    ['recovery_dependencies', 'Recovery source references', 'Derived references locate learning and assessments affected by a correction.', 'derived', 'NULL'],
    ['learning_epoch_segments', 'Preserved learning prefixes', 'Compact ranges reuse unaffected learning history before the checkpoint used for a correction.', 'history', 'NULL'],
    ['learning_checkpoints', 'Sparse learning checkpoints', 'Validated replay caches preserve efficient recovery after transaction patches expire. Immutable learning inputs remain the reconstruction source.', 'derived', 'at'],
    ['learning_checkpoint_samples', 'Shared prepared learning samples', 'Exact normalized fitting samples are saved once per distinct value and shared by current and sparse checkpoints, including alternate correction interpretations.', 'derived', 'NULL'],
    ['coefficient_generations', 'Coefficient model interpretations', 'Recorded coefficient history is selected atomically with its learned model and correction interpretation.', 'history', 'through_at'],
    ['coefficient_selection', 'Selected coefficient history', 'One current coefficient interpretation per learning input.', 'current', 'NULL'],
    ['coefficient_events', 'Coefficient changes', 'All four coefficients, fitted evidence and change clocks recorded after ordered learning changes; no chart reconstruction is needed.', 'history', 'at'],
    ['coefficient_segments', 'Unchanged coefficient prefixes', 'Compact references retain proven unaffected history before a corrected model suffix.', 'history', 'NULL'],
  ];
  const journalCounts = {};
  for (const [table,,,,time] of journalTables) journalCounts[table] = yield* aggregate(table,time);
  add('transactions', 'Transaction history and retained branches',
    'Transaction patches have bounded retention. Durable checkpoint advancement releases older entries while required application history remains intact. Archived divergent evidence remains available for explicit recovery. These records are not additional measured observations.',
    journalTables.map(([table,label,description,retention,time])=>item(table,label,description,journalCounts[table], {
      retention, dateBasis: time==='NULL' ? 'no independent timestamps stored' : 'transaction time',
      writeBehavior: table==='learning_checkpoint_samples' ? 'Once per distinct prepared sample value, with or in bounded batches before the checkpoint that references it.'
        : table==='learning_checkpoints' ? 'Sparse replay caches saved at committed learning boundaries.'
        : retention==='derived' ? 'Maintained with the owning source record.' : 'Saved atomically with the transaction or explicit rejoin.',
      retentionDescription: ['learning_checkpoints','learning_checkpoint_samples'].includes(table)
        ? 'Derived replay caches remain retained for current and historical checkpoints; no automatic expiry. Original learning inputs remain the reconstruction source.'
        : retention==='mixed' ? 'Bounded transaction suffix; cleanup preserves the durable checkpoint and required application history.'
        : retention==='history' ? 'Retained evidence; no automatic expiry.' : 'Replaced with the current committed value.' })));

  // Physical table accounting is separate from logical dataset counts above:
  // contract periods live inside state documents and snapshot content is shared.
  const tableCounts = {
    observations: totalObservations.count, state: sum([...state.values()]).count, events: sum([...events.values()]).count,
    imports: sum([...imports.values()]).count, import_rows: importRows.count, annotations: annotations.count, counters: counters.count,
    provider_snapshot_fetches: sum([...snapshots.values()]).count, provider_snapshot_contents: contentCount,
    recorder_coverage: coverage.count, recorder_metrics: metrics.count, energy_audits: audits.count,
    learning_journal_entries: journalEntries.count, learning_epochs: epochs.count, recovery_runs: recoveryRuns.count,
    recovery_provenance: recoverySources.count, learning_cycles: cycles.count,
    learning_cycle_definitions: cycleDefinitions.count, learning_cycle_samples: cycleSamples.count, learning_cycle_observations: cycleObservations.count,
    fireplace_events: sum([...fireplace.values()]).count,
    charging_reports: chargingReports.count, charging_report_events: chargingEvents.count, charging_report_contexts: chargingContexts.count,
    history_recoveries: recoveries.count, recovery_members: recoveryMembers.count, recovery_decisions: recoveryDecisions.count,
    history_selection: historySelections.count, recovery_exclusions: recoveryExclusions.count,
    ...Object.fromEntries(Object.entries(journalCounts).map(([table,value])=>[table,value.count])),
  };
  const actualTables = yield* request("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name", 'all');
  if (actualTables.some(({ name }) => !Object.hasOwn(tableCounts, name))) inventoryIssues.push('An unregistered physical table needs a writer and retention description.');
  const tables = [];
  for (const [index, { name }] of actualTables.entries()) tables.push(Object.hasOwn(tableCounts, name) ? { name, rows: tableCounts[name] }
    : { name: `Additional internal table ${index + 1}`, rows: (yield* request(`SELECT COUNT(*) count FROM "${name.replaceAll('"', '""')}"`)).count });
  const selectionTables = RECOVERABLE_TABLES.map(name => ({ name, retainedRows: tableCounts[name],
    selectedRows: tableCounts[name] - exclusionsByTable.get(name), excludedRows: exclusionsByTable.get(name) }));
  const retainedSourceRows = selectionTables.reduce((total, row) => total + row.retainedRows, 0);
  const selectionItem = groups.find(group => group.id === 'recovery').items.find(item => item.id === 'history-selection');
  selectionItem.facts.unshift({ label: 'Retained source records', value: retainedSourceRows },
    { label: 'Source records selected for charts and learning', value: retainedSourceRows - selectedExclusions });
  const viewDescriptions = {
    provider_snapshots: 'Joins all retained fetch references with shared content, including excluded recovery evidence; stores no additional rows.',
    learning_journal: 'Selected complete learning epoch for each input; source entries and other retained epochs are counted in learning_journal_entries.',
    learning_journal_all: 'Resolves compact epoch references to original saved inputs; stores no duplicated payload rows.',
    ...Object.fromEntries(RECOVERABLE_TABLES.map(table => [`active_${table}`, `Selects currently included records from ${table}; excluded originals remain counted in that physical table. This view stores no rows.`])),
    active_provider_snapshots: 'Joins currently included provider fetches and shared content for charts and learning; stores no additional rows.',
  };
  const actualViews = yield* request("SELECT name FROM sqlite_schema WHERE type='view' AND name NOT LIKE 'sqlite_%' ORDER BY name", 'all');
  if (actualViews.some(({ name }) => !Object.hasOwn(viewDescriptions, name)))
    inventoryIssues.push('An unregistered SQL view needs an interpretation description.');
  const views = actualViews.map(({ name }, index) => Object.hasOwn(viewDescriptions, name)
    ? { name, description: viewDescriptions[name] }
    : { name: `Additional internal view ${index + 1}`, description: 'A read-only projection with no physical rows; its interpretation is not registered.' });
  const pageSize = (yield* request('PRAGMA page_size')).page_size;
  const allocatedBytes = (yield* request('PRAGMA page_count')).page_count * pageSize;
  const reusableBytes = (yield* request('PRAGMA freelist_count')).freelist_count * pageSize;
  let physical;
  try {
    const objects = yield* request(`SELECT d.name,s.type,SUM(d.pgsize) bytes FROM dbstat d
      LEFT JOIN sqlite_schema s ON s.name=d.name GROUP BY d.name,s.type`, 'all');
    physical = physicalAllocationFromObjects(objects, { allocatedBytes, reusableBytes });
  } catch (error) {
    if (!/no such (?:table|module): dbstat/.test(error?.message ?? '')) throw error;
    physical = { available: false, reason: 'sqlite-page-statistics-unavailable' };
  }
  const journalAllocation = yield* request('SELECT base_sequence,sequence,retained_bytes,retained_commits FROM journal_meta WHERE id=1');
  const journalRetention = { baseSequence: journalAllocation.base_sequence, headSequence: journalAllocation.sequence,
    payloadBytes: journalAllocation.retained_bytes, commits: journalAllocation.retained_commits, ...JOURNAL_RETENTION };
  const fileBytes = store.path && store.path !== ':memory:' ? fileSize(store.path) : null;
  const walBytes = store.path && store.path !== ':memory:' ? fileSize(`${store.path}-wal`,{missingIsZero:true}) : 0;
  return { generatedAt: now,
    catalogueComplete: inventoryIssues.length === 0, inventoryIssues: [...new Set(inventoryIssues)],
    database: { allocatedBytes, reusableBytes, physical, journalRetention, fileBytes, walBytes, totalFileBytes: fileBytes === null || walBytes === null ? null : fileBytes + walBytes,
      adaptiveEstimatedBytes,adaptiveObservationCount:observations.get('adaptive')?.count ?? 0,
      description: 'Stored source counts include evidence excluded by recovery corrections; selected chart history can contain fewer records. Learning journal counts identify the selected model history separately from other retained epochs. SQLite allocated pages include records, indexes and reusable pages. Main-file plus WAL bytes include temporary journal overhead. Adaptive size estimates retained observation payload and metadata; it excludes SQLite indexes, page overhead and recorder support tables. Chart responses and point reduction use memory.' },
    groups, accounting: { tables, totalRows: tables.reduce((total, table) => total + table.rows, 0),
      views, selection: { tables: selectionTables, retainedSourceRows,
        selectedSourceRows: retainedSourceRows - selectedExclusions, excludedSourceRows: selectedExclusions,
        selectedLearningEntries: sum([...journal.values()]).count, excludedLearningEntries: excludedLearning },
      description: 'Each physical table is counted once here. Dataset counts above overlap where documents contain periods or fetches reference shared content; do not add those dataset counts together.' } };
}
