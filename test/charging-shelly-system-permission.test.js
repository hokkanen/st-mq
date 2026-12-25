import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture, startedFixture, ownedPauseFixture, START, DEVICE, PREFIX } from './helpers/shelly-system-fixture.js';
import { chargerDisplay } from '../chart/charging.js';
import { chargerSummary, chargingNotice } from '../chart/charging-summary.js';
import { advanceIdentification } from '../src/charging/identification.js';

for (const writer of [false, true]) test(`reboot compatibility evidence reaches the durable session report and replays once; writer ${writer}`, async t => {
  const f = await fixture(t, { durableStorage: true, automatic: false, vehicleFeed: false });
  if (writer) await f.store.startWriter();
  f.setBootAt(START - 100000); await f.adapter.refresh(); await f.reconnect();
  const connectedAt = f.adapter.snapshot().session.connectedAt;
  f.advance(10000); f.setBootAt(f.now - 1000);
  f.fields.work_state = { value: 'charger_insert', at: START - 1000, source: 'sys' };
  f.fields.start_charging = { value: false, at: START - 1000, source: 'sys' };
  f.fields.current_limit = { value: 12, at: START - 1000, source: 'sys' };
  await f.update(); f.advance(5000); await f.update(); f.advance(5000); await f.update();
  assert.equal(f.adapter.snapshot().controlReady, true);
  assert.equal(f.adapter.snapshot().session.connectedAt, connectedAt);
  await f.update();
  const current = f.runtime.sessionDiagnostics.status(f.now).chargers.find(row => row.id === 'charger2').current;
  assert(current);
  const read = () => f.runtime.sessionDiagnostics.reportEvents({ chargerId: 'charger2', reportId: current.id, limit: 100 }).events;
  let events = read();
  assert.equal(events.filter(row => row.code === 'shelly-reboot-observed').length, 1);
  assert.equal(events.filter(row => row.code === 'shelly-reboot-reconciliation').length, 1);
  assert.equal(events.filter(row => row.code === 'shelly-reboot-restored').length, 1);
  assert.equal(events.find(row => row.code === 'shelly-reboot-restored').reboot.outcome, 'manual',
    'Automatic off preserves the independently observed native Stop');
  assert.equal(events.filter(row => row.code === 'shelly-sys-off').length, 0);
  await f.restart(); await f.update();
  events = read(); assert.equal(events.filter(row => row.code === 'shelly-reboot-observed').length, 1);
  assert.equal(f.writes.length, 0, 'Reporting and Automatic off must not start charging');
});

for (const writer of [false, true])
test(`queued BMW receipt cannot cancel a healthy identification after newer native admission; writer ${writer}`, async t => {
  // This case owns the ordering of native rounds around queued admission.
  // Drive interval polling explicitly; RPC timeouts and writer work stay real.
  t.mock.timers.enable({ apis: ['setInterval'] });
  const topic = 'synthetic/system/queued-bmw';
  const f = await fixture(t, { durableStorage: true, bmwTopic: topic });
  if (writer) await f.store.startWriter();
  f.setPlanStartAt(START + 3600_000);
  await f.update(); await f.reconnect(); await f.update();
  assert.equal(f.item().controller.status().currentTest.phase, 'active');
  f.advance(5000); f.measure(6); t.mock.timers.tick(5000); await f.adapter.refresh();
  await f.runtime.write(() => f.runtime.persist());
  const before = structuredClone(f.item().identification);
  const expiresAt = f.item().controller.status().currentTest.expiresAt;
  assert.equal(before.phase, 'charging');
  assert.equal(before.probe.endedAt, null);

  const receivedAt = f.now, sourceTime = receivedAt - 1000;
  f.delayRoundEnd(64); await f.update();
  assert.ok(f.item().controller.status().snapshot.readAt > receivedAt);

  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  t.after(() => release());
  const held = f.store.runPublication(async () => { entered(); await gate; });
  await started;
  // The earlier vehicle arrival reaches admission after the controller has
  // accepted newer native readback. Keep the real writer queue blocked until
  // 349 ms after receipt; writer admission and native RPC timeouts stay real.
  const queued = f.runtime.write(() => {
    assert.ok(f.item().controller.status().snapshot.readAt > receivedAt,
      'Newer controller readback must precede this older receipt');
    assert.ok(f.item().controller.status().snapshot.fields.work_state.receivedAt <= receivedAt,
      'The native field itself predates the report; only round completion is newer');
    return f.runtime.receiveSoc(topic, JSON.stringify({
      provider: 'bmw-cardata', soc: 50, measuredAt: sourceTime, readingId: 'synthetic-queued-bmw',
    }), {}, receivedAt);
  });
  f.advance(285);
  release(); await Promise.all([held, queued]);

  const after = f.item().identification;
  assert.equal(after.phase, 'charging', 'A fresh native read cannot look future-dated against an old receipt clock');
  assert.equal(after.id, before.id);
  assert.equal(after.probe.deadlineAt, before.probe.deadlineAt);
  assert.equal(after.probe.endedAt, null);
  assert.equal(f.item().controller.status().currentTest.expiresAt, expiresAt);
  assert.equal(f.runtime.vehicleFeeds.bmw.reading.receivedAt, receivedAt);
  assert.equal(f.runtime.vehicleFeeds.bmw.reading.measuredAt, sourceTime);
  const stopped = f.writes.filter(row => row.role === 'start_charging' && row.value === false).length;
  await f.update();
  assert.equal(f.writes.filter(row => row.role === 'start_charging' && row.value === false).length, stopped,
    'The next reconciliation must not Stop an otherwise healthy probe');
});

test('a value-only own Start echo with an earlier native clock waits for its acknowledged correlated readback', async t => {
  const f = await startedFixture(t, { startEcho: 'own Start' });
  const control = f.item().controller.status(), echo = f.echoTrace[0], attempt = structuredClone(f.item().identification);
  assert.equal(f.echoTrace.length, 1);
  assert.equal(echo.nativeAt, echo.dispatchedAt - 83);
  assert.ok(echo.receivedAt > echo.acknowledgedAt);
  assert.ok(echo.readRequestedAt >= echo.acknowledgedAt && echo.readReceivedAt > echo.receivedAt);
  assert.equal(echo.event.commandSource, 'rpc', 'No SYS off/on exception is involved');
  assert.equal(control.snapshot.fields.start_charging.measuredAt, Math.floor(echo.dispatchedAt / 1000) * 1000);
  assert.ok(control.snapshot.fields.start_charging.readback.requestedAt >= Math.max(echo.acknowledgedAt, echo.receivedAt),
    'A query sent before the notification cannot supply the required confirmation');
  assert.equal(control.manual, null, 'The confirmed own Start is not an independent native Enable');
  assert.equal(control.currentTest.phase, 'active');
  assert.equal(f.item().identification.completedAt, null);
  assert.equal(f.fields.current_limit.value, 6);
  assert.equal(f.item().vehicleMatch, null);
  f.advance(1000); await f.update();
  assert.equal(f.item().controller.status().manual, null);
  assert.equal(f.item().identification.id, attempt.id);
  assert.equal(f.item().identification.attempt, attempt.attempt);
  assert.equal(f.item().controller.status().currentTest.expiresAt, control.currentTest.expiresAt);
  assert.equal(f.writes.filter(row => row.role === 'start_charging' && row.value === true).length, 1);
});

test('a late duplicate value-only Start echo cannot repeat the command or renew identification authority', async t => {
  const f = await startedFixture(t);
  const before = f.item().controller.status(), attempt = structuredClone(f.item().identification);
  const start = f.writes.find(row => row.role === 'start_charging' && row.value === true);
  assert.equal(before.pending, null, 'The original Start is already durably confirmed');
  f.advance(500); const receivedAt = f.now;
  f.permission(true, 'rpc', { omitSource: true, eventAt: start.at - 83 });
  assert.ok(start.at - 83 >= before.snapshot.fields.start_charging.measuredAt);
  assert.equal(f.adapter.snapshot().permissionEvents.length, 0,
    'After confirmed true/rpc readback, a duplicate value-only notification is not another instruction');
  await f.update();
  const after = f.item().controller.status();
  assert.equal(after.manual, null);
  assert.ok(after.snapshot.fields.start_charging.readback.requestedAt >= receivedAt);
  assert.equal(after.snapshot.fields.start_charging.measuredAt, before.snapshot.fields.start_charging.measuredAt);
  assert.equal(after.currentTest.phase, 'active');
  assert.equal(after.currentTest.expiresAt, before.currentTest.expiresAt);
  assert.equal(f.item().identification.id, attempt.id);
  assert.equal(f.item().identification.attempt, attempt.attempt);
  assert.equal(f.item().identification.completedAt, null);
  assert.equal(f.writes.filter(row => row.role === 'start_charging' && row.value === true).length, 1);
});

for (const startEcho of ['unknown source', 'different native second'])
test(`a Start notification with ${startEcho} cannot borrow the command's acknowledgement`, async t => {
  const f = await fixture(t, { startEcho });
  await f.update(); await f.reconnect({ startDelayMs: 3000 }); await f.update();
  assert.equal(f.echoTrace.length, 1);
  assert.equal(f.item().controller.status().manual?.kind, 'enable');
  assert.equal(f.item().vehicleMatch, null);
  assert.equal(f.writes.filter(row => row.role === 'start_charging' && row.value === true).length, 1);
});

test('an external Stop during the own Start echo readback remains authoritative despite native clock skew', async t => {
  const f = await fixture(t, { startEcho: 'external Stop during readback' });
  await f.update(); await f.reconnect(); await f.update();
  const echo = f.echoTrace[0];
  assert.ok(echo.externalStopAt > echo.acknowledgedAt);
  assert.equal(f.item().controller.status().manual?.kind, 'stop');
  assert.equal(f.fields.start_charging.value, false);
  assert.equal(f.item().vehicleMatch, null);
  f.advance(1000); await f.update();
  assert.equal(f.fields.start_charging.value, false);
  assert.equal(f.writes.filter(row => row.role === 'start_charging' && row.value === true).length, 1,
    'An acknowledgement cannot justify retrying Start through an independent Stop');
});

test('a later external Stop supersedes a confirmed own Start with a clock-skewed value-only echo', async t => {
  const f = await startedFixture(t, { startEcho: 'own Start' });
  f.advance(1000); f.permission(false, 'rpc'); await f.update();
  assert.equal(f.item().controller.status().manual?.kind, 'stop');
  assert.equal(f.fields.start_charging.value, false);
  await f.restart(); f.advance(1000); await f.update();
  assert.equal(f.item().controller.status().manual?.kind, 'stop');
  assert.equal(f.fields.start_charging.value, false);
  assert.equal(f.writes.filter(row => row.role === 'start_charging' && row.value === true).length, 1);
});

test('queued meter persistence keeps the active attempt and committed evidence while mutations and current matching wait', async t => {
  const f = await startedFixture(t, { durableStorage: true });
  const before = f.item().controller.status(), attempt = structuredClone(f.item().identification);
  const oldMeter = structuredClone(f.adapter.snapshot().fields.phase_info), writes = f.writes.length;
  f.advance(1000); f.measure(6);
  f.writer.exec('BEGIN IMMEDIATE');
  f.meterNotification();
  const waiting = f.adapter.snapshot();
  assert.equal(waiting.online, true);
  assert.equal(waiting.error, null);
  assert.equal(waiting.controlReady, false, 'A queued packet still fences every device mutation');
  assert.equal(waiting.identificationReady, true, 'Storage wait is not loss of committed charger observations');
  assert.equal(waiting.identificationCurrentReady, true, 'The bounded current-test capability cannot disappear into an unrestricted probe');
  assert.equal(f.adapter.normalize(waiting).identificationCurrentReady, false, 'Pending input cannot confirm a new current match');
  assert.deepEqual(waiting.fields.phase_info, oldMeter, 'Uncommitted metering never becomes physical evidence');
  f.runtime.telemetry(f.now);
  await assert.rejects(f.adapter.rpc('Boolean.Set', { owner: 'service:0', role: 'start_charging', value: false },
    { mutation: true, guard: () => true }), /evse-control-unavailable/);
  await delay(100);
  f.runtime.telemetry(f.now);
  assertOriginalAttempt(f, before, attempt);
  assert.equal(f.item().identification.completedAt, null);
  assert.equal(f.item().vehicleMatch, null);
  assert.equal(f.writes.length, writes);
  f.writer.exec('ROLLBACK');
  await f.store.runWrite(() => {});
  await f.adapter.refresh({ force: true }); await f.update();
  assertOriginalAttempt(f, before, attempt);
  assert.equal(f.item().identification.completedAt, null);
  assert.equal(f.adapter.snapshot().controlReady, true);
  assert.equal(f.adapter.snapshot().fields.phase_info.value.phase_a.current, 6);
  assert.equal(f.writes.length, writes);
});

test('a queued meter packet cannot hide genuinely stale charger evidence', async t => {
  const f = await startedFixture(t, { durableStorage: true });
  const before = f.item().controller.status(), attempt = structuredClone(f.item().identification), writes = f.writes.length;
  f.writer.exec('BEGIN IMMEDIATE');
  f.advance(f.adapter.config.maxAgeMs + 1); f.meterNotification(); f.runtime.telemetry(f.now);
  assert.equal(f.adapter.snapshot().identificationReady, false);
  assertOriginalAttempt(f, before, attempt);
  assert.equal(f.runtime.identificationAvailable(f.item(), f.now), false);
  assert.equal(f.adapter.snapshot().controlReady, false);
  assert.equal(f.writes.length, writes);
  f.writer.exec('ROLLBACK'); await f.store.runWrite(() => {});
});

test('probe expiry reconciles its own fractional-clock Stop without another attempt or external instruction', async t => {
  const f = await fixture(t, { stopEcho: 'own Stop' });
  f.setPlanStartAt(START + 3600_000);
  await f.update(); await f.reconnect(); await f.update();
  const attempt = structuredClone(f.item().identification), currentTest = f.item().controller.status().currentTest;
  assert.ok(attempt.probe?.deadlineAt > f.now);
  f.advance(1000); f.measure(6); await f.update();
  f.advance(attempt.probe.deadlineAt - f.now + 200); await f.update();
  const control = f.item().controller.status(), echo = f.echoTrace.find(row => row.value === false);
  assert.ok(echo.nativeAt < echo.dispatchedAt);
  assert.ok(control.snapshot.fields.start_charging.readback.requestedAt >= Math.max(echo.acknowledgedAt, echo.receivedAt));
  assert.equal(control.manual, null);
  assert.equal(control.pending, null);
  assert.equal(f.item().identification.id, attempt.id);
  assert.equal(f.item().identification.attempt, attempt.attempt);
  assert.equal(f.item().identification.probe.deadlineAt, attempt.probe.deadlineAt);
  assert.equal(f.item().identification.reason, 'probe-time-limit');
  assert.equal(control.currentTest.expiresAt, currentTest.expiresAt);
  assert.equal(f.writes.filter(row => row.role === 'start_charging' && row.value === true).length, 1);
  f.advance(1100); f.measure(0); await f.update();
  assert.equal(f.item().controller.status().manual, null);
  assert.equal(f.item().identification.probe.deadlineAt, attempt.probe.deadlineAt);
});

const starts = f => f.writes.filter(row => row.role === 'start_charging' && row.value === true);
const currentWrites = f => f.writes.filter(row => row.role === 'current_limit');

async function chargeNow(f) {
  const view = f.runtime.status().chargers.find(view => view.id === 'charger2');
  await f.runtime.chargeNow('charger2', { association: view.association, sessionId: view.request.sessionId,
    revision: view.request.revision, ...(view.control.takeoverRequired ? {
      controlRevision: view.controls.revision, takeoverToken: view.control.takeover.token } : {}) });
}

test('scheduled Start recovered after a charger system stop uses the real Start path and records its sustained outcome', async t => {
  const f = await ordinaryFixture(t);
  assert.equal(starts(f).length, 1);
  f.advance(9000); f.permission(false); await f.update();
  const due = f.item().controller.status().compatibility.incident.nextAt;
  f.advance(due - f.now - 1); await f.update(); assert.equal(starts(f).length, 1);
  f.advance(1); await f.update(); assert.equal(starts(f).length, 2);
  assert.equal(f.item().controller.status().compatibility.scheduledRetries, 1);
  for (let i = 0; i < 4; i++) { f.advance(20_000); f.measure(14); await f.update(); }
  assert.equal(f.item().controller.status().compatibility.incident.status, 'recovered');
  const report = f.runtime.sessionDiagnostics.status().chargers.find(row => row.chargerId === 'charger2' || row.id === 'charger2')?.current
    ?? f.runtime.sessionDiagnostics.state.chargers.charger2.current;
  const detail = f.runtime.sessionDiagnostics.reportEvents({ chargerId: 'charger2', reportId: report.id, limit: 100 });
  assert(detail.events.some(event => event.code === 'shelly-sys-off' && event.firmware === 'synthetic-firmware'));
  assert(detail.events.some(event => event.code === 'shelly-recovery-attempt' && event.origin === 'scheduled'));
  assert(detail.events.some(event => event.code === 'shelly-recovery-restored'));
});

test('Charge now retries have their own budget and exhausted OFF returns to ordinary Automatic', async t => {
  const f = await ordinaryFixture(t, { automatic: false });
  await chargeNow(f); assert.equal(starts(f).length, 1);
  for (let attempt = 0; attempt < 3; attempt++) {
    f.advance(1000); f.permission(false); await f.update();
    const incident = f.item().controller.status().compatibility.incident;
    f.advance(incident.nextAt - f.now); await f.update();
    assert.equal(starts(f).length, attempt + 2);
    assert.equal(f.item().controller.status().compatibility.scheduledRetries, 0);
  }
  f.advance(1000); f.permission(false); await f.update();
  assert.equal(f.item().request.chargeNow, undefined);
  assert.equal(f.item().controls.enabled, true);
  assert.equal(f.item().controller.status().compatibility.chargeNowRetries, 3);
  await f.update();
  const automatic = f.item().controller.status().compatibility.incident;
  assert.equal(automatic.origin, 'scheduled');
  f.advance(automatic.nextAt - f.now); await f.update();
  assert.equal(f.item().controller.status().compatibility.scheduledRetries, 1);
});

test('fresh Charge now supersedes an old SYS hold without consuming scheduled retries', async t => {
  const f = await ordinaryFixture(t, { initiallyPermitted: true, autoCharge: true });
  f.advance(100_000); f.permission(false); await f.update();
  assert.equal(f.item().controller.status().devicePermissionHeld, true);
  assert.equal(f.item().controller.status().compatibility.incident, null);
  f.advance(2000); await chargeNow(f);
  assert.equal(f.fields.start_charging.value, true);
  assert.equal(f.item().controller.status().devicePermissionHeld, false);
  assert.equal(f.item().controller.status().compatibility.scheduledRetries, 0);
});

async function expiredProbeSysHold(t) {
  const f = await fixture(t);
  f.setPlanStartAt(START + 3600_000);
  await f.update(); await f.reconnect(); await f.update();
  const deadline = f.item().identification.probe.deadlineAt;
  f.advance(2100); f.permission(false); f.measure(0); await f.update();
  f.advance(deadline - f.now + 1100); await f.update(); await f.update();
  assert.equal(f.item().controller.status().devicePermissionHeld, true);
  assert.equal(f.item().controller.status().compatibility.incident, null,
    'An identification Start must not borrow ordinary startup retries');
  return f;
}

test('Use automatic supersedes an expired probe SYS hold while retaining the economic wait across restart', async t => {
  const f = await expiredProbeSysHold(t), count = starts(f).length;
  const view = f.runtime.status().chargers.find(row => row.id === 'charger2');
  await f.runtime.useAutomatic('charger2', { association: view.association, sessionId: view.request.sessionId,
    revision: view.request.revision, controlRevision: view.controls.revision, takeoverToken: view.control.takeover.token });
  assert.equal(f.item().controller.status().devicePermissionHeld, false,
    'Confirmed takeover must release the reviewed hold without pretending permission is true');
  assert.equal(f.fields.start_charging.value, false);
  assert.equal(starts(f).length, count, 'The future economic window must remain stopped');
  await f.restart(); await f.update();
  assert.equal(f.item().controller.status().devicePermissionHeld, false, 'The superseded hold must not return after restart');
  assert.equal(starts(f).length, count);
  f.advance(2100); f.permission(true); await f.update();
  f.advance(1100); f.permission(false); f.measure(0); await f.update();
  assert.equal(f.item().controller.status().devicePermissionHeld, true, 'A later native cycle retains its authority');
});

test('Charge now after an expired probe SYS hold reaches Start and retains independent startup recovery', async t => {
  const f = await expiredProbeSysHold(t), count = starts(f).length;
  await chargeNow(f);
  assert.equal(starts(f).length, count + 1, 'The earlier hold must not block current preparation or the explicit Start');
  assert.equal(f.fields.start_charging.value, true);
  assert.equal(f.item().controller.status().devicePermissionHeld, false);
  assert.equal(f.item().controller.status().compatibility.start.origin, 'charge-now');
  f.advance(2100); f.permission(false); f.measure(0); await f.update();
  const incident = f.item().controller.status().compatibility.incident;
  assert.equal(incident.origin, 'charge-now');
  f.advance(incident.nextAt - f.now); await f.update();
  assert.equal(starts(f).length, count + 2);
  assert.equal(f.item().controller.status().compatibility.chargeNowRetries, 1);
  assert.equal(f.item().controller.status().compatibility.scheduledRetries, 0);
});

test('Charge now starts and recovers while an already admitted Identify retry is waiting behind a SYS hold', async t => {
  const f = await expiredProbeSysHold(t), count = starts(f).length;
  f.advance(2100);
  // A supported saved wait can predate the action-availability fix. It is not
  // permission to bypass the hold, and a new Charge now still needs its token.
  f.item().identification = advanceIdentification(f.item().identification, {
    connectedAt: f.adapter.snapshot().session.connectedAt, now: f.now,
    manualRetry: true, available: true, connected: true });
  f.runtime.persist(); await f.update();
  assert.equal(f.item().identification.phase, 'waiting');
  const attempt = f.item().identification.id;
  await chargeNow(f);
  assert.equal(starts(f).length, count + 1, 'A waiting minimum-current comparison cannot swallow explicit Start authority');
  assert.equal(f.fields.start_charging.value, true);
  assert.equal(f.item().controller.status().devicePermissionHeld, false);
  const control = f.item().controller.status();
  assert.equal(control.compatibility.start.origin, 'charge-now');
  const expiresAt = control.currentTest.expiresAt;
  f.advance(2100); f.permission(false); f.measure(0); await f.update();
  const incident = f.item().controller.status().compatibility.incident;
  assert.equal(incident.origin, 'charge-now');
  f.advance(incident.nextAt - f.now); await f.update();
  assert.equal(starts(f).length, count + 2);
  assert.equal(f.item().identification.id, attempt);
  assert.equal(f.item().controller.status().currentTest.expiresAt, expiresAt);
  assert.equal(f.item().controller.status().compatibility.chargeNowRetries, 1);
  assert.equal(f.item().controller.status().compatibility.scheduledRetries, 0);
});

test('Identify explains a SYS permission hold without admitting a futile new attempt or borrowing Start authority', async t => {
  const f = await expiredProbeSysHold(t), view = f.runtime.status().chargers.find(row => row.id === 'charger2');
  assert.equal(view.identification.available, false);
  assert.equal(view.identification.availabilityReason, 'device-permission-held');
  const attempt = structuredClone(f.item().identification), count = starts(f).length;
  await assert.rejects(f.runtime.identifyVehicle('charger2', { association: view.association,
    sessionId: view.request.sessionId, revision: view.request.revision }), /charger.*permission/i);
  assert.deepEqual(f.item().identification, attempt);
  assert.equal(starts(f).length, count);
});

for (const action of ['use-automatic', 'charge-now'])
test(`${action} cannot supersede a SYS hold without measured physical zero`, async t => {
  const f = await expiredProbeSysHold(t), count = starts(f).length;
  f.advance(2100); f.measure(6); await f.update();
  if (action === 'charge-now') await assert.rejects(chargeNow(f), /unconfirmed/);
  else {
    const view = f.runtime.status().chargers.find(row => row.id === 'charger2');
    await assert.rejects(f.runtime.useAutomatic('charger2', { association: view.association,
      sessionId: view.request.sessionId, revision: view.request.revision,
      controlRevision: view.controls.revision, takeoverToken: view.control.takeover.token }), /unconfirmed/);
  }
  assert.equal(f.item().controller.status().devicePermissionHeld, true);
  assert.equal(f.fields.start_charging.value, false);
  assert.equal(starts(f).length, count);
});

test('a later external Stop cancels an armed retry and survives its due time', async t => {
  const f = await ordinaryFixture(t);
  f.advance(1000); f.permission(false); await f.update();
  f.advance(1000); f.permission(false, 'rpc'); await f.update();
  f.advance(60_000); await f.update();
  assert.equal(starts(f).length, 1);
  assert.equal(f.item().controller.status().manual.kind, 'stop');
  assert.equal(f.item().controller.status().compatibility.incident.status, 'cancelled');
});

test('startup recovery survives writer-backed process and transport reconnection with its original due time', async t => {
  const f = await ordinaryFixture(t, { durableStorage: true });
  await f.store.startWriter();
  f.advance(1000); f.permission(false); await f.adapter.waitForInputAdmission(); await f.update();
  const due = f.item().controller.status().compatibility.incident.nextAt;
  await f.restart(); await f.reconnectBroker();
  await f.update();
  assert.equal(f.item().controller.status().compatibility.incident.nextAt, due);
  f.advance(due - f.now); await f.update();
  assert.equal(starts(f).length, 2);
  assert.equal(f.item().controller.status().compatibility.scheduledRetries, 1);
});

test('a failed ownership save cannot dispatch a due SYS retry', async t => {
  const f = await ordinaryFixture(t);
  f.advance(1000); f.permission(false); await f.update();
  const due = f.item().controller.status().compatibility.incident.nextAt;
  f.advance(due - f.now); f.failOwnershipSave(true);
  await assert.rejects(f.update(), /synthetic-ownership-save-failure/);
  assert.equal(starts(f).length, 1);
  f.failOwnershipSave(false); await f.update();
  assert.equal(starts(f).length, 2);
});

test('a native false/true cycle between reconciles records resolution after its Stop edge', async t => {
  // This case owns native polling around the complete between-reconcile batch.
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await ordinaryFixture(t, { initiallyPermitted: true, autoCharge: true });
  f.advance(1000); f.permission(false); f.advance(1000); f.permission(true);
  await f.update();
  const record = f.runtime.sessionDiagnostics.state.chargers.charger2.current;
  const events = f.runtime.sessionDiagnostics.reportEvents({ chargerId: 'charger2', reportId: record.id, limit: 100 }).events;
  const off = events.find(event => event.code === 'shelly-sys-off');
  const restored = events.find(event => event.code === 'shelly-permission-restored');
  assert(off && restored); assert(restored.id > off.id);
  assert(record.findings.find(finding => finding.code === 'sys-permission-interruption').resolvedAt !== null);
});

test('a confirmed native Start rejection returns Charge now OFF without treating it as a lost ACK', async t => {
  const f = await ordinaryFixture(t, { automatic: false, startOutcome: 'rejected' });
  await chargeNow(f).catch(() => {});
  assert.equal(starts(f).length, 1);
  assert.equal(f.fields.start_charging.value, false);
  assert.equal(f.item().request.chargeNow, undefined);
  assert.equal(f.item().controls.enabled, true);
  assert.equal(f.item().controller.status().pending, null);
  assert.equal(f.item().controller.status().reason, 'evse-rpc-rejected');
});

function assertOriginalAttempt(f, before, attempt) {
  assert.equal(f.item().identification.id, attempt.id);
  assert.equal(f.item().identification.attempt, attempt.attempt);
  assert.equal(f.item().controller.status().currentTest.expiresAt, before.currentTest.expiresAt);
  assert.equal(f.item().identification.probe?.deadlineAt, attempt.probe?.deadlineAt);
  assert.equal(f.item().identification.pauseUntil, attempt.pauseUntil);
}

async function ordinaryFixture(t, options = {}) {
  const f = await fixture(t, { vehicleFeed: false, ...options });
  await f.update(); await f.reconnect(); await f.update();
  assert.equal(f.item().controller.status().currentTest ?? null, null);
  return f;
}

test('a witnessed SYS hold outranks zero shared allocation across restart and dashboard summaries', async t => {
  const f = await ordinaryFixture(t, { limiterEnabled: true });
  const phases = current => ({ healthy: true, currents: [current, current, current], times: Array(3).fill(f.now),
    evidence: { connected: true, online: true, synchronized: true, epoch: 'synthetic-held-feed' } });
  f.runtime.allocationContext = () => ({ property: phases(3), easee: phases(0),
    priority: 'balanced', allocationA: 0 });
  f.advance(62_000); f.permission(false); f.measure(0);
  let control = await f.update();
  const hold = structuredClone(control.deviceHold), writes = f.writes.length;
  for (const restart of [false, true]) {
    if (restart) {
      await f.restart();
      f.runtime.allocationContext = () => ({ property: phases(3), easee: phases(0),
        priority: 'balanced', allocationA: 0 });
    }
    f.advance(1000); control = await f.update();
    assert.equal(control.reason, 'device-permission-held');
    assert.equal(control.phase, 'waiting'); assert.equal(control.devicePermissionHeld, true);
    assert.deepEqual(control.deviceHold, hold);
    assert.equal(control.confirmed, false, 'A native hold cannot confirm application Start permission');
    assert.equal(control.pending, null); assert.equal(control.handoverConfirmed, true);
    assert.equal(control.limiter.currentA, 0); assert.equal(control.limiter.reason, 'priority-allocation');
    assert.equal(f.writes.length, writes, 'Reporting the hold sends no replacement Start or setting');
    const view = f.runtime.status().chargers.find(row => row.id === 'charger2');
    for (const reached of [false, true]) {
      const item = { ...view, requiredGridKwh: reached ? 0 : 10,
        progress: { ...view.progress, remainingGridKwh: reached ? 0 : 10 },
        values: { ...view.values,
          soc: { value: reached ? 100 : 40, available: true, source: 'teslamate', receivedAt: f.now },
          minimumSoc: { value: 100, available: true, source: 'teslamate', receivedAt: f.now } } };
      const display = chargerDisplay(item, { now: f.now });
      const summary = chargerSummary(item, display, { now: f.now });
      const notice = chargingNotice(item, display, summary);
      const label = reached ? 'Target reached' : 'Stopped by charger';
      assert.equal(display.state, label); assert.equal(display.event, label);
      assert.equal(summary.activity, label); assert.equal(notice.label, label);
      assert.match(notice.detail, /permission.*off|withdrew charging permission/);
      assert.match(notice.detail, /no replacement Start/i);
      for (const patch of [
        { pending: { role: 'start_charging', stage: 'dispatched', value: true } },
        { currentAdjustment: { pending: true } },
        { currentTest: { phase: 'restoring', restoreCurrentA: 16 } },
        { snapshot: { ...control.snapshot, online: false } },
        { errorCode: 'charger-fault' },
      ]) {
        const blocked = { ...item, control: { ...item.control, ...patch } };
        const display = chargerDisplay(blocked, { now: f.now });
        const summary = chargerSummary(blocked, display, { now: f.now });
        const notice = chargingNotice(blocked, display, summary);
        assert.equal(notice.state, 'attention');
        assert.notEqual(display.event, label, 'A known hold cannot hide uncertainty, recovery or lost health');
      }
    }
  }
});

test('late SYS false and true preserve an existing minimum-current attempt without another Start', async t => {
  const f = await startedFixture(t), before = f.item().controller.status(), attempt = structuredClone(f.item().identification);
  f.advance(62_000); f.permission(false); await f.update();
  const stopped = f.item().controller.status();
  assert.equal(stopped.manual, null);
  assert.equal(stopped.devicePermissionHeld, true);
  assert.equal(stopped.snapshot.fields.start_charging.value, false);
  assert.equal(stopped.snapshot.stopped, true, 'Exemption from manual takeover never rewrites native permission');
  assert.equal(f.fields.current_limit.value, 6);
  assert.equal(f.item().identification.completedAt, null);
  assertOriginalAttempt(f, before, attempt);
  f.advance(1500); f.permission(true, 'sys', { omitSource: true }); await f.update();
  const recovered = f.item().controller.status();
  assert.equal(recovered.manual, null);
  assert.equal(recovered.devicePermissionHeld, false);
  assert.ok(recovered.snapshot.fields.start_charging.readback.requestedAt >= stopped.deviceHold.receivedAt);
  assertOriginalAttempt(f, before, attempt);
  assert.equal(starts(f).length, 1);
  assert.equal(f.item().vehicleMatch, null);
});

for (const delivery of ['between reconciles', 'across reconciles'])
test(`repeated SYS cycles ${delivery} preserve the original attempt and physical observations`, async t => {
  if (delivery === 'between reconciles') t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await startedFixture(t), before = f.item().controller.status(), attempt = structuredClone(f.item().identification);
  for (let cycle = 0; cycle < 3; cycle++) {
    f.advance(2200); f.permission(false);
    if (delivery === 'across reconciles') {
      await f.update();
      assert.equal(f.item().controller.status().devicePermissionHeld, true);
      assert.equal(f.fields.start_charging.value, false);
      assert.equal(f.fields.current_limit.value, 6);
    }
    f.advance(1500); f.permission(true, 'sys', { omitSource: true });
    assert.equal(await f.adapter.waitForInputAdmission(), true,
      'Received SYS permission must be admitted before asserting its reconciled release');
    await f.update();
    assert.equal(f.item().controller.status().manual, null);
    assert.equal(f.item().controller.status().devicePermissionHeld, false);
    assertOriginalAttempt(f, before, attempt);
  }
  assert.equal(f.item().identification.completedAt, null);
  assert.equal(f.item().vehicleMatch, null, 'Native cycles do not identify a vehicle');
  assert.equal(starts(f).length, 1);
  assert.deepEqual(currentWrites(f).map(row => row.value), [6]);
});

test('a repeated SYS Enable between reconciles holds the original active attempt until admission', async t => {
  const f = await startedFixture(t), before = f.item().controller.status(), attempt = structuredClone(f.item().identification);
  f.advance(2200); f.permission(false);
  assert.equal(await f.adapter.waitForInputAdmission(), true);
  await f.adapter.refresh({ force: true });
  assert.equal(f.adapter.snapshot().fields.start_charging.value, false);
  const writes = f.writes.length, runWrite = f.store.runWrite;
  let release, entered = false, eventBytes;
  const gate = new Promise(resolve => { release = resolve; });
  f.store.runWrite = (action, options) => {
    if (!entered && options.bytes === eventBytes) { entered = true; return gate.then(() => runWrite(action, options)); }
    return runWrite(action, options);
  };
  try {
    f.advance(1500); const eventAt = f.now, nativeAt = Math.floor(eventAt / 1000) * 1000;
    eventBytes = Buffer.byteLength(JSON.stringify({ src: DEVICE, method: 'NotifyStatus',
      params: { ts: eventAt / 1000, 'boolean:201': { value: true } } })) + Buffer.byteLength(`${PREFIX}/events/rpc`);
    f.permission(true, 'sys', { omitSource: true }); assert.equal(entered, true);
    f.runtime.telemetry(f.now);
    assert.equal(f.adapter.snapshot().commandBlockReason, 'evse-input-persistence-pending');
    assert.equal(f.item().controller.status().devicePermissionHeld, true);
    assert.equal(f.item().controller.status().manual, null);
    assert.equal(f.writes.length, writes, 'Received permission cannot authorize a new write');
    assertOriginalAttempt(f, before, attempt);
    f.advance(250); release(); assert.equal(await f.adapter.waitForInputAdmission(), true);
    const event = f.adapter.snapshot().permissionEvents.find(row => row.value === true && row.eventAt === eventAt);
    assert.ok(event, 'The admitted SYS Enable is captured before reconciliation consumes it');
    assert.equal(event.eventAt, eventAt); assert.equal(event.receivedAt, eventAt);
    assert.equal(event.valueUpdatedAt, null, 'Partial notification keeps its actual missing native clock');
    await f.update();
    assert.equal(f.item().controller.status().devicePermissionHeld, false);
    assert.equal(f.item().controller.status().manual, null);
    assertOriginalAttempt(f, before, attempt);
    assert.equal(f.adapter.snapshot().fields.start_charging.measuredAt, nativeAt,
      'The correlated component clock is the original native update, not admission time');
    assert.equal(starts(f).length, 1); assert.deepEqual(currentWrites(f).map(row => row.value), [6]);
  } finally { release(); f.store.runWrite = runWrite; await f.adapter.waitForInputAdmission(); }
});

test('read-only telemetry previews a SYS false hold without consuming its event or cancelling the attempt', async t => {
  const f = await startedFixture(t), before = f.item().controller.status(), attempt = structuredClone(f.item().identification);
  f.advance(22_000); f.permission(false);
  const writes = f.writes.length;
  assert.equal(f.adapter.snapshot().permissionEvents.length, 1);
  assert.equal(f.item().controller.status().devicePermissionHeld, true);
  f.runtime.telemetry(f.now);
  assert.equal(f.item().identification.completedAt, null);
  assertOriginalAttempt(f, before, attempt);
  assert.equal(f.adapter.snapshot().permissionEvents.length, 1);
  assert.equal(f.writes.length, writes);
});

test('SYS false can outlast the old startup window and current deadline without restarting or renewing identification', async t => {
  const f = await startedFixture(t), before = f.item().controller.status(), attempt = structuredClone(f.item().identification);
  f.advance(2200); f.permission(false); await f.update();
  f.advance(20_000); await f.update();
  assert.equal(f.item().controller.status().devicePermissionHeld, true);
  assert.equal(f.item().controller.status().manual, null);
  assert.equal(f.fields.current_limit.value, 6);
  assertOriginalAttempt(f, before, attempt);
  f.advance(before.currentTest.expiresAt - f.now + 1000); f.measure(0); await f.update();
  assert.equal(f.fields.start_charging.value, false);
  assert.equal(f.item().controller.status().devicePermissionHeld, true);
  assert.equal(f.item().controller.status().manual, null);
  assert.equal(f.item().controller.status().currentTest.expiresAt, before.currentTest.expiresAt);
  assert.equal(f.item().identification.id, attempt.id);
  assert.notEqual(f.item().identification.completedAt, null, 'Its original active testing budget expires normally');
  assert.equal(starts(f).length, 1);
  const terminal = structuredClone(f.item().identification);
  f.advance(1000); f.permission(true);
  assert.equal(await f.adapter.waitForInputAdmission(), true,
    'Receipt alone does not establish a durably admitted native Enable');
  await f.update();
  assert.equal(f.item().controller.status().devicePermissionHeld, false);
  assert.equal(f.item().controller.status().manual, null);
  assert.equal(f.item().identification.id, terminal.id);
  assert.equal(f.item().identification.attempt, terminal.attempt);
  assert.equal(f.item().identification.completedAt, terminal.completedAt);
  assert.equal(starts(f).length, 1, 'A later device Enable does not grant another identification Start');
});

test('a received SYS Enable remains held until its original observation is admitted', async t => {
  const f = await startedFixture(t), before = f.item().controller.status();
  f.advance(2200); f.permission(false); await f.update();
  f.advance(20_000); await f.update();
  f.advance(before.currentTest.expiresAt - f.now + 1000); f.measure(0); await f.update();
  assert.equal(f.item().controller.status().devicePermissionHeld, true);
  const terminal = structuredClone(f.item().identification), writes = f.writes.length;
  f.advance(1000);
  // Hold this received packet at the existing Store admission boundary. The
  // next ordinary reconcile may safely return before that observation commits.
  const admitted = f.store.runWrite;
  let release, intercepted = false;
  const gate = new Promise(resolve => { release = resolve; });
  f.store.runWrite = (action, options) => {
    if (!intercepted) { intercepted = true; return gate.then(() => admitted(action, options)); }
    return admitted(action, options);
  };
  try {
    const eventAt = f.now, receivedAt = f.now;
    f.permission(true); assert.equal(intercepted, true);
    await f.update();
    assert.equal(f.item().controller.status().devicePermissionHeld, true);
    assert.equal(f.adapter.snapshot().commandBlockReason, 'evse-input-persistence-pending');
    assert.equal(f.writes.length, writes, 'An unadmitted Enable grants no actuator permission');
    release(); assert.equal(await f.adapter.waitForInputAdmission(), true);
    const event = f.adapter.snapshot().permissionEvents.find(row => row.value === true && row.eventAt === eventAt);
    // A correlated native query may admit this value first; the later duplicate
    // notification then needs no additional permission event. Any produced
    // event still retains the original source/receipt rather than the wait.
    if (event) {
      assert.equal(event.eventAt, eventAt); assert.equal(event.receivedAt, receivedAt);
      assert.equal(event.valueUpdatedAt, null, 'A value-only event does not invent a native last-change clock');
    }
    await f.update();
    assert.equal(f.item().controller.status().devicePermissionHeld, false);
    assert.equal(f.now, receivedAt, 'Joining admission does not renew the original source clock');
    assert.equal(f.item().identification.id, terminal.id);
    assert.equal(f.item().identification.completedAt, terminal.completedAt);
    assert.equal(starts(f).length, 1, 'Admission cannot grant another identification Start');
    const nativeAt = Math.floor(eventAt / 1000) * 1000, observed = f.adapter.snapshot().fields.start_charging;
    assert.equal(observed.measuredAt, nativeAt);
    assert.ok(observed.receivedAt >= receivedAt && observed.readback.requestedAt >= receivedAt,
      'The correlated component readback keeps its receipt separate from the original event');
    f.advance(1000); await f.adapter.refresh({ force: true });
    const held = f.adapter.snapshot().fields.start_charging;
    assert.equal(held.measuredAt, nativeAt, 'A later native query cannot renew the unchanged setting clock');
    assert.equal(held.receivedAt, f.now);
  } finally { release(); f.store.runWrite = admitted; }
});

test('a preserved SYS-interrupted attempt still requires independent physical and vehicle current evidence', async t => {
  const f = await startedFixture(t), attempt = structuredClone(f.item().identification);
  f.advance(2200); f.permission(false); f.advance(1500); f.permission(true); await f.update();
  f.advance(6000);
  f.publishTesla({ charging_state: 'Charging', charger_actual_current: 6, charger_power: 4.14, healthy: true });
  f.runtime.telemetry(f.now);
  assert.equal(f.item().vehicleMatch, null);
  f.measure(6); await f.update(); f.advance(5000); await f.update();
  assert.equal(f.item().vehicleMatch?.id, 'tesla');
  assert.equal(f.item().identification.id, attempt.id);
  assert.equal(f.item().identification.attempt, attempt.attempt);
  assert.equal(f.item().identification.phase, 'completed');
  assert.equal(starts(f).length, 1);
});

test('ordinary automatic charging honors a late SYS hold at native current without needing an identification Start', async t => {
  const f = await ordinaryFixture(t, { initiallyPermitted: true, autoCharge: true });
  assert.equal(starts(f).length, 0);
  assert.equal(f.fields.current_limit.value, 16);
  f.advance(4 * 3600_000); f.permission(false); await f.update();
  f.advance(15 * 60_000); await f.update();
  assert.equal(f.item().controller.status().manual, null);
  assert.equal(f.item().controller.status().devicePermissionHeld, true);
  assert.equal(f.fields.start_charging.value, false);
  assert.equal(starts(f).length, 0);
  f.advance(1000); f.permission(true); await f.update();
  assert.equal(f.item().controller.status().manual, null);
  assert.equal(f.item().controller.status().devicePermissionHeld, false);
  assert.equal(starts(f).length, 0);
  assert.equal(currentWrites(f).length, 0);
});

for (const chargeNow of [false, true])
test(`SYS does not acquire Start authority with Automatic OFF and Charge now ${chargeNow}`, async t => {
  const f = await ordinaryFixture(t, { initiallyPermitted: true, automatic: false });
  if (chargeNow) Object.assign(f.item().request, { chargeNow: true, chargeNowAt: f.now });
  else { delete f.item().request.chargeNow; delete f.item().request.chargeNowAt; }
  f.advance(70_000); f.permission(false); await f.update();
  f.advance(20_000); await f.update();
  assert.equal(f.item().controller.status().manual, null);
  assert.equal(f.item().controller.status().devicePermissionHeld, true);
  assert.equal(f.item().request.chargeNow === true, chargeNow);
  assert.equal(f.fields.start_charging.value, false);
  assert.equal(starts(f).length, 0);
  f.advance(1000); f.permission(true); await f.update();
  assert.equal(f.item().controller.status().devicePermissionHeld, false);
  assert.equal(f.item().controller.status().manual, null);
  assert.equal(starts(f).length, 0);
});

for (const source of ['rpc', null, 'synthetic-unknown'])
test(`a ${source ?? 'unknown'} native Stop retains priority through a later SYS false/true cycle`, async t => {
  const f = await ordinaryFixture(t, { initiallyPermitted: true });
  f.advance(2000); f.permission(false, source); await f.update();
  const manual = structuredClone(f.item().controller.status().manual);
  assert.equal(manual.kind, 'stop');
  f.advance(1000); f.permission(false); await f.update();
  f.advance(1000); f.permission(true); await f.update();
  assert.deepEqual(f.item().controller.status().manual, manual);
  assert.equal(f.item().controller.status().snapshot.fields.start_charging.value, true,
    'Preserving prior native authority does not invent a physically stopped charger');
  assert.equal(starts(f).length, 0);
});

test('an RPC Stop arriving inside a SYS hold survives later SYS recovery and restart', async t => {
  const f = await startedFixture(t);
  f.advance(2200); f.permission(false); await f.update();
  f.advance(1100); f.permission(false, 'rpc'); await f.update();
  const manual = structuredClone(f.item().controller.status().manual);
  assert.equal(manual.kind, 'stop');
  f.advance(1100); f.permission(true); await f.update();
  await f.restart(); await f.update();
  assert.deepEqual(f.item().controller.status().manual, manual);
  assert.equal(starts(f).length, 1);
});

for (const boundary of ['application restart', 'broker reconnect'])
test(`a SYS false hold survives ${boundary} until fresh true native readback`, async t => {
  const f = await startedFixture(t), before = f.item().controller.status(), attempt = structuredClone(f.item().identification);
  f.advance(2200); f.permission(false); await f.update();
  const held = structuredClone(f.item().controller.status().deviceHold);
  if (boundary === 'application restart') await f.restart(); else await f.reconnectBroker();
  f.advance(1000); await f.update();
  assert.equal(f.fields.start_charging.value, false);
  assert.equal(f.item().controller.status().devicePermissionHeld, true);
  assert.deepEqual(f.item().controller.status().deviceHold, held, 'Reading a held value cannot manufacture a new device event');
  assert.equal(f.item().controller.status().manual, null);
  assertOriginalAttempt(f, before, attempt);
  f.advance(1000); f.permission(true); await f.update();
  assert.equal(f.item().controller.status().devicePermissionHeld, false);
  assert.equal(f.item().controller.status().manual, null);
  assert.equal(starts(f).length, 1);
});

test('a native fault remains a control barrier through SYS recovery', async t => {
  const f = await startedFixture(t), before = f.item().controller.status();
  f.advance(2200); f.permission(false); await f.update();
  f.serviceStatus.errors = ['synthetic-fault'];
  f.advance(1000); f.permission(true); await f.update();
  assert.equal(f.item().controller.status().snapshot.controlReady, false);
  assert.equal(starts(f).length, 1);
  assert.equal(f.item().vehicleMatch, null);
  delete f.serviceStatus.errors;
  f.advance(1000); await f.update();
  assert.equal(f.item().controller.status().manual, null, 'The fault is not misattributed as a user instruction');
  assert.equal(f.item().controller.status().currentTest.expiresAt, before.currentTest.expiresAt);
  assert.equal(starts(f).length, 1);
});

for (const [value, source] of [[8, 'rpc'], [6, 'rpc'], [8, 'sys']])
test(`a native ${source} current instruction of ${value} A supersedes restoration despite SYS permission classification`, async t => {
  const f = await startedFixture(t), before = f.item().controller.status();
  f.advance(2200); f.permission(false); await f.update();
  f.advance(1100); f.current(value, source); await f.update();
  assert.equal(f.item().controller.status().currentTest.phase, 'superseded');
  f.advance(1100); f.permission(true); await f.update();
  assert.equal(f.item().controller.status().manual, null);
  assert.equal(f.fields.current_limit.value, value);
  assert.equal(f.item().controller.status().currentTest.expiresAt, before.currentTest.expiresAt);
  assert.deepEqual(currentWrites(f).map(row => row.value), [6]);
  assert.equal(starts(f).length, 1);
});

for (const outcome of ['unknown readback', 'no acknowledgement'])
test(`SYS recovery never retries a Start with ${outcome}`, async t => {
  const f = await fixture(t, { startOutcome: outcome });
  await f.update(); await f.reconnect(); await f.update();
  assert.equal(starts(f).length, 1);
  f.advance(2200); f.permission(false); await f.update();
  f.advance(1100); f.permission(true); await f.update();
  assert.equal(starts(f).length, 1);
  assert.equal(f.item().vehicleMatch, null);
  if (outcome === 'no acknowledgement')
    assert.notEqual(f.item().controller.status().pending, null, 'A SYS value is not the missing command acknowledgement');
  else assert.equal(f.item().controller.status().pending, null,
    'The acknowledged Start was superseded by confirmed SYS Stop, without confirming or retrying Start');
});

for (const evidence of ['older native setting', 'missing query', 'query before acknowledgement'])
test(`an acknowledged Start stays pending with ${evidence}`, async t => {
  const f = await fixture(t, { startOutcome: 'delayed system readback' });
  f.setPlanStartAt(START + 3600_000);
  await f.update(); await f.reconnect(); await f.update();
  const pending = f.item().controller.status().pending;
  assert.equal(pending.stage, 'accepted');
  f.advance(3000); f.permission(true); f.measure(6);
  const snapshot = f.adapter.snapshot.bind(f.adapter);
  f.adapter.snapshot = () => {
    const value = snapshot(), permission = value.fields.start_charging;
    if (evidence === 'older native setting') permission.measuredAt = START;
    else if (evidence === 'missing query') delete permission.readback;
    else permission.readback = { ...permission.readback, requestedAt: pending.acceptedAt - 1 };
    return value;
  };
  const control = await f.update();
  assert.notEqual(control.pending, null);
  assert.equal(starts(f).length, 1);
  assert.equal(f.fields.current_limit.value, 6);
});

for (const restart of [false, true]) for (const permitted of [true, false]) for (const limiterEnabled of [false, true])
test(`an acknowledged delayed Start reconciles fresh SYS ${permitted} and ends the expired probe${restart ? ' after restart' : ''}${limiterEnabled ? ' with 12 A fallback' : ''}`, async t => {
  const f = await fixture(t, { startOutcome: 'delayed system readback', limiterEnabled });
  f.setPlanStartAt(START + 3600_000);
  await f.update(); await f.reconnect(); await f.update();
  let control = f.item().controller.status();
  assert.equal(f.delayedStart, true);
  assert.equal(control.pending?.role, 'start_charging');
  assert.equal(control.pending?.stage, 'accepted');
  assert.equal(control.currentTest.phase, 'active');
  assert.equal(f.fields.current_limit.value, 6, 'Fallback permits the minimum-current comparison');
  if (limiterEnabled) {
    assert.equal(control.limiter.fallback, true);
    assert.equal(control.limiter.currentA, 12);
  }
  const expiresAt = control.currentTest.expiresAt;
  f.advance(3000); f.permission(permitted); f.measure(permitted ? 6 : 0);
  f.advance(expiresAt - f.now + 1000);
  if (restart) await f.restart();
  control = await f.update();
  assert.equal(control.pending, null, 'Fresh post-ACK native permission resolves the old command without replay');
  assert.equal(starts(f).length, 1);
  assert.equal(f.fields.start_charging.value, false, 'The expired probe returns to its accepted economic wait');
  assert.equal(control.currentTest.expiresAt, expiresAt, 'Recovery never renews the probe');
  assert.equal(f.item().vehicleMatch, null, 'Readback does not identify the vehicle');
  f.advance(1000); f.measure(0); control = await f.update();
  assert.equal(control.currentTest.phase, 'restored');
  assert.equal(f.fields.current_limit.value, limiterEnabled ? 12 : 16);
  assert.equal(starts(f).length, 1);
  assert.equal(control.devicePermissionHeld, !permitted, 'A later native SYS Stop keeps its independent hold');
  if (limiterEnabled) {
    const phases = current => ({ healthy: true, currents: [current, current, current], times: Array(3).fill(f.now),
      evidence: { connected: true, online: true, synchronized: true, epoch: 'synthetic-recovered-feed' } });
    f.runtime.allocationContext = () => ({ property: phases(3), easee: phases(0), priority: 'balanced' });
    const currentWrites = f.writes.filter(write => write.role === 'current_limit').length;
    f.advance(1000); control = await f.update();
    assert.equal(control.limiter.fallback, false);
    assert.equal(control.limiter.currentA, 16, 'Recovered capacity remains visible while the charger waits');
    assert.equal(control.currentTest.phase, 'restored');
    assert.equal(f.fields.current_limit.value, 12, 'The restored economic pause keeps its idle fallback');
    f.advance(f.adapter.config.dwellMs + 1000); await f.update();
    assert.equal(f.fields.current_limit.value, 12);
    assert.equal(f.writes.filter(write => write.role === 'current_limit').length, currentWrites,
      'Recovered headroom creates no unnecessary idle setting changes');
    assert.equal(starts(f).length, 1);
  }
});

test('failure to persist a SYS cursor and hold leaves the event queued and cannot issue a replacement Start', async t => {
  const f = await startedFixture(t);
  f.advance(2200); f.permission(false);
  const writes = f.writes.length;
  f.failOwnershipSave(true);
  await assert.rejects(f.update(), /synthetic-ownership-save-failure/);
  assert.equal(f.adapter.snapshot().permissionEvents.length, 1);
  assert.equal(f.writes.length, writes);
  f.failOwnershipSave(false); await f.update();
  assert.equal(f.item().controller.status().devicePermissionHeld, true);
  assert.equal(f.adapter.snapshot().permissionEvents.length, 0);
  assert.equal(starts(f).length, 1);
});

for (const startup of [null, { phase: 'armed' }])
test(`retired startup ownership ${startup === null ? 'null' : 'record'} rejects before mutation`, async t => {
  const f = await startedFixture(t), saved = structuredClone(f.runtime.savedOwnership('charger2')), before = f.writes.length;
  saved.startup = startup;
  assert.throws(() => f.adapter.createController({ initialState: saved, clock: () => f.now,
    canControl: () => true }), /unsupported-shelly-ownership/);
  assert.equal(f.writes.length, before);
});

for (const [label, edit] of [['missing receipt time', hold => { delete hold.receivedAt; }],
  ['unknown field', hold => { hold.extra = true; }], ['invalid source time', hold => { hold.eventAt = -1; }]])
test(`saved SYS hold with ${label} rejects before mutation`, async t => {
  const f = await startedFixture(t);
  f.advance(2200); f.permission(false); await f.update();
  const saved = structuredClone(f.runtime.savedOwnership('charger2')), before = f.writes.length;
  assert.ok(saved.deviceHold);
  edit(saved.deviceHold);
  assert.throws(() => f.adapter.createController({ initialState: saved, clock: () => f.now,
    canControl: () => true }), /unsupported-shelly-ownership/);
  assert.equal(f.writes.length, before);
});

test('an acknowledged own Stop keeps its raw same-second permission clock and survives pause restoration and restart validation', async t => {
  const f = await ownedPauseFixture(t, { stopEcho: 'own Stop' });
  const control = f.controller.status(), echo = f.echoTrace.find(row => row.value === false);
  assert.equal(control.manual, null);
  assert.equal(control.pauseConfirmed, true);
  assert.equal(control.owned.permissionAt, Math.floor(echo.dispatchedAt / 1000) * 1000);
  assert.ok(control.owned.permissionAt < control.owned.requestedAt);
  assert.ok(control.owned.confirmedAt >= echo.acknowledgedAt);
  assert.equal(control.currentTest.phase, 'restored');
  const saved = f.savedState();
  const restored = f.adapter.createController({ initialState: saved, clock: () => f.now });
  t.after(() => restored.close());
  assert.equal(restored.status().owned.permissionAt, control.owned.permissionAt);
  assert.throws(() => f.adapter.createController({ initialState: { ...saved,
    owned: { ...saved.owned, permissionAt: saved.owned.permissionAt - 1000 } } }), /unsupported-shelly-ownership/);
});

for (const stopEcho of ['unknown source', 'different native second', 'external Enable during readback'])
test(`a Stop notification with ${stopEcho} cannot acquire confirmed pause ownership`, async t => {
  const f = await fixture(t, { vehicleFeed: false, stopEcho });
  await f.update(); await f.reconnect(); await f.update();
  f.advance(2200); f.setPlanStartAt(f.now + 3600_000); await f.update();
  const control = f.item().controller.status();
  assert.equal(f.echoTrace.length, 1);
  assert.equal(control.manual?.kind, stopEcho === 'external Enable during readback' ? 'enable' : 'stop');
  assert.equal(control.ownsInstruction, false);
  assert.equal(control.pauseConfirmed, false);
  assert.equal(f.item().vehicleMatch, null);
});

for (const stopOutcome of ['unknown readback', 'no acknowledgement'])
test(`a Stop with ${stopOutcome} stays uncertain without replay or confirmed ownership`, async t => {
  const f = await fixture(t, { vehicleFeed: false, stopOutcome });
  await f.update(); await f.reconnect(); await f.update();
  f.advance(2200); f.setPlanStartAt(f.now + 3600_000); await f.update();
  assert.ok(f.item().controller.status().pending);
  assert.equal(f.item().controller.status().ownsInstruction, false);
  assert.equal(f.item().controller.status().pauseConfirmed, false);
  f.advance(1000); await f.update();
  assert.equal(f.writes.filter(row => row.role === 'start_charging' && row.value === false).length, 1);
  assert.equal(f.item().controller.status().ownsInstruction, false);
  if (stopOutcome === 'no acknowledgement') {
    assert.equal(f.item().controller.status().manual?.kind, 'stop');
    assert.equal(f.item().controller.status().manual?.origin, 'unknown', 'RPC provenance cannot prove who sent a Stop while our same-second write remains unresolved');
  }
});

test('a matching notification without a Stop acknowledgement remains uncertain while a later distinct Stop is external', async t => {
  const f = await fixture(t, { vehicleFeed: false, stopOutcome: 'no acknowledgement' });
  await f.update(); await f.reconnect(); await f.update();
  f.advance(2200); f.setPlanStartAt(f.now + 3600_000); await f.update();
  const pending = f.item().controller.status().pending;
  assert.equal(pending.stage, 'dispatched');
  f.permission(false, 'rpc', { eventAt: pending.dispatchedAt - 31 });
  await f.update();
  assert.equal(f.item().controller.status().pending.stage, 'dispatched');
  assert.equal(f.item().controller.status().manual?.kind, 'stop');
  assert.equal(f.item().controller.status().manual?.origin, 'unknown');
  assert.equal(f.item().controller.status().ownsInstruction, false);
  assert.equal(f.writes.filter(row => row.role === 'start_charging' && row.value === false).length, 1);
  f.advance(2000); f.permission(false, 'rpc'); await f.update();
  assert.equal(f.item().controller.status().manual?.origin, 'external-command');
  assert.equal(f.item().controller.status().ownsInstruction, false);
  assert.equal(f.writes.filter(row => row.role === 'start_charging' && row.value === false).length, 1);
});

test('same-value SYS false preserves an owned pause through Charge now and resumes only at its original deadline', async t => {
  const f = await ownedPauseFixture(t), before = structuredClone(f.controller.status().owned), initialStarts = starts(f).length;
  f.advance(15_000); f.permission(false); f.measure(0);
  await f.update({ chargeNow: { connectedAt: before.identificationConnectedAt } });
  const paused = f.controller.status();
  assert.equal(paused.manual, null);
  assert.equal(paused.pauseConfirmed, true);
  assert.equal(paused.owned.startAt, before.startAt);
  assert.equal(paused.owned.requestedAt, before.requestedAt);
  assert.equal(f.fields.start_charging.value, false);
  assert.equal(starts(f).length, initialStarts);
  f.advance(f.pauseUntil - f.now + 1); f.endRequest(); await f.update({ chargeNow: { connectedAt: before.identificationConnectedAt } });
  assert.equal(f.fields.start_charging.value, true);
  assert.equal(starts(f).length, initialStarts + 1);
  assert.equal(f.controller.status().currentTest.expiresAt, f.originalTest.expiresAt);
});

test('a SYS true-to-false batch breaks current owned-pause proof without treating either edge as manual', async t => {
  const f = await ownedPauseFixture(t), before = structuredClone(f.controller.status().owned), writes = f.writes.length;
  f.advance(2100); f.permission(true);
  f.advance(1100); f.permission(false); f.measure(0); await f.update();
  const after = f.controller.status();
  assert.equal(after.manual, null);
  assert.equal(after.devicePermissionHeld, true);
  assert.equal(after.pauseConfirmed, false, 'Final zero and SYS false do not prove continuation of the original Stop');
  assert.equal(after.snapshot.fields.start_charging.value, false);
  assert.equal(after.identification.pauseUntil, before.startAt, 'The same request keeps its original observation deadline');
  assert.equal(f.writes.length, writes, 'A system-held Stop is not relabelled by writing another Stop');
  assert.equal(after.currentTest.expiresAt, f.originalTest.expiresAt);
});

test('SYS Enable during an owned pause requires a newly confirmed Stop and zero without extending the pause', async t => {
  const f = await ownedPauseFixture(t), before = structuredClone(f.controller.status().owned), initialStarts = starts(f).length;
  f.advance(2100); f.permission(true); f.advance(1100); f.measure(6); await f.update();
  const stopping = f.controller.status();
  assert.equal(stopping.manual, null);
  assert.equal(f.fields.start_charging.value, false, 'The existing bounded pause remains the desired application action');
  assert.equal(stopping.pauseConfirmed, false, 'A Stop acknowledgement is not fresh physical zero');
  assert.equal(stopping.owned.startAt, before.startAt);
  assert.ok(stopping.owned.requestedAt > before.requestedAt);
  f.advance(1100); f.measure(0); await f.update();
  assert.equal(f.controller.status().pauseConfirmed, true);
  assert.equal(f.controller.status().owned.startAt, before.startAt);
  assert.equal(starts(f).length, initialStarts);
});

test('fresh SYS true notification cannot clear a false hold before its correlated native readback', async t => {
  const f = await startedFixture(t);
  f.advance(2200); f.permission(false); await f.update();
  const hold = structuredClone(f.item().controller.status().deviceHold), writes = f.writes.length;
  f.advance(1100); f.permission(true);
  const pending = f.item().controller.status();
  assert.equal(pending.devicePermissionHeld, true);
  assert.deepEqual(pending.deviceHold, hold);
  assert.ok(pending.snapshot.notificationPending.includes('start_charging'));
  f.runtime.telemetry(f.now);
  assert.equal(f.writes.length, writes);
  await f.update();
  assert.equal(f.item().controller.status().devicePermissionHeld, false);
  assert.equal(starts(f).length, 1);
});

test('SYS false does not renew an extra-charging probe or discard its original economic return', async t => {
  const f = await fixture(t);
  f.setPlanStartAt(START + 3600_000);
  await f.update(); await f.reconnect(); await f.update();
  const before = f.item().controller.status(), initial = structuredClone(f.item().identification);
  assert.ok(initial.probe, 'The test must exercise an actual bounded extra-charging probe');
  assert.equal(f.fields.current_limit.value, 6);
  assert.equal(starts(f).length, 1);
  f.advance(2100); f.measure(6); await f.update();
  f.advance(1100); f.permission(false); f.measure(0); await f.update();
  f.advance(initial.probe.deadlineAt - f.now + 1000); f.measure(0); await f.update();
  const after = f.item().identification;
  assert.equal(after.id, initial.id);
  assert.equal(after.attempt, initial.attempt);
  assert.equal(after.probe.deadlineAt, initial.probe.deadlineAt);
  assert.equal(after.probe.returnStartAt, initial.probe.returnStartAt);
  assert.equal(after.probe.returnSupersededAt, undefined);
  assert.equal(f.item().controller.status().currentTest.expiresAt, before.currentTest.expiresAt);
  assert.equal(f.fields.start_charging.value, false);
  assert.equal(starts(f).length, 1);
  f.advance(1100); f.permission(true); await f.update();
  assert.equal(starts(f).length, 1, 'Finishing the original probe never grants another Start');
  assert.equal(f.item().identification.id, initial.id);
  assert.equal(f.item().identification.probe.deadlineAt, initial.probe.deadlineAt);
});

test('a SYS hold cannot grant control through a newly enabled native charging schedule', async t => {
  const f = await ordinaryFixture(t, { initiallyPermitted: true });
  f.advance(2200); f.permission(false); await f.update();
  f.schedules.rev++;
  f.schedules.jobs.push({ id: 5, enable: true, timespec: '0 0 8 * * *',
    calls: [{ method: 'Boolean.Set', params: { owner: 'service:0', role: 'start_charging', value: true } }] });
  f.advance(1100); await f.update();
  assert.equal(f.item().controller.status().snapshot.nativeScheduleActive, true);
  assert.equal(f.item().controller.status().manual?.kind, 'schedule');
  f.advance(1100); f.permission(true); await f.update();
  assert.equal(f.item().controller.status().manual?.kind, 'schedule');
  assert.equal(starts(f).length, 0);
  assert.equal(f.writes.filter(row => row.method === 'Schedule.Update').length, 0);
});

test('unknown native permission cannot release a durable SYS false hold', async t => {
  const f = await startedFixture(t);
  f.advance(2200); f.permission(false); await f.update();
  f.advance(1100); f.permission(null); await f.update();
  assert.equal(f.item().controller.status().devicePermissionHeld, true);
  assert.equal(f.item().controller.status().snapshot.controlReady, false);
  assert.equal(starts(f).length, 1);
  assert.equal(f.item().vehicleMatch, null);
});

test('an initial already-false SYS setting is not a witnessed device hold on a new automatic connection', async t => {
  const f = await fixture(t, { vehicleFeed: false });
  f.fields.start_charging.source = 'sys';
  await f.update(); await f.reconnect(); await f.update();
  assert.equal(f.item().controller.status().manual, null);
  assert.equal(f.item().controller.status().devicePermissionHeld, false);
  assert.equal(f.fields.start_charging.value, true);
  assert.equal(starts(f).length, 1);
  assert.equal(currentWrites(f).length, 0);
});

test('Use automatic retains a SYS hold until physical zero, then supersedes it for the open ordinary period', async t => {
  const f = await ordinaryFixture(t, { initiallyPermitted: true });
  f.advance(2200); f.permission(false); f.measure(6); await f.update();
  const takeover = () => {
    const view = f.runtime.views().find(row => row.id === 'charger2');
    return f.runtime.useAutomatic('charger2', { association: view.association, sessionId: view.request.sessionId,
      revision: view.request.revision, controlRevision: view.controls.revision, takeoverToken: view.control.takeover.token });
  };
  await assert.rejects(takeover(), /unconfirmed/);
  assert.equal(f.fields.start_charging.value, false);
  assert.equal(f.item().controller.status().devicePermissionHeld, true);
  assert.equal(f.item().controller.status().manual, null);
  assert.equal(starts(f).length, 0);
  f.advance(1100); f.measure(0); await f.update();
  f.advance(1100);
  await takeover();
  assert.equal(f.fields.start_charging.value, true);
  assert.equal(f.item().controller.status().devicePermissionHeld, false);
  assert.equal(starts(f).length, 1);
});

test('unconsumed SYS true-to-false history cannot preserve owned-pause proof after observation freshness expires', async t => {
  const f = await ownedPauseFixture(t), original = structuredClone(f.controller.status().owned);
  f.advance(2100); f.permission(true);
  f.advance(1100); f.permission(false);
  assert.equal(f.adapter.snapshot().permissionEvents.length, 2);
  f.advance(30_000); f.measure(0); await f.update();
  const after = f.controller.status();
  assert.equal(after.pauseConfirmed, false, 'Fresh final zero cannot erase the witnessed interruption during the old pause');
  assert.equal(after.identification.pauseUntil, original.startAt);
  assert.equal(starts(f).length, 1);
});

test('a confirmed unplug ends the old SYS hold without granting its authority to a new physical connection', async t => {
  const f = await ordinaryFixture(t, { initiallyPermitted: true });
  const previousSession = f.item().controller.status().session.sessionId;
  f.advance(2200); f.permission(false); await f.update();
  assert.equal(f.item().controller.status().devicePermissionHeld, true);
  f.advance(1100); f.fields.work_state = { value: 'charger_free', at: f.now };
  await f.adapter.refresh({ force: true }); await f.update();
  assert.equal(f.item().controller.status().session.connected, false);
  assert.equal(f.item().controller.status().devicePermissionHeld, false);
  assert.equal(starts(f).length, 0);
  await f.reconnect(); await f.update();
  assert.notEqual(f.item().controller.status().session.sessionId, previousSession);
  assert.equal(f.item().controller.status().devicePermissionHeld, false);
  assert.equal(f.item().controller.status().manual, null);
  assert.equal(starts(f).length, 1, 'Only the new confirmed connection supplies automatic takeover authority');
});

test('restart cannot clear a saved SYS hold using cached true readback before current-generation readiness', async t => {
  const f = await startedFixture(t);
  f.advance(2200); f.permission(false); await f.update();
  const held = structuredClone(f.item().controller.status().deviceHold);
  f.advance(1100); f.permission(true); await f.adapter.refresh({ force: true });
  const cached = structuredClone(f.adapter.snapshot().fields.start_charging);
  assert.equal(cached.value, true);
  assert.equal(cached.commandSource, 'sys');
  assert.ok(cached.readback.requestedAt >= held.receivedAt);
  assert.equal(f.adapter.snapshot().controlReady, true);
  // The adapter received true, but the controller has not committed hold
  // clearance. A restart may recover those same cached clocks while offline.
  f.disconnectBroker(); await f.restart();
  const unready = f.item().controller.status();
  assert.equal(unready.snapshot.controlReady, false);
  assert.equal(unready.snapshot.fields.start_charging.value, true);
  assert.deepEqual(unready.snapshot.fields.start_charging.readback, cached.readback);
  assert.deepEqual(unready.deviceHold, held);
  assert.equal(unready.devicePermissionHeld, true);
  assert.equal(starts(f).length, 1);
  f.advance(1000); const reconnectedAt = f.now;
  await f.reconnectBroker(); await f.update();
  const current = f.item().controller.status();
  assert.equal(current.snapshot.controlReady, true);
  assert.ok(current.snapshot.fields.start_charging.readback.requestedAt >= reconnectedAt);
  assert.equal(current.devicePermissionHeld, false);
  assert.equal(starts(f).length, 1);
});
