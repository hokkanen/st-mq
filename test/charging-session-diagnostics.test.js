import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnosticStore, diagnosticRows, readCompleteReport } from './support/charging-report-fixture.js';
import { ChargingSessionDiagnostics, chargingDiagnosticSessionId } from '../src/charging/session-diagnostics.js';
import { chargingReportSummary } from '../chart/charging-diagnostics.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/storage/store.js';

const MINUTE = 60_000, now = Date.parse('2026-09-28T18:00:00Z');
const reading = (value, source = 'easee', at = now) => ({ value, source, available: true, measuredAt: at, receivedAt: at });
function charger() {
  return { id: 'charger1', association: 'synthetic-private-equipment', provider: 'easee',
    request: { sessionId: 'synthetic-private-session', revision: 1 }, settings: { enabled: true },
    control: { phase: 'released', released: true, session: { connectedAt: now, connected: true }, snapshot: { online: true, readAt: now } },
    values: { connected: reading(true), charging: reading(true), powerKw: reading(10.8),
      soc: reading(50, 'teslamate'), minimumSoc: reading(80, 'teslamate'), vehicleCeilingSoc: reading(90, 'teslamate'),
      capacityKwh: { ...reading(57, 'manual-fallback'), assumed: true }, availableCurrentA: reading(16) },
    telemetry: { providerConnected: true }, vehicle: { id: 'tesla', state: 'identified' },
    identification: { phase: 'completed', active: false }, deadlineAt: now + 8 * 60 * MINUTE,
    plan: { periods: [{ startAt: now, endAt: null }], finalStartAt: now, feasible: true },
    progress: { remainingGridKwh: 18, deliveredGridKwh: 0, connectionAt: now,
      basis: { energyCoverageIncomplete: false, lastMeasuredAt: now } } };
}
function refresh(view, at) {
  view.control.snapshot.readAt = at;
  for (const key of ['connected', 'charging', 'powerKw', 'availableCurrentA']) Object.assign(view.values[key], { measuredAt: at, receivedAt: at });
  return view;
}
function fixture() {
  const store = diagnosticStore(), data = { values: () => diagnosticRows(store) };
  const observer = new ChargingSessionDiagnostics({ store, clock: () => now });
  return { store, observer, data,
    observe: (view, at = now) => readCompleteReport(observer, observer.observe([view], at).chargers[0].current) };
}

test('a provisional forecast does not hide measured charging during an installed hold', () => {
  const { observe } = fixture(), view = charger();
  const startAt = now + 30 * MINUTE;
  Object.assign(view.control, { phase: 'paused', released: false, pauseConfirmed: true,
    execution: { periods: [{ startAt, endAt: null }], finalStartAt: startAt } });
  Object.assign(view.plan, { reason: 'insufficient-time', feasible: false, provisional: true });
  view.values.charging.value = false; view.values.powerKw.value = 0;
  const held = observe(view);
  assert.equal(held.current.expectation, 'hold');
  assert.equal(held.current.instructionBasis, 'installed-execution');
  assert.equal(held.current.pauseConfirmed, true);

  view.values.charging.value = true; view.values.powerKw.value = 10.8;
  observe(refresh(view, now + 3 * MINUTE), now + 3 * MINUTE);
  const drawing = observe(refresh(view, now + 6 * MINUTE), now + 6 * MINUTE);
  assert(drawing.findings.some(row => row.code === 'charging-during-hold' && row.resolvedAt === null));
});

test('RPC requests resolve the retained report even when native and canonical session tokens differ', () => {
  const { observer, observe } = fixture(), view = charger(); view.id = 'charger2';
  const report = observe(view), native = { connected: true, connectedAt: now, sessionId: 'fixture-different-native-session' };
  assert.notEqual(native.sessionId, view.request.sessionId);
  assert.equal(observer.rpcReportId(view.association, native), report.id);
  assert.equal(observer.rpcReportId('fixture-other-equipment', native), null);
  assert.equal(observer.rpcReportId(view.association, { ...native, connectedAt: now + 1 }), null);
  assert.equal(observer.rpcReportId(view.association, { ...native, connected: false }), null);
  assert.equal(observer.rpcReportId(view.association, null), null);
});

test('RPC diagnostics append to the original active or closed report without changing physical assessments', () => {
  const { store, observer, observe } = fixture(), view = charger(); view.id = 'charger2';
  const initial = observe(view);
  const rpc = { reportId: initial.id, at: now + 6000, requestedAt: now + 1000, timedOutAt: now + 6000,
    method: 'Boolean.Set', role: 'start_charging', replyBudgetMs: 5000, elapsedMs: 5000, mutation: true };
  assert.equal(observer.recordRpcDiagnostic('shelly-rpc-timeout', rpc), true);
  const active = observer.getReport({ chargerId: 'charger2', reportId: initial.id });
  assert.equal(active.counts.events, initial.counts.events + 1); assert.deepEqual(active.current, initial.current);
  assert.deepEqual(active.coverage, initial.coverage); assert.deepEqual(active.findings, initial.findings);
  const disconnected = refresh(structuredClone(view), now + 7000); disconnected.values.connected.value = false;
  observer.observe([disconnected], now + 7000);
  const closed = observer.getReport({ chargerId: 'charger2', reportId: initial.id });
  const next = refresh(structuredClone(view), now + 8000);
  next.request.sessionId = 'fixture-next-session'; next.control.session.connectedAt = next.progress.connectionAt = now + 8000;
  const newer = observe(next, now + 8000);
  assert.notEqual(newer.id, initial.id);
  const late = { ...rpc, at: now + 9000, receivedAt: now + 9000, elapsedMs: 8000, afterTimeoutMs: 3000,
    outcome: 'success', sameSession: false };
  assert.equal(observer.recordRpcDiagnostic('shelly-rpc-late-reply', late), true);
  const reopened = new ChargingSessionDiagnostics({ store, clock: () => now + 10000 });
  const original = readCompleteReport(reopened, reopened.getReport({ chargerId: 'charger2', reportId: initial.id }));
  const events = original.timeline.filter(row => row.rpc);
  assert.deepEqual(events.map(row => row.code), ['shelly-rpc-timeout', 'shelly-rpc-late-reply']);
  assert.equal(events[1].at, now + 9000); assert.equal(events[1].rpc.requestedAt, now + 1000);
  assert.equal(original.endedAt, closed.endedAt); assert.deepEqual(original.outcome, closed.outcome);
  assert.deepEqual(original.current, closed.current); assert.deepEqual(original.coverage, closed.coverage);
  assert.equal(reopened.getReport({ chargerId: 'charger2', reportId: newer.id }).counts.events, newer.counts.events);
});

test('RPC recording rolls back atomically and never resurrects deleted reports', () => {
  const { store, observer, observe } = fixture(), view = charger(); view.id = 'charger2';
  const initial = observe(view), rpc = { reportId: initial.id, at: now + 5000, requestedAt: now, elapsedMs: 5000 };
  assert.throws(() => store.transaction(() => {
    observer.recordRpcDiagnostic('shelly-rpc-timeout', rpc); throw Error('fixture-rollback');
  }), /fixture-rollback/);
  assert.equal(observer.getReport({ chargerId: 'charger2', reportId: initial.id }).counts.events, initial.counts.events);
  assert.equal(observer.reportEvents({ chargerId: 'charger2', reportId: initial.id }).events.some(row => row.rpc), false);
  view.values.connected.value = false; refresh(view, now + 6000); observer.observe([view], now + 6000);
  observer.deleteReport({ chargerId: 'charger2', reportId: initial.id });
  assert.equal(observer.recordRpcDiagnostic('shelly-rpc-late-reply', rpc), false);
  assert.equal(observer.getReport({ chargerId: 'charger2', reportId: initial.id }), null);
});

test('worker RPC report COMMIT failure preserves the previous checkpoint and in-memory report', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-rpc-report-'));
  const store = new Store(join(directory, 'recording.sqlite'));
  t.after(async () => { await store.close(); rmSync(directory, { recursive: true, force: true }); });
  const observer = new ChargingSessionDiagnostics({ store, clock: () => now });
  const view = charger(); view.id = 'charger2';
  const initial = observer.observe([view], now).chargers[0].current;
  await store.startWriter();
  const request = store.writer.request.bind(store.writer); let fail = true;
  store.writer.request = (operation, args) => {
    if (operation === 'commit' && fail) {
      fail = false;
      return Promise.reject(Object.assign(Error('fixture-report-commit-failure'), { code: 'ERR_SQLITE_ERROR', errcode: 10 }));
    }
    return request(operation, args);
  };
  const rpc = { reportId: initial.id, at: now + 6000, requestedAt: now + 1000, timedOutAt: now + 6000,
    elapsedMs: 5000, method: 'Boolean.Set', replyBudgetMs: 5000 };
  await assert.rejects(store.runWrite(() => observer.recordRpcDiagnostic('shelly-rpc-timeout', rpc),
    { priority: 'background' }), /fixture-report-commit-failure/);
  assert.equal(observer.getReport({ chargerId: 'charger2', reportId: initial.id }).counts.events, initial.counts.events);
  const restored = new ChargingSessionDiagnostics({ store, clock: () => now });
  assert.equal(restored.getReport({ chargerId: 'charger2', reportId: initial.id }).counts.events, initial.counts.events);
  await store.runWrite(() => observer.recordRpcDiagnostic('shelly-rpc-late-reply', {
    ...rpc, at: now + 8000, receivedAt: now + 8000, elapsedMs: 7000, afterTimeoutMs: 2000, outcome: 'success' }),
  { priority: 'background' });
  const rows = observer.reportEvents({ chargerId: 'charger2', reportId: initial.id }).events.filter(row => row.rpc);
  assert.equal(rows.length, 1); assert.equal(rows[0].rpc.elapsedMs, 7000);
});

test('SYS cycles between observations retain both edges and resolved findings without replay after restart', () => {
  const { store, observer, observe } = fixture(), view = charger();
  view.id = 'charger2'; view.provider = 'shelly-evse';
  const clean = observe(view);
  assert(!clean.timeline.some(row => row.code.startsWith('shelly-')));
  view.control.compatibility = { events: [
    { sequence: 1, at: now + 1000, code: 'shelly-sys-off', sourceAt: now + 900, receivedAt: now + 1000, firmware: 'synthetic-fw' },
    { sequence: 2, at: now + 2000, code: 'shelly-sys-on' },
    { sequence: 3, at: now + 2500, code: 'shelly-permission-restored' },
  ] };
  const report = observe(refresh(view, now + 3000), now + 3000);
  assert.equal(report.timeline.filter(row => row.code === 'shelly-sys-off').length, 1);
  assert.equal(report.timeline.filter(row => row.code === 'shelly-sys-on').length, 1);
  const finding = report.findings.find(row => row.code === 'sys-permission-interruption');
  assert.equal(finding.count, 1); assert.equal(finding.resolvedAt, now + 2500);
  const restarted = new ChargingSessionDiagnostics({ store, clock: () => now + 4000 });
  restarted.observe([refresh(view, now + 4000)], now + 4000);
  const events = restarted.reportEvents({ chargerId: 'charger2', reportId: report.id, limit: 100 }).events;
  assert.equal(events.filter(row => row.code === 'shelly-sys-off').length, 1);
  assert.equal(events.find(row => row.code === 'shelly-sys-off').firmware, 'synthetic-fw');
  assert.equal(Object.hasOwn(restarted.getReport({ chargerId: 'charger2', reportId: report.id }), 'permissionCursor'), false);
});

test('reboot incidents retain separate boot, reconciliation and control outcomes exactly once across replay', () => {
  const { store, observer, observe } = fixture(), view = charger();
  view.id = 'charger2'; view.provider = 'shelly-evse'; const clean = observe(view);
  const incident = '12345678-1234-1234-1234-123456789abc';
  const make = (sequence, code, detail = {}, incidentId = incident) => ({ sequence, at: now + sequence * 1000,
    connectedAt: now, code, incidentId, policy: 'reboot-state', firmware: 'synthetic-fw', model: 'synthetic-model', reboot: detail });
  const events = [make(1, 'shelly-reboot-observed', { samples: [{ uptime: 2, unixtime: (now + 1000) / 1000,
    requestedAt: now + 1000, receivedAt: now + 1100 }], intent: { automatic: true, chargeNow: false, pause: false } }),
  make(2, 'shelly-reboot-reconciliation', { continuityRetained: true, after: { start_charging: { value: false, measuredAt: null, nativeUpdatedAt: 0, receivedAt: now + 2000, commandSource: null }, current_limit: null, work_state: null } }), make(3, 'shelly-reboot-baseline')];
  view.control.snapshot.reboot = { events };
  let report = observe(refresh(view, now + 4000), now + 4000);
  assert.equal(report.findings.find(row => row.code === 'reboot-state-reconciliation').resolvedAt, null,
    'A verified baseline alone is not restored control');
  events.push(make(4, 'shelly-reboot-restored', { outcome: 'waiting' }));
  report = observe(refresh(view, now + 5000), now + 5000);
  assert.equal(report.findings.find(row => row.code === 'reboot-state-reconciliation').count, 1);
  assert.equal(report.findings.find(row => row.code === 'reboot-state-reconciliation').resolvedAt, now + 4000);
  const restarted = new ChargingSessionDiagnostics({ store, clock: () => now + 6000 });
  restarted.observe([refresh(view, now + 6000)], now + 6000);
  let rows = restarted.reportEvents({ chargerId: 'charger2', reportId: clean.id, limit: 100 }).events;
  assert.equal(rows.filter(row => row.code === 'shelly-reboot-observed').length, 1);
  assert.equal(rows.filter(row => row.code === 'shelly-reboot-reconciliation').length, 1);
  assert.equal(rows.find(row => row.code === 'shelly-reboot-reconciliation').reboot.after.start_charging.measuredAt, null);
  assert.equal(rows.find(row => row.code === 'shelly-reboot-reconciliation').reboot.after.start_charging.nativeUpdatedAt, 0);
  assert.equal(rows.find(row => row.code === 'shelly-reboot-restored').reboot.outcome, 'waiting');
  assert.equal(rows.find(row => row.code === 'shelly-reboot-observed').incidentId, incident);
  assert.equal(Object.hasOwn(restarted.getReport({ chargerId: 'charger2', reportId: clean.id }), 'rebootCursor'), false);
  const second = '22345678-1234-1234-1234-123456789abc';
  events.push(make(5, 'shelly-reboot-reconciliation'), make(6, 'shelly-reboot-observed', {}, second),
    make(7, 'shelly-reboot-reconciliation', {}, second));
  restarted.observe([refresh(view, now + 8000)], now + 8000);
  const current = restarted.getReport({ chargerId: 'charger2', reportId: clean.id });
  assert.equal(current.findings.find(row => row.code === 'reboot-state-reconciliation').count, 2);
  rows = restarted.reportEvents({ chargerId: 'charger2', reportId: clean.id, limit: 100 }).events;
  assert.equal(new Set(rows.filter(row => row.code === 'shelly-reboot-observed').map(row => row.incidentId)).size, 2);
});

test('reboot report storage failure replays once, while another session and unvalidated evidence are excluded', () => {
  const { store, observer, observe } = fixture(), view = charger(); view.id = 'charger2'; const initial = observe(view);
  const event = { sequence: 1, at: now + 1000, connectedAt: now, code: 'shelly-reboot-observed',
    incidentId: '12345678-1234-1234-1234-123456789abc', policy: 'reboot-state', reboot: {} };
  view.control.snapshot.reboot = { events: [event] };
  const original = store.setState;
  store.setState = () => { throw new Error('Synthetic reboot report failure'); };
  assert.throws(() => observe(refresh(view, now + 2000), now + 2000), /Synthetic reboot report failure/);
  store.setState = original;
  observe(refresh(view, now + 3000), now + 3000); observe(refresh(view, now + 4000), now + 4000);
  view.control.snapshot.reboot.events.push({ ...event, sequence: 2, connectedAt: now - 1000 },
    { ...event, sequence: 3, deviceId: 'forbidden-private-field' });
  observe(refresh(view, now + 5000), now + 5000);
  const rows = observer.reportEvents({ chargerId: 'charger2', reportId: initial.id, filter: 'evidence', limit: 100 }).events;
  assert.equal(rows.filter(row => row.code === 'shelly-reboot-observed').length, 1);
  assert(!JSON.stringify(rows).includes('forbidden-private-field'));
});

test('active report readers project the current checkpoint without rewriting a duplicate stored summary', () => {
  const { store, observer, observe } = fixture(), view = charger();
  const initial = observe(view), cached = store.db.prepare('SELECT summary FROM charging_reports').get().summary;
  refresh(view, now + MINUTE);
  view.values.powerKw = reading(0, 'easee', now + MINUTE);
  view.values.charging = reading(false, 'easee', now + MINUTE);
  view.control.phase = 'paused';
  observe(view, now + MINUTE);
  assert.equal(store.db.prepare('SELECT summary FROM charging_reports').get().summary, cached);
  const restarted = new ChargingSessionDiagnostics({ store, clock: () => now + MINUTE });
  const current = restarted.getReport({ chargerId: 'charger1', reportId: initial.id });
  const listed = restarted.listReports({ chargerId: 'charger1' }).reports[0];
  assert.equal(current.current.powerKw, 0);
  assert.deepEqual(listed, current, 'A list never exposes the initial active-report summary after restart');
  view.values.connected = reading(false, 'easee', now + 2 * MINUTE);
  refresh(view, now + 2 * MINUTE);
  observe(view, now + 2 * MINUTE);
  assert.notEqual(store.db.prepare('SELECT summary FROM charging_reports').get().summary, cached,
    'Closing the connection freezes a final current summary');
  const closed = new ChargingSessionDiagnostics({ store, clock: () => now + 2 * MINUTE });
  assert.equal(closed.listReports({ chargerId: 'charger1' }).reports[0].endedAt, now + 2 * MINUTE);
});

test('reports retain a timed-out reading separately from an uncertain actuator instruction', () => {
  const { observe } = fixture(), view = charger();
  Object.assign(view.control, { phase: 'unavailable', confirmed: false, pending: null,
    errorCode: 'evse-read-timeout', reason: 'evse-read-timeout' });
  const report = observe(view);
  const event = report.timeline.find(row => row.kind === 'control');
  assert.equal(event.errorCode, 'evse-read-timeout');
  assert.equal(event.reasonCode, 'evse-read-timeout');
  assert.equal(event.confirmed, false);
  assert(!report.timeline.some(row => row.errorCode === 'evse-command-unconfirmed'));
});

test('a Shelly input hold preserves confirmed execution in the report while genuine loss still records', () => {
  const { observe } = fixture(), view = charger();
  view.id = 'charger2'; view.provider = 'shelly-evse';
  view.control.phase = 'active'; view.control.confirmed = true;
  Object.assign(view.control.snapshot, { transport: 'shelly-evse', controlReady: true, observationReady: true });
  const controlEvents = report => report.timeline.filter(row => row.kind === 'control');
  assert.equal(controlEvents(observe(view)).length, 1);
  view.control.snapshot.controlReady = false;
  for (const [i, reason] of ['evse-input-persistence-pending', 'evse-source-time-pending'].entries()) {
    view.control.snapshot.commandBlockReason = reason;
    const report = observe(refresh(view, now + (i + 1) * 1000), now + (i + 1) * 1000);
    assert.equal(controlEvents(report).length, 1);
    assert.equal(report.current.releaseConfirmed, true);
    assert.equal(report.current.controlAvailability, 'available');
  }
  view.control.pending = { acknowledged: true };
  const pending = observe(refresh(view, now + 3000), now + 3000);
  assert.equal(pending.current.releaseConfirmed, false);
  assert.equal(controlEvents(pending).at(-1).availability, 'unavailable');
  view.control.pending = null;
  Object.assign(view.control.snapshot, { controlReady: true, commandBlockReason: null });
  assert.equal(controlEvents(observe(refresh(view, now + 4000), now + 4000)).at(-1).confirmed, true);
  Object.assign(view.control.snapshot, { controlReady: false, observationReady: false,
    commandBlockReason: 'evse-input-persistence-pending' });
  const lost = observe(refresh(view, now + 5000), now + 5000);
  assert.equal(lost.current.releaseConfirmed, false);
  assert.equal(controlEvents(lost).at(-1).availability, 'unavailable');
});

test('draw following a degraded price-plan release does not certify scheduling as expected', () => {
  const { observe } = fixture(), view = charger();
  Object.assign(view.plan, { state: 'release', reason: 'electrical-telemetry-unavailable', feasible: false, provisional: true });
  const report = observe(view);
  assert.equal(report.coverage.initialRelease.state, 'verified', 'physical response remains independently observed');
  assert.equal(report.planning.state, 'degraded');
  assert.equal(report.behavior, 'explained');
  const summary = chargingReportSummary(report);
  assert.equal(summary.label, 'Scheduling limited');
  assert.notEqual(summary.state, 'good');
  assert.match(summary.behavior, /Observed draw checks do not establish/);
  Object.assign(view.plan, { reason: 'cheapest-feasible-start', feasible: true, provisional: false });
  assert.equal(observe(refresh(view, now + MINUTE), now + MINUTE).planning.state, 'available');
});

test('observes independently of controls, persists bounded normalized evidence and never stores raw identity', () => {
  const { observe, data } = fixture(), view = charger();
  view.values.soc.vin = 'private-vin'; view.control.snapshot.credentials = 'private-secret';
  view.settings.enabled = false; view.control.phase = 'off';
  const report = observe(view);
  assert.equal(report.coverage.identification.state, 'verified');
  assert.equal(report.coverage.initialRelease.state, 'not-exercised');
  assert.equal(report.current.expectation, 'observe');
  assert.equal(report.outcome.state, 'in-progress');
  assert.equal(report.id, chargingDiagnosticSessionId(view));
  const serialized = JSON.stringify([...data.values()]);
  for (const privateValue of ['private-vin', 'private-secret', 'synthetic-private-equipment', 'synthetic-private-session']) assert(!serialized.includes(privateValue));
});

test('a proposed plan or command acceptance does not prove release, pause or completion', () => {
  const { observe } = fixture(), view = charger();
  view.control.phase = 'unconfirmed'; view.control.pending = { acknowledged: true }; view.control.released = false;
  view.values.charging.value = false; view.values.powerKw.value = 0;
  view.plan = { periods: [{ startAt: now + 60 * MINUTE, endAt: null }], finalStartAt: now + 60 * MINUTE };
  const report = observe(view);
  for (const key of ['initialRelease', 'pause', 'resume', 'targetAttainment', 'completion']) assert.equal(report.coverage[key].state, 'not-exercised');
  assert.equal(report.current.pauseConfirmed, false);
  assert.equal(report.plans.length, 1);
});

test('records executed intermediate pause and resume while leaving one-period coverage unexercised', () => {
  const { observe } = fixture(), view = charger();
  let report = observe(view);
  assert.equal(report.coverage.initialRelease.state, 'verified');
  assert.equal(report.coverage.pause.state, 'not-exercised');
  view.control.released = false; view.control.phase = 'paused';
  view.control.execution = { periods: [{ startAt: now, endAt: now + 2 * MINUTE }, { startAt: now + 10 * MINUTE, endAt: null }], finalStartAt: now + 10 * MINUTE };
  view.values.charging.value = false; view.values.powerKw.value = 0;
  report = observe(refresh(view, now + 3 * MINUTE), now + 3 * MINUTE);
  assert.equal(report.coverage.pause.state, 'verified');
  assert.equal(report.coverage.resume.state, 'not-exercised');
  view.control.phase = 'released'; view.control.released = true; view.values.charging.value = true; view.values.powerKw.value = 10.8;
  report = observe(refresh(view, now + 10 * MINUTE), now + 10 * MINUTE);
  assert.equal(report.coverage.resume.state, 'verified');
  assert(report.timeline.some(row => row.code === 'observation-gap'));
});

test('delayed physical pause flags after settling, retains recovery and original plan after replanning', () => {
  const { observe } = fixture(), view = charger();
  view.control.released = false; view.control.phase = 'pause-unconfirmed';
  view.plan = { periods: [{ startAt: now + 60 * MINUTE, endAt: null }], finalStartAt: now + 60 * MINUTE };
  observe(view);
  assert.equal(observe(refresh(view, now + 2 * MINUTE), now + 2 * MINUTE).attentionCount, 0);
  let report = observe(refresh(view, now + 4 * MINUTE), now + 4 * MINUTE);
  assert(report.findings.some(row => row.code === 'charging-during-hold' && row.resolvedAt === null));
  view.control.released = true; view.control.phase = 'released'; view.plan = { periods: [{ startAt: now + 5 * MINUTE, endAt: null }], finalStartAt: now + 5 * MINUTE };
  report = observe(refresh(view, now + 5 * MINUTE), now + 5 * MINUTE);
  assert(report.findings.some(row => row.code === 'charging-during-hold' && row.resolvedAt === now + 5 * MINUTE));
  assert.equal(report.plans[0].periods[0].startAt, now + 60 * MINUTE);
  assert.equal(report.recoveredCount, 2);
  assert.equal(report.behavior, 'explained');
});

test('stale, future, manual and preconnection SoC cannot confirm target or native completion', () => {
  for (const scenario of ['stale-physical', 'future-soc', 'manual-soc', 'preconnection-soc', 'unavailable-soc']) {
    const { observe } = fixture(), view = charger();
    view.values.charging.value = false; view.values.powerKw.value = 0; view.values.soc.value = 95;
    if (scenario === 'stale-physical') view.control.snapshot.readAt = now - 3 * MINUTE;
    if (scenario === 'future-soc') view.values.soc.measuredAt = now + MINUTE;
    if (scenario === 'manual-soc') view.values.soc.source = 'session-anchor';
    if (scenario === 'preconnection-soc') view.values.soc.measuredAt = now - 1;
    if (scenario === 'unavailable-soc') view.values.soc.available = false;
    const report = observe(view);
    assert.equal(report.coverage.targetAttainment.state, 'not-exercised', scenario);
    assert.equal(report.coverage.completion.state, 'not-exercised', scenario);
    assert.notEqual(report.outcome.state, 'target-confirmed', scenario);
  }
});

test('requested minimum, energy estimate and native vehicle completion remain distinct', () => {
  const { observe } = fixture(), view = charger();
  view.progress.remainingGridKwh = 0;
  let report = observe(view);
  assert.equal(report.outcome.state, 'target-estimated');
  assert.equal(report.coverage.targetAttainment.state, 'not-exercised');
  view.values.soc = reading(80, 'teslamate', now + MINUTE);
  report = observe(refresh(view, now + MINUTE), now + MINUTE);
  assert.equal(report.outcome.state, 'target-confirmed');
  assert.equal(report.coverage.targetAttainment.state, 'verified');
  assert.equal(report.coverage.completion.state, 'not-exercised');
  view.values.soc = reading(90, 'teslamate', now + 2 * MINUTE);
  view.values.charging.value = false; view.values.powerKw.value = 0;
  report = observe(refresh(view, now + 2 * MINUTE), now + 2 * MINUTE);
  assert.equal(report.coverage.completion.state, 'verified');
});

test('missing BMW target evidence does not resolve a conflict or verify completion', t => {
  const { store, observe } = fixture(), view = charger();
  t.after(() => store.close());
  view.vehicle.id = 'bmw';
  view.values.charging.value = false;
  view.values.powerKw.value = 0;
  view.values.soc = reading(80, 'bmw-cardata');
  view.values.vehicleCeilingSoc = reading(85, 'bmw-cardata');
  view.targetSelection = { conflict: true };
  const conflict = report => report.findings.find(row => row.code === 'target-conflict');
  const initial = observe(view);
  assert.equal(conflict(initial).resolvedAt, null);

  view.targetSelection = null;
  view.values.soc = reading(85, 'bmw-cardata', now + MINUTE);
  const gap = observe(refresh(view, now + MINUTE), now + MINUTE);
  assert.equal(conflict(gap).resolvedAt, null);
  assert.equal(gap.coverage.completion.state, 'not-exercised');

  const restarted = new ChargingSessionDiagnostics({ store, clock: () => now + 2 * MINUTE });
  const next = at => readCompleteReport(restarted, restarted.observe([refresh(view, at)], at).chargers[0].current);
  view.targetSelection = { conflict: true };
  const resumed = next(now + 2 * MINUTE);
  assert.equal(resumed.id, initial.id);
  assert.equal(conflict(resumed).count, 1);
  assert.equal(conflict(resumed).resolvedAt, null);

  view.targetSelection = { conflict: false };
  const resolved = next(now + 3 * MINUTE);
  assert.equal(conflict(resolved).resolvedAt, now + 3 * MINUTE);
  assert.equal(resolved.coverage.completion.state, 'verified');
  assert.deepEqual(resolved.timeline.filter(row => row.code === 'target-conflict').map(row => row.kind), ['finding', 'recovery']);
});

test('deadline miss needs an applicable postdeadline reading and remains visible after recovery', () => {
  const { observe } = fixture(), view = charger(); view.deadlineAt = now + MINUTE;
  observe(view);
  assert.equal(observe(refresh(view, now + MINUTE), now + MINUTE).outcome.state, 'in-progress');
  view.values.soc = reading(79, 'teslamate', now + 2 * MINUTE);
  let report = observe(refresh(view, now + 2 * MINUTE), now + 2 * MINUTE);
  assert.equal(report.outcome.state, 'deadline-missed');
  view.values.soc = reading(80, 'teslamate', now + 3 * MINUTE);
  report = observe(refresh(view, now + 3 * MINUTE), now + 3 * MINUTE);
  assert.equal(report.outcome.state, 'target-confirmed');
  assert(report.findings.some(row => row.code === 'deadline-missed' && row.resolvedAt === now + 3 * MINUTE));
});

test('permitted zero draw is not falsely attributed to a vehicle timer', () => {
  const { observe } = fixture(), view = charger(); view.values.charging.value = false; view.values.powerKw.value = 0;
  let report;
  for (let i = 0; i <= 13; i++) report = observe(refresh(view, now + i * MINUTE), now + i * MINUTE);
  assert(report.findings.some(row => row.code === 'permitted-without-draw'));
  assert(!report.findings.some(row => row.code === 'vehicle-timer'));
  assert.equal(report.outcome.state, 'in-progress');
});

test('known timer and zero supply have separate evidence and suppress unexplained no-draw warning', () => {
  for (const type of ['vehicle-timer', 'supply-unavailable']) {
    const { observe } = fixture(), view = charger(); view.values.charging.value = false; view.values.powerKw.value = 0;
    if (type === 'vehicle-timer') view.values.vehicleNotBefore = reading(now + 60 * MINUTE, 'teslamate');
    else view.values.availableCurrentA.value = 0;
    let report;
    for (let i = 0; i <= 13; i++) report = observe(refresh(view, now + i * MINUTE), now + i * MINUTE);
    assert(report.findings.some(row => row.code === type));
    assert(!report.findings.some(row => row.code === 'permitted-without-draw'));
  }
});

test('late identification retains physical session and captures planning assumptions before and after', () => {
  const { observe } = fixture(), view = charger(); view.vehicle = { state: 'unidentified' }; view.values.soc.source = 'manual-fallback';
  const initial = observe(view);
  view.vehicle = { id: 'tesla', state: 'identified' }; view.values.soc = reading(60, 'teslamate', now + MINUTE);
  const identified = observe(refresh(view, now + MINUTE), now + MINUTE);
  assert.equal(identified.id, initial.id);
  assert.equal(identified.plans[0].vehicleId, null);
  assert.equal(identified.plans.at(-1).vehicleId, 'tesla');
  assert.equal(identified.plans.at(-1).reason, 'vehicle-identification');
  assert.equal(identified.coverage.lateReplan.state, 'verified');
});

test('unavailable connection does not end the session; fresh unplug does and restart retains report', () => {
  const { observer, observe, store } = fixture(), view = charger(); const initial = observe(view);
  view.values.connected.available = false; view.control.snapshot.online = false;
  assert.equal(observe(view, now + MINUTE).id, initial.id);
  view.control.snapshot.online = true; view.values.connected.available = true; view.values.connected.value = false;
  const status = observer.observe([refresh(view, now + 2 * MINUTE)], now + 2 * MINUTE);
  assert.equal(status.chargers[0].current, null);
  assert.equal(status.chargers[0].recent[0].endReason, 'unplugged');
  assert.equal(status.chargers[0].recent[0].outcome.state, 'completion-unknown');
  const restored = new ChargingSessionDiagnostics({ store });
  assert.equal(restored.status(now + 3 * MINUTE).chargers[0].recent[0].id, initial.id);
});

test('replacement connection and changed equipment cannot inherit the prior report', () => {
  const { observe, observer } = fixture(), view = charger(), initial = observe(view);
  view.request.sessionId = 'second-session'; view.control.session.connectedAt = now + MINUTE;
  const next = observe(refresh(view, now + MINUTE), now + MINUTE);
  assert.notEqual(next.id, initial.id);
  assert.equal(observer.status(now + MINUTE).chargers[0].recent[0].endReason, 'connection-replaced');
  view.association = 'replacement-equipment';
  observe(refresh(view, now + 2 * MINUTE), now + 2 * MINUTE);
  assert.equal(observer.status(now + 2 * MINUTE).chargers[0].recent.length, 2);
  assert.equal(observer.status(now + 2 * MINUTE).chargers[0].recent[0].endReason, 'equipment-replaced');
});

test('restart and stale reads do not count an observation gap toward a settled failure', () => {
  const { observer, observe, store } = fixture(), view = charger();
  view.values.charging.value = false; view.values.powerKw.value = 0;
  for (let i = 0; i <= 5; i++) observe(refresh(view, now + i * MINUTE), now + i * MINUTE);
  assert.equal(observer.status(now + 10 * MINUTE).chargers[0].current.evidenceStale, true);
  const restarted = new ChargingSessionDiagnostics({ store });
  const report = readCompleteReport(restarted, restarted.observe([refresh(view, now + 30 * MINUTE)], now + 30 * MINUTE).chargers[0].current);
  assert(report.timeline.some(row => row.code === 'observation-gap'));
  assert(!report.findings.some(row => row.code === 'permitted-without-draw'));
});

test('complete evidence survives beyond former caps while dashboard and runtime remain bounded', () => {
  const { observer, observe } = fixture(), view = charger();
  for (let i = 0; i < 100; i++) {
    view.values.minimumSoc.value = i % 2 ? 80 : 85; view.values.charging.value = i % 2 === 0;
    view.control.phase = i % 2 ? 'released' : 'unconfirmed';
    observe(refresh(view, now + i * MINUTE), now + i * MINUTE);
  }
  let report = observer.status(now + 100 * MINUTE).chargers[0].current;
  assert.equal(report.counts.plans, 100);
  assert.equal(report.timeline, undefined); assert.equal(report.plans, undefined);
  const complete = readCompleteReport(observer, report);
  assert.equal(complete.plans.length, 100); assert.equal(complete.plans[0].at, now);
  assert(complete.timeline.length > 120); assert.equal(complete.timeline[0].code, 'connected');
  assert(observer.state.chargers.charger1.current.planContext.length <= 8);
  assert.equal(observer.state.chargers.charger1.current.events.length, 0);
  for (let i = 100; i < 110; i++) {
    view.request.sessionId = `session-${i}`; view.control.session.connectedAt = now + i * MINUTE;
    observe(refresh(view, now + i * MINUTE), now + i * MINUTE);
  }
  assert.equal(observer.status(now + 110 * MINUTE).chargers[0].recent.length, 4);
  assert.equal(observer.listReports({chargerId:'charger1'}).reports.length, 11);
});

test('failed persistence remains dirty and retries a quiet next observation', () => {
  const { observer, observe, store } = fixture(), view = charger(); observe(view);
  const original = store.setState; let failures = 0;
  store.setState = () => { failures++; throw new Error('Synthetic save failure'); };
  view.values.minimumSoc.value = 85;
  assert.throws(() => observe(refresh(view, now + MINUTE), now + MINUTE), /Synthetic save failure/);
  assert.throws(() => observe(refresh(view, now + MINUTE + 1), now + MINUTE + 1), /Synthetic save failure/);
  assert.equal(failures, 2);
  store.setState = original; observe(refresh(view, now + MINUTE + 2), now + MINUTE + 2);
  const restored = new ChargingSessionDiagnostics({ store });
  assert.equal(restored.status(now + MINUTE + 2).chargers[0].current.counts.plans, 2);
  assert.equal(observer.state.chargers.charger1.current.events.length, 0);
});

test('unsupported persisted contract fails before mutation', () => {
  let mutated = false;
  for (const saved of [{ version: 2, chargers: {} }, { version: 0, chargers: {} }, { version: 1, chargers: {}, retired: true },
    { version: 1, chargers: { unknown: {} } }]) {
    assert.throws(() => new ChargingSessionDiagnostics({ store: { getState: () => saved, setState: () => { mutated = true; } } }), /fresh development database/);
  }
  assert.equal(mutated, false);
});

test('compact report status never paints missing evidence or mere plans as passed', () => {
  assert.equal(chargingReportSummary(null).label, 'Session report');
  assert.equal(chargingReportSummary({ behavior: 'observing', outcome: { state: 'in-progress' } }).state, 'quiet');
  assert.equal(chargingReportSummary({ behavior: 'expected', evidenceStale: true }).state, 'unknown');
  assert.equal(chargingReportSummary({ behavior: 'expected', recoveredCount: 1 }).label, 'Recovered issue');
  assert.equal(chargingReportSummary({ attentionCount: 2 }).label, '2 issues');
  assert.equal(chargingReportSummary({ behavior: 'expected' }, false).state, 'unknown');
});
