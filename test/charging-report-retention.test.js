import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/storage/store.js';
import { ChargingSessionDiagnostics } from '../src/charging/session-diagnostics.js';
import { diagnosticStore, readCompleteReport } from './support/charging-report-fixture.js';

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE, START = Date.parse('2026-10-01T12:00:00Z');
function fixture({ store = diagnosticStore(), retentionDays = 30 } = {}) {
  let now = START;
  const reading = value => ({ available: true, value, source: 'easee', measuredAt: now, receivedAt: now });
  const view = { id: 'charger1', association: 'synthetic-report-retention', request: { sessionId: 'first' },
    settings: { enabled: true }, values: { connected: reading(true), powerKw: reading(0), charging: reading(false) },
    control: { phase: 'waiting', session: { connectedAt: START }, snapshot: { online: true, readAt: START } },
    telemetry: { providerConnected: true }, vehicle: { state: 'unidentified' },
    plan: { state: 'waiting', periods: [{ startAt: START + 12 * 60 * MINUTE, endAt: null }] } };
  const observer = new ChargingSessionDiagnostics({ store, clock: () => now, retentionDays });
  const tick = at => { now = at; view.control.snapshot.readAt = at;
    for (const value of Object.values(view.values)) Object.assign(value, { measuredAt: at, receivedAt: at });
    return observer.observe([view], at); };
  // Expiry and removal are independent maintenance writes, one bounded batch each.
  const drain = at => { now = at; let step; do step = observer.maintain(at); while (step.pending || step.removed); };
  return { observer, store, view, tick, drain, setTime(at) { now = at; },
    finish(at) { view.values.connected.value = false; tick(at); },
    start(at, id) { view.request.sessionId = id; view.control.session.connectedAt = at;
      view.values.connected.value = true; return tick(at).chargers[0].current; } };
}
const ref = report => ({ chargerId: report.chargerId, reportId: report.id });

test('expiry follows completion time, protects saved and active reports, and un-saving an expired report deletes its complete history', () => {
  const f = fixture(), first = f.tick(START).chargers[0].current;
  f.observer.saveReport({ ...ref(first), saved: true });
  f.finish(START + MINUTE);
  const second = f.start(START + 2 * MINUTE, 'second'); f.finish(START + 3 * MINUTE);
  const active = f.start(START + 4 * MINUTE, 'third');
  f.tick(START + 30 * DAY + 2 * MINUTE); f.drain(START + 30 * DAY + 2 * MINUTE);
  assert(f.observer.getReport(ref(first))?.saved);
  assert(f.observer.getReport(ref(second)), 'thirty days starts at completion');
  assert(f.observer.getReport(ref(active)), 'active report survives its age');
  f.tick(START + 31 * DAY); f.drain(START + 31 * DAY);
  assert.equal(f.observer.getReport(ref(second)), null);
  assert(f.observer.getReport(ref(first))?.saved);
  assert(f.observer.getReport(ref(active)));
  assert.equal(f.observer.saveReport({ ...ref(first), saved: false }), null);
  assert.equal(f.observer.reportEvents(ref(first)), null);
  f.drain(START + 31 * DAY);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM charging_report_events WHERE report_id=?').get(first.id).n, 0);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM charging_report_contexts WHERE report_id=?').get(first.id).n, 0);
});

test('saving an active report protects subsequent events across restart and equipment replacement', () => {
  const f = fixture({ retentionDays: 1 }), report = f.tick(START).chargers[0].current;
  assert.equal(report.previousEquipment, false);
  f.observer.saveReport({ ...ref(report), saved: true });
  f.view.control.phase = 'unconfirmed'; f.tick(START + MINUTE);
  const count = f.observer.getReport(ref(report)).counts.events;
  const restarted = new ChargingSessionDiagnostics({ store: f.store, clock: () => START + 2 * MINUTE, retentionDays: 1 });
  assert(restarted.getReport(ref(report)).saved);
  f.view.association = 'synthetic-replacement'; f.tick(START + 2 * MINUTE);
  const old = f.observer.getReport(ref(report));
  assert.equal(old.endReason, 'equipment-replaced');
  assert.equal(old.previousEquipment, true);
  assert.equal(f.observer.status().chargers[0].recent[0].previousEquipment, true);
  assert.equal(f.observer.status().chargers[0].current.previousEquipment, false);
  assert.equal(f.observer.listReports({ chargerId: 'charger1', savedOnly: true }).reports[0].previousEquipment, true);
  const replacementReader = new ChargingSessionDiagnostics({ store: f.store });
  assert.equal(replacementReader.getReport(ref(report)).previousEquipment, true);
  assert.equal(old.association, undefined);
  assert(old.counts.events > count);
  f.tick(START + 3 * DAY);
  assert(f.observer.getReport(ref(report))?.saved);
  assert.equal(f.observer.listReports({ chargerId: 'charger1', savedOnly: true }).reports[0].id, report.id);
});

test('reports without a recorded current equipment scope do not claim an equipment match or replacement', () => {
  const f = fixture(), report = f.tick(START).chargers[0].current;
  f.finish(START + MINUTE);
  f.store.db.prepare('DELETE FROM state WHERE key=?').run(f.observer.key);
  const reader = new ChargingSessionDiagnostics({ store: f.store });
  assert.equal(reader.getReport(ref(report)).previousEquipment, undefined);
  assert.equal(reader.listReports({ chargerId: 'charger1' }).reports[0].previousEquipment, undefined);
  assert.equal(reader.status().chargers[0].recent[0].previousEquipment, undefined);
});

test('completed reports can be deleted without deleting independent history or resurrecting on replay', () => {
  const f = fixture(), report = f.tick(START).chargers[0].current;
  assert.throws(() => f.observer.deleteReport(ref(report)), error => error.code === 'active-report');
  f.store.setState('unrelated-energy-state', { retained: true });
  f.observer.saveReport({ ...ref(report), saved: true }); f.finish(START + MINUTE);
  assert.equal(f.observer.deleteReport(ref(report)), true);
  assert.equal(f.observer.deleteReport(ref(report)), false);
  assert.deepEqual(f.store.getState('unrelated-energy-state'), { retained: true });
  f.view.values.connected.value = true;
  assert.equal(f.tick(START + 2 * MINUTE).chargers[0].current, null);
  const restarted = new ChargingSessionDiagnostics({ store: f.store, clock: () => START + 3 * MINUTE });
  assert.equal(restarted.observe([f.view], START + 3 * MINUTE).chargers[0].current, null);
  f.drain(START + 3 * MINUTE);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM charging_report_events').get().n, 0);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM charging_report_contexts').get().n, 0);
});

test('paged reports and filtered events are stable with equal timestamps and concurrent newer inserts', () => {
  const f = fixture();
  for (let index = 0; index < 9; index++) { f.start(START + index * 2 * MINUTE, `session-${index}`); f.finish(START + (index * 2 + 1) * MINUTE); }
  const first = f.observer.listReports({ chargerId: 'charger1', limit: 3 });
  assert.equal(first.reports.length, 3); assert(first.nextBefore);
  f.start(START + 20 * MINUTE, 'newer');
  const second = f.observer.listReports({ chargerId: 'charger1', limit: 3, before: first.nextBefore });
  const third = f.observer.listReports({ chargerId: 'charger1', limit: 3, before: second.nextBefore });
  assert.equal(third.nextBefore, null);
  assert.equal(new Set([...first.reports, ...second.reports, ...third.reports].map(row => row.id)).size, 9);
  const report = first.reports[0], complete = readCompleteReport(f.observer, report);
  const ids = []; let before = null;
  do { const page = f.observer.reportEvents({ ...ref(report), before, limit: 2 }); ids.push(...page.events.map(row => row.id)); before = page.nextBefore; } while (before);
  assert.equal(new Set(ids).size, complete.counts.events);
  for (const [filter, expected] of [['plans', 'plan'], ['control', 'control']]) {
    const page = f.observer.reportEvents({ ...ref(report), filter });
    assert(page.events.length); assert(page.events.every(row => row.kind === expected || filter === 'plans' && row.kind === 'shared'));
    if (filter === 'plans') assert(page.events.every(row => row.kind === 'plan' ? row.plan?.inputs
      : row.shared?.peers.length === 2 && row.shared.proposed && row.shared.adopted));
  }
  assert.throws(() => f.observer.listReports({ chargerId: 'charger1', limit: 101 }), /limit/);
  assert.throws(() => f.observer.reportEvents({ ...ref(report), before: 'NaN' }), /cursor/);
  assert.throws(() => f.observer.reportEvents({ ...ref(report), filter: 'retired-filter' }), /filter/);
});

test('report cursors seek both directions through large archives and sparse saved collections without writes', () => {
  const f = fixture(), seed = f.tick(START).chargers[0].current;
  f.finish(START + MINUTE);
  const row = f.store.db.prepare('SELECT * FROM charging_reports WHERE report_id=?').get(seed.id);
  const insert = f.store.db.prepare(`INSERT INTO charging_reports
    (namespace,charger_id,report_id,association,started_at,ended_at,saved_at,summary,checkpoint) VALUES(?,?,?,?,?,?,?,?,?)`);
  const expected = [];
  for (let batch = 0; batch < 2500; batch += 20) f.store.transaction(() => {
    for (let index = batch + 1; index <= batch + 20; index++) {
      const id = index.toString(16).padStart(64, '0'), startedAt = START + Math.floor(index / 2) * MINUTE;
      const summary = { ...JSON.parse(row.summary), id, startedAt, endedAt: startedAt + 1000, saved: index % 17 === 0 };
      insert.run(row.namespace, 'charger1', id, row.association, startedAt, summary.endedAt,
        summary.saved ? startedAt : null, JSON.stringify(summary), row.checkpoint);
      expected.push(summary);
    }
  });
  expected.sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id));
  const beforeChanges = f.store.db.prepare('SELECT total_changes() AS n').get().n;
  for (const savedOnly of [false, true]) {
    const ordered = expected.filter(row => !savedOnly || row.saved);
    const first = f.observer.listReports({ chargerId: 'charger1', savedOnly, limit: 20 });
    assert.deepEqual(first.reports.map(row => row.id), ordered.slice(0, 20).map(row => row.id));
    assert.equal(first.nextAfter, null);
    let page = first;
    for (let index = 1; index < 6; index++) page = f.observer.listReports({ chargerId: 'charger1', savedOnly, before: page.nextBefore, limit: 20 });
    assert.deepEqual(page.reports.map(row => row.id), ordered.slice(100, 120).map(row => row.id));
    for (let index = 0; index < 5; index++) page = f.observer.listReports({ chargerId: 'charger1', savedOnly, after: page.nextAfter, limit: 20 });
    assert.deepEqual(page.reports, first.reports);
    assert.equal(page.nextAfter, null);
  }
  for (const [operator, order] of [['<', 'DESC'], ['>', 'ASC']]) {
    const plan = f.store.db.prepare(`EXPLAIN QUERY PLAN SELECT report_id,summary FROM charging_reports
      WHERE namespace=? AND charger_id=? AND (started_at,report_id)${operator}(?,?)
      ORDER BY started_at ${order},report_id ${order} LIMIT 20`).all(row.namespace, 'charger1', START, seed.id);
    assert(plan.some(row => /charging_reports_history.*started_at/.test(row.detail)), JSON.stringify(plan));
    assert(!plan.some(row => /TEMP B-TREE|SCAN charging_reports/.test(row.detail)), JSON.stringify(plan));
  }
  assert.equal(f.store.db.prepare('SELECT total_changes() AS n').get().n, beforeChanges);
});

test('session cursors remain usable when their boundary report is deleted', () => {
  const f = fixture(), reports = [];
  for (let index = 0; index < 9; index++) {
    reports.push(f.start(START + index * 2 * MINUTE, `cursor-session-${index}`));
    f.finish(START + (index * 2 + 1) * MINUTE);
  }
  const first = f.observer.listReports({ chargerId: 'charger1', limit: 3 });
  f.observer.deleteReport({ chargerId: 'charger1', reportId: first.reports.at(-1).id });
  const second = f.observer.listReports({ chargerId: 'charger1', before: first.nextBefore, limit: 3 });
  assert.deepEqual(second.reports.map(row => row.id), reports.slice(3, 6).reverse().map(row => row.id));
  f.observer.deleteReport({ chargerId: 'charger1', reportId: second.reports[0].id });
  const newer = f.observer.listReports({ chargerId: 'charger1', after: second.nextAfter, limit: 3 });
  assert.deepEqual(newer.reports.map(row => row.id), first.reports.slice(0, 2).map(row => row.id));
  assert.equal(newer.nextAfter, null);
});

test('price contexts are reused without changing event horizons, bounded pages or report ownership', t => {
  const f = fixture(), horizon = START + DAY;
  f.view.deadlineAt = horizon;
  f.view.plan.priceSnapshot = Array.from({ length: 96 }, (_, index) =>
    [START + index * 15 * MINUTE, START + (index + 1) * 15 * MINUTE, 2 + index % 7]);
  f.view.plan.reason = 'cheapest-feasible-periods';
  const first = f.tick(START).chargers[0].current;
  for (let index = 1; index <= 100; index++) {
    f.view.plan.assumptions = index % 2 ? [{ code: 'maximum-available-current', maximumCurrentA: 16, source: 'configured-maximum' }] : [];
    f.tick(START + index * 10);
  }
  const report = f.observer.getReport(ref(first));
  const complete = readCompleteReport(f.observer, report);
  assert.equal(complete.plans.length, 101, 'Genuine changed assumptions remain individually interpretable');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM charging_report_contexts WHERE report_id=? AND kind='prices'").get(first.id).n, 1);
  for (const plan of complete.plans) {
    assert.equal(plan.priceIntervals[0].startAt, plan.at, 'The API restores each original selected horizon');
    assert.equal(plan.priceIntervals.at(-1).endAt, horizon);
    assert.equal(plan.priceIntervals.length, 96);
  }
  const payloadBytes = f.store.db.prepare('SELECT sum(length(payload)) n FROM charging_report_events WHERE report_id=?').get(first.id).n;
  const contextBytes = f.store.db.prepare('SELECT sum(length(payload)) n FROM charging_report_contexts WHERE report_id=?').get(first.id).n;
  const expandedBytes = complete.timeline.reduce((sum, row) => sum + JSON.stringify(row).length, 0);
  assert.ok(payloadBytes + contextBytes < expandedBytes * .45, 'Repeated forecast inputs no longer dominate stored event payloads');
  t.diagnostic(`Synthetic 101-plan report: event+context JSON ${payloadBytes + contextBytes} bytes vs ${expandedBytes} bytes expanded (${Math.round(100 * (payloadBytes + contextBytes) / expandedBytes)}%). Excludes SQLite/journal allocation.`);
  const reader = new ChargingSessionDiagnostics({ store: f.store, clock: () => START + 1000 });
  assert.equal(reader.reportEvents({ ...ref(first), filter: 'plans', limit: 2 }).events.length, 2);
  assert.deepEqual(readCompleteReport(reader, reader.getReport(ref(first))).plans, complete.plans);
  f.observer.saveReport({ ...ref(first), saved: true }); f.finish(START + MINUTE);
  const second = f.start(START + 2 * MINUTE, 'second-context-owner');
  const foreign = f.store.db.prepare("SELECT id FROM charging_report_contexts WHERE report_id=? AND kind='prices'").get(first.id).id;
  assert.throws(() => f.store.db.prepare('UPDATE charging_report_events SET price_context_id=? WHERE report_id=? AND price_context_id IS NOT NULL')
    .run(foreign, second.id), /FOREIGN KEY/);
  assert.equal(f.observer.deleteReport(ref(first)), true);
  f.drain(START + 2 * MINUTE);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM charging_report_contexts WHERE report_id=?').get(first.id).n, 0);
  assert.ok(f.store.db.prepare('SELECT count(*) n FROM charging_report_contexts WHERE report_id=?').get(second.id).n > 0);
  assert.ok(f.observer.reportEvents({ ...ref(second), filter: 'plans' }).events.find(row => row.plan).plan.priceIntervals.length);
  assert.deepEqual(f.store.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('bounded report reads reject damaged context hashes, wrong kinds and retired inline prices without mutation', () => {
  const f = fixture(); f.view.deadlineAt = START + DAY;
  f.view.plan.priceSnapshot = [[START, START + DAY, 4]];
  const report = f.tick(START).chargers[0].current;
  const event = f.store.db.prepare('SELECT * FROM charging_report_events WHERE price_context_id IS NOT NULL').get();
  const price = f.store.db.prepare('SELECT * FROM charging_report_contexts WHERE id=?').get(event.price_context_id);
  const model = f.store.db.prepare("SELECT id FROM charging_report_contexts WHERE kind='model'").get();
  const rejectWithoutMutation = () => {
    const before = f.store.checkpoint();
    assert.throws(() => f.observer.reportEvents(ref(report)), /Unsupported charging report context/);
    assert.deepEqual(f.store.checkpoint(), before);
  };
  f.store.db.prepare('UPDATE charging_report_contexts SET digest=? WHERE id=?').run('0'.repeat(64), price.id);
  rejectWithoutMutation();
  f.store.db.prepare('UPDATE charging_report_contexts SET digest=? WHERE id=?').run(price.digest, price.id);
  f.store.db.prepare('UPDATE charging_report_events SET price_context_id=? WHERE id=?').run(model.id, event.id);
  rejectWithoutMutation();
  const retired = JSON.parse(event.payload); retired.plan.priceIntervals = [];
  f.store.db.prepare('UPDATE charging_report_events SET price_context_id=NULL,payload=? WHERE id=?').run(JSON.stringify(retired), event.id);
  rejectWithoutMutation();
});

test('repeated control findings retain every episode and material cause while summaries remain compact', () => {
  const f = fixture(); let report;
  for (let episode = 0; episode < 30; episode++) {
    const at = START + episode * 4 * MINUTE;
    f.view.control.phase = 'pause-unconfirmed'; f.view.control.errorCode = episode === 25 ? 'invalid-plan' : null;
    f.tick(at); report = f.tick(at + 3 * MINUTE).chargers[0].current;
    f.view.control.phase = 'waiting'; f.view.control.errorCode = null; report = f.tick(at + 3 * MINUTE + 1).chargers[0].current;
  }
  const summary = report.findings.find(row => row.code === 'control-unconfirmed');
  assert.equal(summary.count, 30); assert(summary.resolvedAt !== null);
  assert.equal(report.findings.filter(row => row.code === 'control-unconfirmed').length, 1);
  const complete = readCompleteReport(f.observer, report);
  const raised = complete.timeline.filter(row => row.kind === 'finding' && row.code === 'control-unconfirmed');
  const recovered = complete.timeline.filter(row => row.kind === 'recovery' && row.code === 'control-unconfirmed');
  assert.equal(raised.length, 30); assert.equal(recovered.length, 30);
  assert.equal(raised[25].context.errorCode, 'invalid-plan');
  assert.equal(raised[0].context.errorCode, null);
  assert.equal(complete.timeline.length, report.counts.events);
  assert.equal(report.recoveredCount, 30);
});

test('failed append rolls back events, summary and checkpoint together without corrupting retry', () => {
  const f = fixture(), first = f.tick(START).chargers[0].current;
  const state = structuredClone(f.observer.state), before = readCompleteReport(f.observer, first);
  const contexts = f.store.db.prepare('SELECT * FROM charging_report_contexts').all();
  f.store.db.exec("CREATE TEMP TRIGGER fail_report_append BEFORE INSERT ON charging_report_events BEGIN SELECT RAISE(ABORT,'synthetic append failure'); END");
  f.view.control.phase = 'unconfirmed';
  assert.throws(() => f.tick(START + MINUTE), /synthetic append failure/);
  assert.deepEqual(f.observer.state, state);
  assert.equal(f.observer.getReport(ref(first)).counts.events, first.counts.events);
  assert.equal(readCompleteReport(f.observer, first).timeline.length, before.timeline.length);
  assert.deepEqual(f.store.db.prepare('SELECT * FROM charging_report_contexts').all(), contexts);
  f.store.db.exec('DROP TRIGGER fail_report_append'); f.tick(START + MINUTE + 1);
  const after = readCompleteReport(f.observer, f.observer.getReport(ref(first)));
  assert.equal(after.timeline.filter(row => row.kind === 'control' && row.code === 'unconfirmed').length, 1);
});

test('saved metadata written through another report reader survives observer checkpoint updates', () => {
  const f = fixture(), report = f.tick(START).chargers[0].current;
  const writer = new ChargingSessionDiagnostics({ store: f.store, clock: () => START + 1 });
  writer.saveReport({ ...ref(report), saved: true });
  f.view.control.phase = 'unconfirmed'; f.tick(START + MINUTE);
  assert(f.observer.getReport(ref(report)).saved);
  const restarted = new ChargingSessionDiagnostics({ store: f.store });
  assert(restarted.getReport(ref(report)).saved);
});

test('read-only construction and pagination never prune old reports or mutate the database', t => {
  const dir = mkdtempSync(join(tmpdir(), 'charging-report-reader-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'fixture.sqlite'), writable = new Store(path);
  const f = fixture({ store: writable }), report = f.tick(START).chargers[0].current;
  f.finish(START + MINUTE); writable.close();
  const store = new Store(path, { readOnly: true }); t.after(() => store.close());
  const reader = new ChargingSessionDiagnostics({ store, clock: () => START + 400 * DAY, retentionDays: 1 });
  assert(reader.getReport(ref(report)));
  assert.equal(reader.listReports({ chargerId: 'charger1' }).reports.length, 1);
  assert(reader.reportEvents(ref(report)).events.length);
  assert.throws(() => reader.saveReport({ ...ref(report), saved: true }), /read-only/);
  assert.throws(() => reader.deleteReport(ref(report)), /read-only/);
  assert.throws(() => reader.observe([], START + 400 * DAY), /read-only/);
  assert.throws(() => reader.maintain(START + 400 * DAY), /read-only/);
  assert.equal(reader.maintenanceDue(START + 400 * DAY), false);
});

test('a changed control failure remains visible within the same active finding episode', () => {
  const f = fixture(); f.view.control.phase = 'pause-unconfirmed'; f.tick(START);
  const report = f.tick(START + 3 * MINUTE).chargers[0].current;
  f.view.control.errorCode = 'invalid-plan'; f.tick(START + 3 * MINUTE + 1);
  const current = f.observer.getReport(ref(report));
  assert.equal(current.findings.find(row => row.code === 'control-unconfirmed').count, 1);
  const changes = f.observer.reportEvents({ ...ref(report), filter: 'findings' }).events;
  const update = changes.find(row => row.kind === 'finding-update');
  assert.equal(update.context.errorCode, 'invalid-plan'); assert.equal(update.episode, 1);
  assert.equal(changes.filter(row => row.kind === 'recovery').length, 0);
});

test('report event sequence ignores interleaved charging points and expiry batches whole reports', () => {
  const f = fixture({ retentionDays: 1 }), first = f.tick(START).chargers[0].current;
  const secondView = structuredClone(f.view); secondView.id = 'charger2'; secondView.association = 'synthetic-second-point';
  f.observer.observe([secondView], START);
  f.view.control.phase = 'unconfirmed'; f.tick(START + MINUTE);
  const events = readCompleteReport(f.observer, f.observer.getReport(ref(first))).timeline;
  assert.deepEqual(events.map(row => row.sequence), events.map((_, index) => index + 1));
  assert(events.some((row, index) => index > 0 && row.id !== events[index - 1].id + 1), 'global cursors can skip another report');
  f.finish(START + 2 * MINUTE);
  const second = f.start(START + 3 * MINUTE, 'second'); f.finish(START + 4 * MINUTE);
  f.tick(START + 2 * DAY);
  assert(f.observer.getReport(ref(first)), 'observation never expires reports');
  f.observer.maintain(START + 2 * DAY);
  assert.equal(f.observer.getReport(ref(first)), null);
  assert(f.observer.getReport(ref(second)), 'one complete report is expired per maintenance step');
  f.observer.maintain(START + 2 * DAY + 1);
  assert.equal(f.observer.getReport(ref(second)), null);
});

test('a report beyond one journal capture bound expires in bounded batches, hidden from readers across restart', () => {
  const f = fixture({ retentionDays: 1 }), report = f.tick(START).chargers[0].current;
  f.finish(START + MINUTE);
  const kept = f.start(START + 2 * MINUTE, 'kept-active');
  // Quote-heavy JSON doubles its journal escaping. 3,200 rows exceed the
  // controller writer's journal capture bound when removed together.
  const payload = JSON.stringify({ kind: 'evidence', quoted: '"'.repeat(1200), text: 'x'.repeat(800) });
  const insert = f.store.db.prepare(`INSERT INTO charging_report_events(namespace,charger_id,report_id,at,category,payload)
    VALUES(?,?,?,?,'evidence',?)`);
  for (let batch = 0; batch < 8; batch++)
    f.store.transaction(() => { for (let row = 0; row < 400; row++) insert.run(f.observer.key, 'charger1', report.id, START + 30_000, payload); });
  const rows = id => f.store.db.prepare('SELECT count(*) n FROM charging_report_events WHERE report_id=?').get(id).n;
  assert.equal(rows(report.id) > 3200, true);
  assert.throws(() => f.store.transaction(() => f.store.db.prepare('DELETE FROM charging_reports WHERE report_id=?').run(report.id)),
    error => error.code === 'journal_main_thread_transaction_too_large', 'one whole-report delete exceeds the bound');

  // Observation inside its caller's charging transaction never expires reports.
  f.store.transaction(() => f.tick(START + 2 * DAY));
  assert(f.observer.getReport(ref(report)));
  assert.equal(f.observer.maintenanceDue(START + 2 * DAY), true);

  let step = f.observer.maintain(START + 2 * DAY);
  assert.deepEqual(step, { pending: 1, removed: null });
  assert.equal(f.observer.getReport(ref(report)), null, 'queued expiry hides the whole report at once');
  assert.equal(f.observer.reportEvents(ref(report)), null);
  assert(!f.observer.listReports({ chargerId: 'charger1' }).reports.some(row => row.id === report.id));
  assert(!f.observer.status(START + 2 * DAY).chargers[0].recent.some(row => row.id === report.id));
  assert.equal(f.observer.deleteReport(ref(report)), false);
  assert.equal(f.observer.saveReport({ ...ref(report), saved: true }), null);

  const restarted = new ChargingSessionDiagnostics({ store: f.store, clock: () => START + 2 * DAY, retentionDays: 1 });
  assert.equal(restarted.getReport(ref(report)), null, 'the hidden state survives restart');
  assert.equal(restarted.maintenanceDue(START + 2 * DAY), true);
  let steps = 1;
  do { step = restarted.maintain(START + 2 * DAY); steps++; } while (!step.removed);
  assert.deepEqual(step, { pending: 0, removed: ref(report) });
  assert(steps > 4, `removal used ${steps} bounded batches`);
  assert.equal(rows(report.id), 0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM charging_report_contexts WHERE report_id=?').get(report.id).n, 0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM charging_reports WHERE report_id=?').get(report.id).n, 0);
  assert.equal(f.store.getState(`${f.observer.key}:removals`), null);
  assert(restarted.getReport(ref(kept)), 'an active report is untouched');
  assert.deepEqual(f.store.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('explicit deletion queues behind earlier removals and malformed removal state is rejected', () => {
  const f = fixture(), reports = [];
  for (let index = 0; index < 3; index++) { reports.push(f.start(START + index * 2 * MINUTE, `queued-${index}`)); f.finish(START + (index * 2 + 1) * MINUTE); }
  assert.equal(f.observer.deleteReport(ref(reports[0])), true);
  assert.equal(f.observer.deleteReport(ref(reports[1])), true);
  assert.deepEqual(f.observer.listReports({ chargerId: 'charger1' }).reports.map(row => row.id), [reports[2].id]);
  assert.deepEqual(f.observer.maintain(START + 10 * MINUTE).removed, ref(reports[0]));
  assert.deepEqual(f.observer.maintain(START + 10 * MINUTE).removed, ref(reports[1]));
  assert(f.observer.getReport(ref(reports[2])));
  for (const value of [{ version: 1, reports: [] }, { version: 2, reports: [ref(reports[2])] },
    { version: 1, reports: [ref(reports[2]), ref(reports[2])] }, { version: 1, reports: [{ ...ref(reports[2]), extra: true }] }]) {
    f.store.setState(`${f.observer.key}:removals`, value);
    assert.throws(() => new ChargingSessionDiagnostics({ store: f.store }), /Unsupported charging diagnostics/);
  }
});
