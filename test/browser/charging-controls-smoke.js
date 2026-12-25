// Real shared charger renderer and styles, isolated synthetic data and requests.
import WebSocket from 'ws';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const root = resolve(import.meta.dirname, '../..');
const directory = mkdtempSync(join(tmpdir(), 'stmq-charging-controls-browser-'));
const artifacts = mkdtempSync(join(tmpdir(), 'stmq-charging-controls-screenshots-'));
const pending = new Map(), errors = [];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let browser, socket, sequence = 0;
const html = `<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/chart/monitor.css"><link rel="stylesheet" href="/chart/charging-setup.css"><link rel="stylesheet" href="/chart/charging-diagnostics.css"><title>Charging controls fixture</title></head>
<body data-authenticated="true"><main style="max-width:1100px;margin:auto;padding:16px"><section class="garage-chargers zone-content">
<p id="charging-status"></p><div id="charging-devices" class="charging-device-list"></div></section></main>
<script type="module">
import { createChargingPanel } from '/chart/charging.js';
import { createChargingDiagnosticsPanel } from '/chart/charging-diagnostics.js';
const now = Date.parse('2026-10-02T12:00:00Z');
const reading = (value, source = 'fixture') => ({ value, source, available: true, measuredAt: now });
const longText = 'The charger has not confirmed whether the earlier stop instruction belongs to automatic scheduling or another controller. Review the current charger state before requesting a handover. This explanation must remain fully readable even when the charger is offline and its recorded message includes '+ 'UnbrokenSyntheticStatus'.repeat(7) + '. End of complete explanation.';
function charger(id, provider) {
  return { id, provider, label: id === 'charger1' ? 'Charger 1' : 'Charger 2', association: 'fixture:' + id,
    settings: { enabled: true, readyBy: '06:00', manualSoc: 20, minimumSoc: 80, capacityKwh: 74 },
    defaults: { readyBy: '06:00', manualSoc: 20, minimumSoc: 80, capacityKwh: 74 },
    controls: { enabled: true, revision: 4 }, request: { sessionId: 'session:' + id, revision: 7, overrides: {} },
    allowance: { mode: 'unrestricted', allowanceA: 16, maximumCurrentA: 16, reportedAllowanceA: provider === 'easee' ? 23 : null, source: provider === 'easee' ? 'easee-equalizer' : 'st-mq-load-balancing', measuredAt: now, receivedAt: now },
    capabilities: { scheduling: true, currentControl: provider === 'shelly-evse', externalLoadBalancing: provider === 'easee' },
    values: { connected: reading(true), charging: reading(false), soc: reading(42, 'teslamate'), minimumSoc: reading(80, 'manual-fallback'), capacityKwh: reading(74, 'manual-fallback') },
    requiredGridKwh: 30, plan: { startAt: now + 3600000, finishAt: now + 7200000, deadlineAt: now + 10800000, feasible: true },
    control: { phase: 'manual', reason: 'manual-stop', manual: { kind: 'stop' }, takeover: { available: true, token: 'native:' + id } } };
}
const fixture = globalThis.chargingFixture = { writes: [], longText };
const diagnostics = createChargingDiagnosticsPanel({ document,
  request: async () => ({ reports: [], nextBefore: null }) });
const panel = createChargingPanel({ document, request: async (path, payload) => {
  fixture.writes.push([path, payload]);
  if (fixture.hold) await new Promise(resolve => { fixture.finish = resolve; });
  if (fixture.error) throw new Error(fixture.error);
  const id = path.split('/')[4], item = fixture.status.charging.chargers.find(charger => charger.id === id);
  if (path.endsWith('/control')) { item.settings.enabled = payload.enabled; item.controls.enabled = payload.enabled; item.controls.revision++; }
  if (path.endsWith('/pause')) {
    item.request.pause = { requestedAt: now }; item.request.chargeNow = false; item.request.revision++;
    item.control = { phase: 'pausing', sessionPause: { available: true, active: true, confirmed: false } };
  }
  if (path.endsWith('/use-automatic')) { delete item.request.pause; item.control.sessionPause = { available: true, active: false }; item.settings.enabled = true; item.controls.enabled = true; item.request.chargeNow = false;
    item.control.takeover = { available: false, token: null, state: 'pending' }; }
  if (path.endsWith('/charge-now') || path.endsWith('/resume')) {
    if (!['association,revision,sessionId', 'association,controlRevision,revision,sessionId,takeoverToken'].includes(Object.keys(payload).sort().join(','))
      || payload.association !== item.association || payload.sessionId !== item.request.sessionId
      || payload.revision !== item.request.revision) throw new Error('Charging connection changed; refresh before editing');
    if (path.endsWith('/charge-now')) { delete item.request.pause; item.control.sessionPause = { available: true, active: false }; item.request.chargeNow = true; item.request.revision++; }
    else {
      if (!item.controls.enabled) { item.settings.enabled = true; item.controls.enabled = true; item.controls.revision++; }
      if (item.request.chargeNow) { delete item.request.chargeNow; item.request.revision++; }
    }
  }
  return structuredClone(fixture.status);
} });
fixture.setCase = name => {
  fixture.error = null; fixture.hold = false;
  fixture.status = { now, role: 'master', charging: { timezone: 'Europe/Helsinki', settings: { priority: 'balanced' },
    controls: { priority: 'balanced', revision: 1 }, chargers: [charger('charger1', 'easee'), charger('charger2', 'shelly-evse')] } };
  for (const item of fixture.status.charging.chargers) {
    if (name === 'ordinary') item.control = { phase: 'waiting', owned: { startAt: now + 3600000 }, takeover: { available: true, token: 'native:' + item.id } };
    if (name === 'charge-now-only') {
      item.settings.enabled = false; item.controls.enabled = false; item.request.chargeNow = true;
      item.control = { phase: 'active', manual: null, takeover: { available: false, token: null } };
    }
    if (name === 'backend-readings') {
      item.control = {phase:'waiting',owned:{startAt:now + 3600000}};
      item.values = {...item.values,charging:reading(true),actualCurrentA:reading(6),
        availableCurrentA:reading(12),currentA:reading(10),maximumCurrentA:reading(16)};
      item.telemetry = {identificationCurrentReady:true,commissioning:{controlReady:true,currentControlReady:true}};
      item.plan.periods = [{startAt:now + 3600000,endAt:null}];
    }
    if (name === 'idle-current') {
      item.control = { phase: 'waiting', owned: { startAt: now + 3600000 } };
      if (item.provider === 'shelly-evse') {
        item.values = { ...item.values, currentA: reading(12), maximumCurrentA: reading(16) };
        item.limiter = { mode: 'fallback', loadAllowanceA: 12, allowanceA: 12,
          appliedCurrentA: 12, applicationStatus: 'idle' };
        item.allowance = { ...item.allowance, mode: 'fallback', allowanceA: 12 };
      }
    }
    if (name.startsWith('schedule-')) {
      item.control = { phase: 'waiting', owned: { startAt: now + 3600000 } };
      item.plan = { ...item.plan, usesForecast: true, periods: [{ startAt: now + 3600000, endAt: null }] };
      item.forecast = { powerKw: 11, shortfallGridKwh: 0, feasible: true, finishAt: item.plan.finishAt };
      item.values = { ...item.values, soc: { ...reading(55, 'bmw-cardata'), measuredAt: now - 3600000 },
        availableCurrentA: reading(16), currentA: reading(16), maximumCurrentA: reading(16) };
      item.progress = { estimatedSoc: 56, hasEnergyEstimate: true, deliveredGridKwh: 0.8,
        retainedVehicleReference: name !== 'schedule-overview', referenceSoc: item.values.soc };
      item.sessionCost = { recordedGridKwh: 0.8, deliveredGridKwh: 0.8 };
      if (name === 'schedule-gaps') item.progress.basis = { energyCoverageIncomplete: true };
      if (item.provider === 'shelly-evse') item.limiter = { mode: 'unrestricted', allowanceA: 16,
        appliedCurrentA: 16, applicationStatus: 'confirmed' };
      if (name === 'schedule-outage') item.mqtt = { reason: 'disconnected' };
      if (name === 'schedule-recorded') { item.readOnly = true; item.recorded = true; item.mqtt = { reason: 'read-only-snapshot' }; }
    }
    if (['missing-vehicle-feed', 'approval-pending'].includes(name)) {
      item.control = { phase: 'waiting', owned: { startAt: now + 3600000 } };
      item.vehicle = { state: 'identifying', id: null };
      item.identification = { phase: 'waiting', active: true, available: false, reason: 'vehicle-feed-stale' };
      item.values.soc = reading(20, 'manual-fallback');
      item.plan.periods = [{ startAt: now + 3600000, endAt: null }];
      if (name === 'approval-pending' && item.id === 'charger1') {
        item.plan = { ...item.plan, startAt: now + 10 * 3600_000, deadlineAt: now + 15 * 3600_000,
          periods: [{ startAt: now + 10 * 3600_000, endAt: null }] };
        item.control = {
        phase: 'unavailable', errorCode: 'transaction-unconfirmed',
        reason: 'Waiting for a current transaction confirmed on this connection.',
        snapshot: { transport: 'ocpp', transactionConfirmed: false } };
      }
    }
    if (name === 'confirmed-pause') {
      const periods = [{ startAt: now - 7200000, endAt: now - 3600000 }, { startAt: now + 3600000, endAt: null }];
      item.plan = { ...item.plan, id: 'accepted', periods };
      item.control = { confirmed: true, ownsInstruction: true, pauseConfirmed: true,
        execution: { planId: 'accepted', periods, finalStartAt: now + 3600000 },
        ...(item.provider === 'easee' ? { phase: 'paused', owned: { startAt: now + 3600000 } }
          : { phase: 'waiting', reason: 'economic-wait', nativeExpiry: false, owned: null,
            executionStage: 'physical-effect', pending: null, manual: null }) };
    }
    if (name === 'manual-stop') item.identification = {
      available: false, active: false, availabilityReason: 'other-instruction',
    };
    if (name.startsWith('identify-')) {
      const availabilityReason = name === 'identify-offline' ? 'charger-offline'
        : name === 'identify-native-schedule' ? item.provider === 'shelly-evse' ? 'native-schedule' : 'other-instruction'
          : 'unknown-fixture-reason';
      item.identification = { available: false, active: false, availabilityReason };
      item.control = name === 'identify-native-schedule'
        ? { phase: 'manual', reason: 'native-schedule', manual: { kind: 'window', startsAt: now + 3600000, resumeAt: now + 7200000 } }
        : { phase: name === 'identify-offline' ? 'unavailable' : 'waiting', reason: availabilityReason };
    }
    if (name === 'remaining-cost') {
      item.control = { phase: 'waiting', owned: { startAt: now + 3600000 } };
      item.plan.costCents = 240;
      if (item.id === 'charger2') item.progress = { estimatedSoc: 80, hasEnergyEstimate: true,
        deliveredGridKwh: 30, remainingGridKwh: 0 };
    }
    if (name === 'manual-start') { item.control.reason = 'manual-release'; item.control.manual = { kind: 'release' }; }
    if (name === 'manual-window') { item.control.reason = 'native-schedule'; item.control.manual = { kind: 'window', startsAt: now + 3600000, resumeAt: now + 7200000 }; }
    if (name === 'long') { item.control.reason = longText; item.control.manual.reason = longText; item.label += ' with a long synthetic descriptive name'; }
    if (name === 'pending') item.control.takeover = { available: false, token: null, state: 'pending' };
    if (name === 'blocked') item.control.takeover = { available: false, token: null, state: 'blocked', reason: longText };
    if (name.startsWith('handover-')) {
      const failure = {
        'handover-timeout': ['ocpp-request-timeout', 'The local charger did not reply before the command timeout; its outcome is unknown.'],
        'handover-cancelled': ['ocpp-request-aborted', 'The local charger command was cancelled; an already sent command may still take effect.'],
        'handover-protocol': ['ocpp-request-failed', 'The local charger returned a protocol error for the command.'],
      }[name];
      const reason = 'Automatic handover could not confirm the planned charging pause. ' + failure[1];
      item.control = { phase: 'unconfirmed', errorCode: failure[0], reasonCode: 'takeover-pause-confirm', reason,
        manual: { kind: 'stop' }, pending: { action: 'install' },
        takeover: { available: false, token: null, state: 'blocked', reason } };
    }
    if (name === 'unavailable') item.control.takeover = { available: false, token: null, reason: 'Fresh charger readings are unavailable. Check the connection and try again.' };
    if (name === 'estimate') {
      item.control = { phase: 'waiting', owned: { startAt: now + 3600000 }, takeover: { available: true, token: 'native:' + item.id } };
      item.values.soc = reading(20, 'session-anchor');
      item.progress = { estimatedSoc: 23, hasEnergyEstimate: true, deliveredGridKwh: 2.5, remainingGridKwh: 44 };
    }
    if (name === 'vehicle-reference') {
      item.control = { phase: 'waiting', owned: { startAt: now + 3600000 } };
      item.values.soc = item.id === 'charger1'
        ? { ...reading(79, 'bmw-cardata'), measuredAt: now - 60000, receivedAt: now }
        : { ...reading(100, 'teslamate'), measuredAt: null, receivedAt: now };
      item.progress = { estimatedSoc: item.id === 'charger1' ? 80 : 100, hasEnergyEstimate: true,
        deliveredGridKwh: 2.5, remainingGridKwh: 0 };
    }
    if (name === 'readonly') item.readOnly = true;
    if (name === 'disconnected') item.values.connected = reading(false);
    if (name === 'healthy-unplugged') {
      item.values.connected = reading(false);
      item.control = { phase: 'off', reason: 'disconnected', confirmed: false, handoverConfirmed: true,
        snapshot: { online: true, pluggedIn: false } };
    }
    if (name.startsWith('target-')) {
      item.requiredGridKwh = 0;
      item.progress = { remainingGridKwh: 0, basis: { energyCoverageIncomplete: true } };
      item.values.soc = reading(90.2, 'bmw-cardata'); item.values.minimumSoc = reading(90, 'bmw-target-filter');
      item.control = item.id === 'charger2'
        ? { phase: 'waiting', reason: 'device-permission-held', devicePermissionHeld: true,
          confirmed: false, snapshot: { online: true } }
        : { phase: 'released', reason: 'within-limit', confirmed: true };
      if (name === 'target-estimated') {
        item.values.soc = reading(40, 'manual-fallback');
        Object.assign(item.progress, { estimatedSoc: 90.2, hasEnergyEstimate: true });
      }
      if (name === 'target-charging') {
        item.control = { phase: 'released', confirmed: true };
        item.values.charging = reading(true); item.values.powerKw = reading(7.2);
      }
      if (name === 'target-fault') item.control = { phase: 'unavailable', confirmed: false,
        errorCode: 'charger-fault', reason: 'charger-fault' };
      if (name === 'target-recorded') {
        item.readOnly = true; item.recorded = true; item.snapshotAt = now;
        item.control.snapshot = null;
      }
    }
    if (name === 'unknown-connection') item.values.connected = { value: null, available: false };
    if (name === 'missing-token') item.control.takeover.token = null;
    if (name === 'monitoring') item.capabilities.scheduling = false;
    if (name === 'uncertain') item.control = { phase: 'unconfirmed', confirmed: false, reason: 'Waiting for a confirmed charger instruction.', takeover: { available: false, token: null } };
    if (name === 'startup-stop' || name === 'unavailable-startup-stop') item.control = {
      phase: 'unavailable', errorCode: 'charger-stopped', manual: null,
      reason: 'The charger reports paused or disabled. A stop instruction is preventing automatic scheduling.',
      takeover: name === 'startup-stop' ? { available: true, token: 'native:' + item.id }
        : { available: false, token: null, reason: 'Fresh charger readings are unavailable. Check the connection and try again.' },
    };
    item.control.takeoverRequired = ['stop', 'schedule', 'window'].includes(item.control.manual?.kind)
      || item.control.errorCode === 'charger-stopped';
    item.control.sessionPause ??= { available: true, active: false, confirmed: false };
    if (name.startsWith('session-pause')) {
      const confirmed = name === 'session-pause-confirmed', unavailable = name === 'session-pause-unconfirmed';
      item.request.pause = { requestedAt: now - 60000 };
      item.control = { phase: unavailable ? 'unavailable' : confirmed ? 'paused' : 'pausing',
        sessionPause: { available: !unavailable, active: true, confirmed, ...(unavailable ? { reason: 'offline' } : {}) } };
    }
  }
  panel.update(fixture.status); diagnostics.update(fixture.status);
};
fixture.refresh = () => { panel.update(fixture.status); diagnostics.update(fixture.status); };
fixture.setCase('ordinary');
</script></body></html>`;
// The real two-column dashboard catches wrapping inside narrower Garage cards.
const dashboardHtml = readFileSync(join(root, 'chart/index.html'), 'utf8')
  .replace('data-authenticated="false"', 'data-authenticated="true"')
  .replace(/<script[^>]*src="\.\/[^\"]+"[^>]*><\/script>/g, '')
  .replaceAll('href="./', 'href="/chart/')
  .replace('</body>', html.slice(html.indexOf('<script type="module">'), html.indexOf('</script></body>') + 9) + '</body>');
const server = createServer((request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  if (path === '/') { response.setHeader('Content-Type', 'text/html'); response.end(html); return; }
  if (path === '/dashboard') { response.setHeader('Content-Type', 'text/html'); response.end(dashboardHtml); return; }
  if (!/^\/chart\/[a-z0-9-]+\.(?:js|css)$/.test(path) && !/^\/src\/[a-z0-9/-]+\.js$/.test(path)) { response.writeHead(404); response.end(); return; }
  try { response.setHeader('Content-Type', path.endsWith('.css') ? 'text/css' : 'text/javascript'); response.end(readFileSync(join(root, path))); }
  catch { response.writeHead(404); response.end(); }
});

try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  browser = spawn(process.env.STMQ_CHROME_BIN ?? '/opt/google/chrome/chrome', [
    '--headless', '--no-sandbox', '--disable-gpu', '--no-first-run', '--disable-background-networking',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${join(directory, 'chrome')}`, 'about:blank',
  ], { stdio: 'ignore' });
  let launchError, port;
  browser.on('error', error => { launchError = error; });
  for (let attempt = 0; attempt < 200 && !port; attempt++) {
    if (launchError) throw launchError;
    try { port = Number(readFileSync(join(directory, 'chrome', 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch {}
    if (!port) await pause(30);
  }
  assert(port, 'Disposable Chromium starts');
  const target = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' }).then(response => response.json());
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.id) { const task = pending.get(message.id); if (!task) return; pending.delete(message.id); clearTimeout(task.timer);
      message.error ? task.reject(new Error(JSON.stringify(message.error))) : task.resolve(message.result); }
    else if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence, timer = setTimeout(() => reject(new Error(`Timeout ${method}`)), 15000);
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const until = async expression => { for (let n = 0; n < 150; n++) { if (await evaluate(expression)) return; await pause(30); } throw new Error(`Timed out: ${expression}; ${JSON.stringify(errors)}`); };
  const keyPress = async (key, code = key, windowsVirtualKeyCode) => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode,
      ...(key === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {}) });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode });
  };
  const receiptFits = async (id, label) => {
    const layout = await evaluate(`(() => {
      const card = document.getElementById('${id}-device'), summary = card.querySelector('summary');
      const allowance = document.getElementById('${id}-allowance'), receipt = document.getElementById('${id}-control-message');
      const report = document.getElementById('${id}-session-report');
      const area = summary.getBoundingClientRect(), bounds = allowance.getBoundingClientRect(), message = receipt.getBoundingClientRect();
      const overlapping = [...summary.querySelectorAll('.charging-notice, .charging-control-message, .charging-session-report')]
        .filter(node => node.checkVisibility({ visibilityProperty: true })).filter(node => {
          const other = node.getBoundingClientRect();
          return bounds.left < other.right && bounds.right > other.left && bounds.top < other.bottom && bounds.bottom > other.top;
        }).map(node => node.className);
      return { visible: allowance.checkVisibility({ visibilityProperty: true }) && bounds.width > 0 && bounds.height > 0,
        inside: bounds.left >= area.left && bounds.right <= area.right && bounds.top >= area.top && bounds.bottom <= area.bottom,
        overlapping, feedbackBeforeReport: message.bottom <= report.getBoundingClientRect().top + 1,
        open: card.open, height: area.height };
    })()`);
    assert.equal(layout.visible, true, `${label}: allowance stays visible`);
    assert.equal(layout.inside, true, `${label}: allowance stays inside the card`);
    assert.deepEqual(layout.overlapping, [], `${label}: information, feedback and report never overlap the allowance`);
    assert.equal(layout.feedbackBeforeReport, true, `${label}: feedback stays above the report button`);
    assert.equal(layout.open, false, `${label}: receipt updates preserve the folded card`);
    return layout.height;
  };
  await send('Page.enable'); await send('Runtime.enable');
  await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
  await until('Boolean(globalThis.chargingFixture) && Boolean(document.getElementById("charger2-use-automatic"))');

  if (!process.argv.includes('--layout-only') && !process.argv.includes('--record-layout')) {
  for (const width of [320, 390, 1440]) for (const theme of ['dark', 'light']) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: false });
    await evaluate(`document.documentElement.dataset.theme = '${theme}'`);
    for (const state of ['target-reached', 'target-estimated', 'target-charging', 'target-fault', 'target-recorded']) {
      await evaluate(`chargingFixture.setCase('${state}'); document.querySelectorAll('.charging-device').forEach(card => card.open = true)`);
      for (const id of ['charger1', 'charger2']) {
        const result = await evaluate(`(() => ({
          notice: document.getElementById('${id}-notice').textContent,
          noticeHidden: document.getElementById('${id}-notice').hidden,
          activity: document.getElementById('${id}-event-value').textContent,
          completion: document.getElementById('${id}-completion').textContent,
          problem: document.getElementById('${id}-problem').textContent,
          noOverflow: document.documentElement.scrollWidth <= innerWidth
        }))()`);
        assert.equal(result.notice, state === 'target-estimated' ? 'Estimated target reached'
          : state === 'target-fault' ? 'Charger needs attention' : 'Target reached', `${id}: ${width}px ${theme} ${state}`);
        assert.equal(result.completion, state === 'target-estimated' ? 'Estimated reached' : 'Reached');
        if (state === 'target-charging') assert.match(result.activity, /Charging.*7.2 kW/);
        else if (state !== 'target-fault') assert.equal(result.activity, result.notice);
        assert.equal(result.noticeHidden, !['target-charging', 'target-fault'].includes(state),
          'Repeated notices disappear while distinct charging and fault messages remain');
        assert(result.noOverflow);
        await evaluate(`document.querySelector('#${id}-${result.noticeHidden ? 'event-value' : 'notice'} button').click()`);
        const detail = await evaluate("document.getElementById('status-detail-popover').textContent");
        assert.match(detail, state === 'target-fault' ? /reports a fault/ : /Energy measurements have gaps/);
        if (state === 'target-reached') assert.doesNotMatch(detail, /Waiting for it to restore|needs attention/);
        if (state === 'target-recorded') assert.match(detail, /Recorded master status.*live charger health is unavailable/);
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      }
    }
    for (const state of ['session-pause-pending', 'session-pause-confirmed', 'session-pause-unconfirmed']) {
      await evaluate(`chargingFixture.setCase('${state}'); document.querySelectorAll('.charging-device').forEach(card => card.open = true)`);
      for (const id of ['charger1', 'charger2']) {
        const layout = await evaluate(`(() => {
          const controls = document.getElementById('${id}-charging-controls'), row = document.getElementById('${id}-session-actions');
          const pause = document.getElementById('${id}-pause'), resume = document.getElementById('${id}-use-automatic');
          const p = pause.getBoundingClientRect(), r = resume.getBoundingClientRect(), area = row.getBoundingClientRect();
          return { pauseDisabled: pause.disabled, resumeVisible: resume.checkVisibility(), resumeDisabled: resume.disabled,
            sameHeight: Math.abs(p.height - r.height) < 1,
            aligned: Math.abs(p.top - r.top) < 1 || Math.abs(p.left - r.left) < 1 && p.bottom <= r.top,
            contained: p.left >= area.left && p.right <= area.right && (!resume.checkVisibility() || r.left >= area.left && r.right <= area.right),
            label: document.getElementById('${id}-notice').textContent, noOverflow: document.documentElement.scrollWidth <= innerWidth,
            summaryUnchanged: !document.getElementById('${id}-device-summary').contains(pause) };
        })()`);
        const expected = { 'session-pause-pending': 'Pause requested', 'session-pause-confirmed': 'Paused until unplugging', 'session-pause-unconfirmed': 'Pause requested' }[state];
        assert.equal(layout.label, expected); assert(layout.pauseDisabled && layout.contained && layout.noOverflow && layout.summaryUnchanged);
        assert.equal(layout.resumeVisible, state !== 'session-pause-unconfirmed');
        if (layout.resumeVisible) assert(layout.sameHeight && layout.aligned && !layout.resumeDisabled,
          `${width}px ${theme}: Pause and Use automatic remain evenly sized and aligned, wrapping without overflow`);
      }
      const clip = await evaluate(`(() => { const box = document.getElementById('charger1-charging-controls').getBoundingClientRect();
        return { x: 0, y: box.top + scrollY - 8, width: innerWidth, height: box.height + 16, scale: 1 }; })()`);
      const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip });
      writeFileSync(join(artifacts, `charging-${state}-controls-${width}-${theme}.png`), Buffer.from(shot.data, 'base64'));
    }
    await evaluate("chargingFixture.setCase('ordinary'); document.querySelectorAll('.charging-device').forEach(card => card.open = true)");
    for (const id of ['charger1', 'charger2']) for (const kind of ['time', 'priority']) {
      const dialogId = kind === 'time' ? 'charging-time-dialog' : 'charging-priority-dialog';
      const suffix = kind === 'time' ? 'setting-readyBy-choose' : 'shared-priority';
      const focusId = kind === 'time' ? 'charging-time-minute' : `charging-priority-${id}`;
      await evaluate(`(() => {
        document.getElementById('${id === 'charger1' ? 'charger2' : 'charger1'}-${suffix}').click();
        document.getElementById('${dialogId}').close();
        document.getElementById('${id}-${suffix}').click();
        const focused = document.getElementById('${focusId}');
        if ('${kind}' === 'time') focused.value = '17'; else focused.click();
        focused.focus();
      })()`);
      await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await evaluate(`document.getElementById('${dialogId}').open && document.activeElement.id === '${focusId}'`), true,
        `${width}px ${theme}: native quick reopen preserves ${id} ${kind} focus`);
      assert.equal(await evaluate(kind === 'time' ? "document.getElementById('charging-time-minute').value === '17'"
        : `document.getElementById('charging-priority-${id}').checked && !document.getElementById('charging-priority-save').disabled`), true,
      'The reopened draft survives the queued close event');
      await evaluate(`document.getElementById('${dialogId}').close(); new Promise(resolve => requestAnimationFrame(resolve))`);
    }
    await evaluate("chargingFixture.setCase('healthy-unplugged')");
    for (const id of ['charger1', 'charger2']) {
      assert.equal(await evaluate(`document.getElementById('${id}-notice').textContent`), 'Ready for the next connection');
      assert.equal(await evaluate(`document.getElementById('${id}-problem').hidden`), true);
      await evaluate(`document.querySelector('#${id}-event-value .status-detail-trigger').click()`);
      const explanation = await evaluate("document.getElementById('status-detail-popover').textContent");
      assert.match(explanation, /no vehicle.*plugged in/);
      assert.doesNotMatch(explanation, /\bdisconnected\b|Charger needs attention/);
      await keyPress('Escape', 'Escape', 27);
    }
    await evaluate("chargingFixture.setCase('ordinary'); document.querySelectorAll('.charging-device').forEach(card => card.open = false)");
    const originalHeights = await evaluate("[...document.querySelectorAll('.equipment-device-summary')].map(node => node.getBoundingClientRect().height)");
    assert.equal(await evaluate("document.querySelector('.charging-disclosure') === null"), true, 'The old bottom disclosure row is removed');
    for (const id of ['charger1', 'charger2']) {
      const marker = await evaluate(`(() => {
        const arrow = document.querySelector('#${id}-device .charging-expand'), title = document.getElementById('${id}-title').firstElementChild;
        const a = arrow.getBoundingClientRect(), t = title.getBoundingClientRect();
        return { glyph: getComputedStyle(arrow, '::before').content,
          besideTitle: a.left >= t.right - 1 && a.left - t.right <= 12 && a.top < t.bottom && a.bottom > t.top };
      })()`);
      assert.match(marker.glyph, /›/, `${width}px ${theme}: charger title uses the shared disclosure arrow`);
      assert.equal(marker.besideTitle, true, `${width}px ${theme}: arrow stays beside the charger title`);
      assert.equal(await evaluate(`document.querySelector('#${id}-session-report .charging-session-report-label').textContent`), 'Session report');
      assert.equal(await evaluate(`document.querySelector('#${id}-session-report .charging-session-report-open').textContent`), 'Open');
      await evaluate(`document.querySelector('#${id}-device .charging-expand').click()`);
      assert.equal(await evaluate(`document.getElementById('${id}-device').open`), true, 'Clicking the title arrow opens charging details');
      await evaluate(`document.getElementById('${id}-device-summary').focus()`);
      await keyPress(' ', 'Space', 32);
      assert.equal(await evaluate(`document.getElementById('${id}-device').open`), false, 'Space closes the charger disclosure');
      for (const expanded of [false, true]) {
        await evaluate(`document.getElementById('${id}-device').open = ${expanded};
          document.getElementById('${id}-session-report').focus()`);
        assert.equal(await evaluate('document.activeElement.id'), `${id}-session-report`, 'The report button receives keyboard focus');
        await keyPress('Enter', 'Enter', 13);
        await until("document.getElementById('charging-report-dialog').matches(':modal')");
        assert.equal(await evaluate(`document.getElementById('${id}-device').open`), expanded,
          'Session report opens a window without changing the card disclosure');
        assert.equal(await evaluate(`document.getElementById('${id}-session-report').getAttribute('aria-expanded')`), 'true');
        await keyPress('Escape', 'Escape', 27);
        await until(`!document.getElementById('charging-report-dialog').open
          && document.getElementById('${id}-session-report').getAttribute('aria-expanded') === 'false'
          && document.activeElement.id === '${id}-session-report'`);
      }
      await evaluate(`document.getElementById('${id}-device').open = false`);
    }
    for (const energy of [16.3, 116.3]) {
      await evaluate(`chargingFixture.setCase('ordinary'); chargingFixture.status.charging.chargers.forEach(item => {
        item.progress = {estimatedSoc: 55, hasEnergyEstimate: true, deliveredGridKwh: ${energy}, remainingGridKwh: ${energy}};
        item.sessionCost = {recordedGridKwh: ${energy}};
      }); chargingFixture.refresh()`);
      const energyLayout = await evaluate(`(() => [...document.querySelectorAll('.charging-device')].map(card => {
        const row = card.querySelector('.charging-fact-overview'), area = row.getBoundingClientRect();
        return {height: card.querySelector('summary').getBoundingClientRect().height,
          metrics: [...row.querySelectorAll('.charging-delivered > strong, .charging-remaining > strong')].map(metric => {
            const value = metric.firstElementChild, unit = metric.lastElementChild;
            const numeric = value.getBoundingClientRect(), suffix = unit.getBoundingClientRect(), cell = metric.getBoundingClientRect();
            return {text: metric.textContent, oneLine: value.getClientRects().length === 1 && unit.getClientRects().length === 1
              && numeric.top < suffix.bottom && suffix.top < numeric.bottom,
              inside: numeric.left >= cell.left - 1 && suffix.right <= cell.right + 1
                && numeric.left >= area.left && suffix.right <= area.right};
          })};
      }))()`);
      for (const [index, result] of energyLayout.entries()) {
        const context = `${width}px ${theme} ${energy} kWh charger${index + 1}`;
        assert.deepEqual(result.metrics.map(metric => metric.text), [`${energy} kWh`, `≈${energy} kWh`], context);
        assert(result.metrics.every(metric => metric.oneLine), `${context}: energy and unit remain on one line`);
        assert(result.metrics.every(metric => metric.inside), `${context}: complete energy fits its own column`);
        assert.equal(result.height, originalHeights[index], `${context}: estimated energy does not grow the charger card`);
      }
      if (energy === 16.3) {
        const shot = await send('Page.captureScreenshot', {format: 'png', captureBeyondViewport: true});
        writeFileSync(join(artifacts, `charging-energy-${width}-${theme}.png`), Buffer.from(shot.data, 'base64'));
      }
    }
    await evaluate("chargingFixture.setCase('ordinary')");
    for (const [mode, amps, expected, tone, palette] of [
      ['unrestricted', 16, '16 A Available', 'full', '--chart-indoor'],
      ['limited', 8, '8 A Available', 'limited', '--chart-outdoor'],
      ['limited', 0, '0 A Available', 'zero', '--error-text'],
      ['fallback', 12, '12 A Fallback', 'fallback', '--chart-learning'],
      ['fallback', 0, '0 A Fallback', 'fallback', '--chart-learning'],
      ['unknown', null, 'Allowance unknown', 'neutral', '--muted'],
      ['inactive', null, 'Inactive', 'neutral', '--muted'],
    ]) {
      await evaluate(`chargingFixture.status.charging.chargers.forEach(item => { item.allowance = {...item.allowance, mode: '${mode}', allowanceA: ${amps}}; }); chargingFixture.refresh()`);
      const layout = await evaluate(`(() => {
        const token = document.createElement('span'); token.style.color = 'var(${palette})'; document.body.append(token);
        const expectedColor = getComputedStyle(token).color; token.remove();
        return [...document.querySelectorAll('.charging-allowance')].map(node => {
          const button = node.querySelector('button'), bounds = node.getBoundingClientRect(), footer = node.closest('.charging-footer-status').getBoundingClientRect();
          return { text: node.textContent, tone: node.dataset.tone, color: getComputedStyle(node).color, expectedColor,
            fontSize: getComputedStyle(node).fontSize, nowrap: getComputedStyle(button).whiteSpace,
            inside: bounds.left >= footer.left && bounds.right <= footer.right + 1, rightAligned: Math.abs(bounds.right - footer.right) < 1,
            height: node.closest('summary').getBoundingClientRect().height };
        });
      })()`);
      for (const [index, result] of layout.entries()) {
        const context = `${width}px ${theme} ${mode} charger${index + 1}`;
        assert.equal(result.text, expected, context); assert.equal(result.tone, tone, context);
        assert.equal(result.color, result.expectedColor, `${context}: source state color`);
        assert.equal(result.fontSize, '11px', `${context}: small footer text`);
        assert.equal(result.nowrap, 'nowrap', `${context}: allowance never wraps`);
        assert(result.inside && result.rightAligned, `${context}: allowance occupies the right footer slot`);
        assert.equal(result.height, originalHeights[index], `${context}: changing allowance does not grow the card`);
      }
    }
    await evaluate(`chargingFixture.setCase('ordinary'); chargingFixture.status.charging.chargers[1].allowance = { mode: 'fallback', allowanceA: 12, maximumCurrentA: 16, source: 'st-mq-load-balancing' };
      chargingFixture.status.charging.chargers[1].limiter = { mode: 'fallback', loadAllowanceA: 12, allowanceA: 9, appliedCurrentA: 8, applicationStatus: 'confirmed', reason: 'native-current-limit' }; chargingFixture.refresh()`);
    for (const id of ['charger1', 'charger2']) {
      await evaluate(`document.querySelector('#${id}-allowance button').scrollIntoView({block:'center'}); document.querySelector('#${id}-allowance button').focus(); document.querySelector('#${id}-allowance button').click()`);
      const detail = await evaluate("document.getElementById('status-detail-popover').textContent");
      if (id === 'charger1') assert.match(detail, /Reported Equalizer allowance: 23 A per phase/);
      else { assert.match(detail, /Effective allowance: 9 A/); assert.match(detail, /Charger setting: 8 A confirmed/); }
      assert.equal(await evaluate(`document.getElementById('${id}-device').open`), false, 'Allowance inspection keeps Details closed');
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      assert.equal(await evaluate(`document.activeElement === document.querySelector('#${id}-allowance button')`), true, 'Dismissing details restores allowance focus');
    }
    assert.equal(await evaluate("document.querySelectorAll('.charging-limiter').length"), 0, 'No prominent limiter badge remains');
    const compactShot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    writeFileSync(join(artifacts, `charging-allowances-${width}-${theme}.png`), Buffer.from(compactShot.data, 'base64'));
    for (const id of ['charger1', 'charger2']) for (const fail of [false, true]) {
      await evaluate(`chargingFixture.setCase('ordinary'); chargingFixture.hold = true;
        chargingFixture.error = ${fail ? JSON.stringify('The charger did not confirm the latest preference. Review its current connection before trying again.') : 'null'};
        document.getElementById('${id}-device').open = true;
        document.getElementById('${id}-enabled').click();
        document.getElementById('${id}-device').open = false`);
      await until('Boolean(chargingFixture.finish)');
      for (const phase of ['pending', fail ? 'failed' : 'saved']) {
        if (phase !== 'pending') {
          await evaluate('chargingFixture.hold = false; chargingFixture.finish(); chargingFixture.finish = null');
          await until(`!document.getElementById('${id}-enabled').disabled`);
        }
        const label = `${width}px ${theme} ${id} ${phase}`;
        assert.equal(await receiptFits(id, label), originalHeights[id === 'charger1' ? 0 : 1], `${label}: compact feedback preserves the card height`);
        assert.match(await evaluate(`document.getElementById('${id}-control-message').textContent`),
          phase === 'pending' ? /saving/i : fail ? /action failed/i : /preference saved/i);
      }
      await evaluate('chargingFixture.status.now += 24 * 3600_000; chargingFixture.refresh()');
      assert.equal(await evaluate(`document.getElementById('${id}-control-message').textContent`), '', 'Success and failure receipts expire after 24 hours');
      await receiptFits(id, `${width}px ${theme} ${id} expired receipt`);
    }
    for (const state of ['ordinary', 'backend-readings', 'idle-current', 'schedule-overview', 'schedule-gaps', 'schedule-outage', 'schedule-recorded', 'missing-vehicle-feed', 'approval-pending', 'confirmed-pause', 'long', 'manual-stop', 'manual-start', 'manual-window', 'identify-native-schedule', 'identify-offline', 'identify-unknown', 'remaining-cost', 'pending', 'blocked', 'handover-timeout', 'handover-cancelled', 'handover-protocol', 'unavailable', 'estimate', 'vehicle-reference', 'readonly', 'disconnected', 'unknown-connection', 'missing-token', 'monitoring', 'uncertain', 'startup-stop', 'unavailable-startup-stop']) {
      await evaluate(`chargingFixture.setCase('${state}'); document.querySelectorAll('.charging-device').forEach(card => card.open = true)`);
      if (state === 'schedule-gaps') for (const id of ['charger1', 'charger2']) {
        assert.equal(await evaluate(`document.getElementById('${id}-sources').textContent`), 'Energy gaps');
        assert.equal(await evaluate(`document.getElementById('${id}-energy-label').textContent`), 'Remaining');
      }
      const layout = await evaluate(`(() => {
        const cards = [...document.querySelectorAll('.charging-device')];
        return { overflow: document.documentElement.scrollWidth > innerWidth, cards: cards.map(card => {
          const summary = card.querySelector('summary'), box = summary.getBoundingClientRect();
          const nodes = [...card.querySelectorAll('*')].filter(node => node.checkVisibility() && [...node.childNodes].some(child => child.nodeType === Node.TEXT_NODE && child.textContent.trim()));
          const clipped = nodes.filter(node => { const style = getComputedStyle(node); return style.textOverflow === 'ellipsis' || !['none', '0'].includes(style.webkitLineClamp) || node.scrollWidth > node.clientWidth + 1 && ['hidden', 'clip'].includes(style.overflowX); }).map(node => node.id || node.className);
          const outside = [...summary.children].filter(node => node.checkVisibility() && node.getBoundingClientRect().bottom > box.bottom + 1).map(node => node.id || node.className);
          const action = card.querySelector('.charging-use-automatic'), save = card.querySelector('button[type="submit"]');
          const help = document.getElementById(card.id.replace('-device', '-takeover-help'));
          const event = card.querySelector('.charging-event-value').textContent;
          const fields = [...card.querySelectorAll('.charging-fields input')].filter(input => input.checkVisibility());
          const fieldsOutside = fields.filter(input => { const bounds = input.getBoundingClientRect(), area = input.closest('.charging-fields').getBoundingClientRect();
            return bounds.left < area.left - 1 || bounds.right > area.right + 1; }).map(input => input.id);
          return { id: card.id, clipped, outside, fieldsOutside, event,
            action: { label: action.textContent, disabled: action.disabled, visible: action.checkVisibility(), helpVisible: help.checkVisibility(),
              inSummary: summary.contains(action), usesStandardSize: getComputedStyle(action).fontSize === getComputedStyle(save).fontSize && getComputedStyle(action).minHeight === getComputedStyle(save).minHeight,
              parent: action.parentElement.id.replace(/^charger[12]/, 'charger') } };
        }) };
      })()`);
      assert.equal(layout.overflow, false, `${width}px ${theme} ${state}: no horizontal overflow`);
      for (const card of layout.cards) {
        const context = `${width}px ${theme} ${state} ${card.id}`;
        assert.deepEqual(card.clipped, [], `${context}: readable text`);
        assert.deepEqual(card.outside, [], `${context}: summary grows around text`);
        assert.deepEqual(card.fieldsOutside, [], `${context}: session inputs stay within their field columns`);
        assert(!/[.!?]$/.test(card.event.trim()), `${context}: compact status uses a fragment without terminal punctuation`);
      }
      assert.deepEqual(layout.cards[0].action, layout.cards[1].action, 'Both providers render the same action and capability state');
      assert.equal(layout.cards[0].action.label, 'Use automatic');
      if (state.startsWith('identify-') || state === 'manual-stop') for (const id of ['charger1', 'charger2']) {
        const identification = await evaluate(`(() => {
          const button = document.getElementById('${id}-identify');
          return { disabled: button.disabled, title: button.title,
            status: document.getElementById('${id}-identification-status').textContent };
        })()`);
        const expected = state === 'identify-offline' ? /charger is offline.*live connection/
          : state === 'identify-native-schedule' && id === 'charger2' ? /charger’s own schedule blocks.*Charging controls/
            : state === 'identify-unknown' ? /prerequisites are unavailable.*charger and vehicle connection status/
              : /Another charger instruction has priority.*Charging controls/;
        assert.equal(identification.disabled, true, `${width}px ${theme}: unavailable identification stays disabled`);
        assert.match(identification.status, expected, `${width}px ${theme}: current identification blocker is visible`);
        assert.match(identification.title, expected, 'The disabled action gives the same underlying cause');
        assert.doesNotMatch(identification.status, /unknown-fixture-reason/, 'Unknown blockers retain a safe readable fallback');
      }
      if (state === 'remaining-cost') for (const [id, expected] of [['charger1', '€2.40'], ['charger2', '€0.00']]) {
        assert.equal(await evaluate(`document.getElementById('${id}-cost-label').textContent`), 'Est. remaining');
        assert.equal(await evaluate(`document.getElementById('${id}-cost').textContent`), expected,
          'Remaining cost stays separate from the unavailable session total, including after reaching the target');
        await evaluate(`document.querySelector('#${id}-cost-label button').click()`);
        const detail = await evaluate("document.getElementById('status-detail-popover').textContent");
        assert.match(detail, /Estimated remaining charging cost/);
        assert.match(detail, /total cost since plugging in is unavailable/);
        assert.doesNotMatch(detail, /Estimated total charging cost/);
        assert.equal(await evaluate("document.getElementById('status-detail-popover').scrollWidth <= document.getElementById('status-detail-popover').clientWidth + 1"), true,
          'The remaining-cost explanation fits the compact popup');
        await keyPress('Escape', 'Escape', 27);
      }
      if (state === 'backend-readings') {
        for (const id of ['charger1', 'charger2']) {
          const readings = await evaluate(`document.getElementById('${id}-readings').textContent`);
          assert.match(readings, /Drawing now6 A per phase/);
          assert.match(readings, /Charging limit16 A per phase/);
          assert.doesNotMatch(readings, /EVSE readiness|Controller loss|Identification current|firmware|commissioning/i,
            'Session readings contain operational evidence; installation facts belong in Data & settings');
          assert.equal(await evaluate(`document.getElementById('${id}-setup-link').getAttribute('href')`), `#charging-setup-${id}-details`);
        }
        assert.match(await evaluate("document.getElementById('charger1-readings').textContent"), /Reported allowance12 A per phase/,
          'Easee keeps its native Equalizer allowance');
        assert.doesNotMatch(await evaluate("document.getElementById('charger2-readings').textContent"), /Selected charging current/,
          'The selected-current row is removed even without limiter confirmation');
        assert.match(await evaluate("document.getElementById('charger2-readings').textContent"), /Charger setting10 A reported/,
          'Independent native readback remains visible without claiming controller confirmation');
      }
      if (state === 'idle-current') {
        const rows = await evaluate(`(() => {
          const labels = [...document.querySelectorAll('#charger2-readings dt')];
          return labels.map(node => ({ label: node.textContent, value: node.nextElementSibling.textContent,
            labelLines: node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight),
            valueLines: node.nextElementSibling.getBoundingClientRect().height / parseFloat(getComputedStyle(node.nextElementSibling).lineHeight) }));
        })()`);
        assert.deepEqual(rows.map(({ label, value }) => [label, value]), [
          ['Load balancing', '12 A · Fallback'], ['Charger setting', '12 A confirmed'], ['Charging limit', '16 A per phase'],
        ]);
        assert(rows.every(row => row.labelLines < 1.1 && row.valueLines < 1.1), `${width}px ${theme}: idle current rows stay on one line`);
      }
      if (state.startsWith('schedule-')) for (const id of ['charger1', 'charger2']) {
        const structure = await evaluate(`(() => {
          const session = document.getElementById('${id}-schedule-readings');
          const headings = [...session.querySelectorAll('h5, h6')].filter(node => node.checkVisibility());
          const x = headings[0].getBoundingClientRect().left;
          return { headings: headings.map(node => node.textContent),
            aligned: headings.every(node => Math.abs(node.getBoundingClientRect().left - x) < 1),
            text: session.innerText, notes: document.getElementById('${id}-vehicle-notes').innerText,
            noteSize: session.querySelector('.charging-vehicle-notes > p') && getComputedStyle(session.querySelector('.charging-vehicle-notes > p')).fontSize,
            readingSize: getComputedStyle(document.getElementById('${id}-vehicle-readings')).fontSize,
            clocks: (session.innerText.match(/Measured 2 Oct, 14:00/g) || []).length };
        })()`);
        assert.deepEqual(structure.headings, ['Schedule & readings', 'Charging plan', 'Current & limits', 'Charge reference']);
        assert(structure.aligned, `${width}px ${theme}: session groups share the same left edge`);
        assert.equal(structure.clocks, 1, 'The original vehicle timestamp appears only beside its reading');
        assert.doesNotMatch(structure.text, /Connection delivered|Charge measured/);
        if (structure.noteSize) assert.equal(structure.noteSize, structure.readingSize, 'Vehicle notes use the same compact text size as their readings');
        if (id === 'charger2') assert.doesNotMatch(structure.text, /Selected charging current/, 'Confirmed setting replaces the duplicate current row');
        if (state === 'schedule-outage') {
          assert.match(structure.notes, /Vehicle readings are unavailable.*Edit Current charge/);
          assert.doesNotMatch(structure.notes, /Vehicle feed:/, 'One coherent note explains the retained outage estimate');
        }
        if (state === 'schedule-recorded') {
          assert.match(structure.notes, /Recorded vehicle snapshot/);
          assert.doesNotMatch(structure.notes, /unavailable|Edit Current charge/);
        }
      }
      if (state === 'vehicle-reference') {
        for (const [id, expected] of [['charger1', ['79 % · BMW CarData', 'Measured 2 Oct, 14:59']],
          ['charger2', ['100 % · TeslaMate', 'Received 2 Oct, 15:00']]]) {
          const reference = await evaluate(`(() => {
            const label = [...document.querySelectorAll('#${id}-vehicle-readings dt')].find(node => node.textContent === 'Last reported battery level');
            const value = label.nextElementSibling, lines = [...value.querySelectorAll('.charging-reading-line')];
            const boxes = lines.map(node => node.getBoundingClientRect()), bounds = value.getBoundingClientRect();
            return { lines: lines.map(node => node.textContent), separateLines: boxes[0].bottom <= boxes[1].top + 1,
              fits: boxes.every(box => box.left >= bounds.left - 1 && box.right <= bounds.right + 1) };
          })()`);
          assert.deepEqual(reference.lines, expected, `${width}px ${theme}: source and clock retain their distinct meanings`);
          assert.equal(reference.separateLines && reference.fits, true, 'Battery source and timestamp fit on separate lines');
          await evaluate(`[...document.querySelectorAll('#${id}-vehicle-readings dt')].find(node => node.textContent === 'Last reported battery level').querySelector('button').click()`);
          const detail = await evaluate("document.getElementById('status-detail-popover').textContent");
          assert.match(detail, id === 'charger1' ? /Charge measured 2 Oct 2026, 14:59/ : /Charge received 2 Oct 2026, 15:00 · measurement time unavailable/);
          await keyPress('Escape', 'Escape', 27);
        }
      }
      if (state === 'readonly') for (const id of ['charger1', 'charger2']) {
        assert.equal(await evaluate(`document.getElementById('${id}-enabled').disabled && document.getElementById('${id}-charge-now').disabled`), true,
          'Read-only cards preserve control restrictions');
        assert.equal(await evaluate(`document.getElementById('${id}-setup-link').checkVisibility()`), true,
          'Read-only users can still inspect setup information');
      }
      if (['missing-vehicle-feed', 'approval-pending'].includes(state)) {
        for (const id of ['charger1', 'charger2']) {
          assert.match(await evaluate(`document.getElementById('${id}-vehicle').textContent`), /Identification pending/);
          assert.match(await evaluate(`document.getElementById('${id}-periods').textContent`), /Period 1/);
        }
        if (state === 'approval-pending') {
          assert.equal(await evaluate("document.getElementById('charger1-event-label').textContent"), 'Start pending approval');
          assert.equal(layout.cards[0].event, 'Tomorrow 01:00');
          assert.equal(await evaluate("document.querySelector('#charger1-event-label').getBoundingClientRect().height <= 16 && document.querySelector('#charger1-event-value').getBoundingClientRect().height <= 18"), true, 'Pending approval fits two intentional lines');
          assert.deepEqual(await evaluate("[...document.querySelectorAll('.equipment-device-summary')].map(node => node.getBoundingClientRect().height)"), originalHeights, 'Pending approval does not grow the charger cards');
        }
        else assert.equal(await evaluate(`document.getElementById('charger1-event-label').textContent`), 'Starts');
        assert.equal(await evaluate(`document.getElementById('charger2-event-label').textContent`), 'Starts');
      }
      if (state === 'confirmed-pause') for (const id of ['charger1', 'charger2']) {
        assert.equal(await evaluate(`document.getElementById('${id}-state').textContent`), 'Controlled');
        assert.equal(await evaluate(`document.getElementById('${id}-event-label').textContent`), 'Paused between periods');
        assert.match(await evaluate(`document.getElementById('${id}-event-value').textContent`), /^Resumes /);
        assert.equal(await evaluate(`document.getElementById('${id}-completion').textContent`), '17:00');
      }
      const actionVisible = ['long', 'manual-stop', 'manual-start', 'manual-window', 'startup-stop'].includes(state);
      assert.equal(layout.cards[0].action.visible, actionVisible, `${state}: takeover is offered only for a replaceable external instruction`);
      if (actionVisible) assert.equal(layout.cards[0].action.helpVisible, true, `${state}: the available action has an explanation`);
      if (['ordinary', 'estimate', 'vehicle-reference', 'disconnected', 'unknown-connection', 'monitoring', 'uncertain'].includes(state))
        assert.equal(layout.cards[0].action.helpVisible, false, `${state}: unrelated takeover guidance stays hidden`);
      assert.equal(layout.cards[0].action.inSummary, false, 'Use automatic belongs with Charging controls');
      if (actionVisible) {
        assert.equal(layout.cards[0].action.disabled, false);
        assert.equal(layout.cards[0].action.usesStandardSize, true, 'Use automatic keeps the standard secondary-button size');
      }
      if (state.startsWith('handover-')) {
        const expectedCause = { 'handover-timeout': /command timeout/, 'handover-cancelled': /command was cancelled/,
          'handover-protocol': /protocol error/ }[state];
        for (const id of ['charger1', 'charger2']) {
          assert.equal(await evaluate(`document.getElementById('${id}-problem').checkVisibility()`), true);
          const problem = await evaluate(`document.getElementById('${id}-problem').textContent`);
          assert.match(problem, /could not confirm the planned charging pause/, 'The failed handover step is visible');
          assert.match(problem, expectedCause, 'The underlying failure remains distinguishable');
          assert.doesNotMatch(problem, /ocpp-request-/, 'Ordinary UI uses readable causes');
        }
      }
      if (state === 'startup-stop' || state === 'unavailable-startup-stop') {
        for (const id of ['charger1', 'charger2']) {
          assert.equal(await evaluate(`document.getElementById('${id}-problem').checkVisibility()`), true, 'A pre-existing stop remains explained independently of takeover availability');
          assert.match(await evaluate(`document.getElementById('${id}-problem').textContent`), /stop instruction is preventing automatic scheduling/);
          if (state === 'unavailable-startup-stop') assert.match(await evaluate(`document.getElementById('${id}-takeover-help').textContent`), /Fresh charger readings are unavailable/);
        }
      }
      if (state === 'long') {
        for (const id of ['charger1', 'charger2']) {
          await evaluate(`document.querySelector('#${id}-event-value button').click()`);
          assert.equal(await evaluate("document.getElementById('status-detail-popover').textContent.includes(chargingFixture.longText)"), true, 'The popup preserves the full original explanation');
          assert.equal(await evaluate("document.getElementById('status-detail-popover').scrollWidth <= document.getElementById('status-detail-popover').clientWidth + 1"), true, 'Long words wrap inside the popup');
          await evaluate("document.querySelector('.status-detail-close').click()");
        }
      }
      if (['disconnected', 'unknown-connection'].includes(state)) {
        await evaluate("document.querySelectorAll('.charging-device').forEach(card => card.open = false)");
        for (const id of ['charger1', 'charger2']) {
          for (const [field, expected] of [['soc', '20 %'], ['minimum', '80 %'], ['completion', '74 kWh'], ['deadline', '06:00']]) {
            assert.equal(await evaluate(`document.getElementById('${id}-${field}').checkVisibility()`), true, 'Configured defaults are visible without unfolding');
            assert.equal(await evaluate(`document.getElementById('${id}-${field}').textContent`), expected);
          }
          assert.equal(await evaluate(`document.getElementById('${id}-sources').textContent`), 'Configured defaults');
          assert.equal(await evaluate(`document.getElementById('${id}-charge-now').disabled`), true);
          assert.equal(await evaluate(`document.getElementById('${id}-energy').textContent`), '—');
        }
      }
      if (['ordinary', 'backend-readings', 'idle-current', 'schedule-overview', 'schedule-outage', 'schedule-recorded', 'approval-pending', 'long', 'manual-stop', 'identify-native-schedule', 'identify-offline', 'identify-unknown', 'remaining-cost', 'estimate', 'vehicle-reference', 'uncertain', 'startup-stop', 'unavailable-startup-stop', 'handover-timeout', 'unknown-connection'].includes(state)) {
        const metrics = await send('Page.getLayoutMetrics');
        const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true,
          clip: { x: 0, y: 0, width, height: Math.min(metrics.cssContentSize.height, 12000), scale: 1 } });
        writeFileSync(join(artifacts, `charging-${state}-${width}-${theme}.png`), Buffer.from(shot.data, 'base64'));
        if (state === 'estimate' || state === 'manual-stop' || state === 'idle-current' || state === 'remaining-cost' || state.startsWith('schedule-') || state.startsWith('identify-')) {
          const clip = await evaluate(`(() => {
            const node = ${state.startsWith('identify-') ? "document.getElementById('charger2-identification')" : state === 'remaining-cost' ? "document.getElementById('charger1-cost').parentElement.parentElement" : state === 'idle-current' || state.startsWith('schedule-') ? "document.getElementById('charger2-schedule-readings')" : state === 'estimate' ? "document.getElementById('charger1-session-settings')" : "document.getElementById('charger1-use-automatic').parentElement"};
            const bounds = node.getBoundingClientRect();
            return { x: bounds.left + scrollX, y: bounds.top + scrollY, width: bounds.width, height: bounds.height, scale: 1 };
          })()`);
          const detail = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip });
          writeFileSync(join(artifacts, `charging-${state}-detail-${width}-${theme}.png`), Buffer.from(detail.data, 'base64'));
        }
      }
    }
  }
  for (const id of ['charger1', 'charger2']) {
    await evaluate(`chargingFixture.setCase('ordinary'); chargingFixture.writes = []; chargingFixture.hold = true;
      document.getElementById('${id}-device').open = true; document.getElementById('${id}-pause').focus()`);
    await keyPress('Enter', 'Enter', 13); await until('Boolean(chargingFixture.finish)');
    assert.equal(await evaluate(`document.getElementById('${id}-pause').disabled && document.getElementById('${id}-charge-now').disabled`), true);
    assert.deepEqual(await evaluate('chargingFixture.writes[0]'), [`/api/charging/chargers/${id}/pause`, {
      association: `fixture:${id}`, sessionId: `session:${id}`, revision: 7 }]);
    await evaluate('chargingFixture.hold = false; chargingFixture.finish(); chargingFixture.finish = null');
    await until(`document.getElementById('${id}-notice').textContent === 'Pause requested'`);
    await evaluate(`(() => { const paused = chargingFixture.status.charging.chargers.find(item => item.id === '${id}');
      paused.control.phase = 'paused'; paused.control.sessionPause.confirmed = true; chargingFixture.refresh(); })()`);
    assert.equal(await evaluate(`document.getElementById('${id}-notice').textContent`), 'Paused until unplugging');
    assert.equal(await evaluate(`document.getElementById('${id}-pause-message').textContent`), 'Pause confirmed for this connection.');
    await evaluate(`document.getElementById('${id}-use-automatic').click()`);
    await until('chargingFixture.writes.length === 2');
    assert.deepEqual(await evaluate('chargingFixture.writes[1]'), [`/api/charging/chargers/${id}/use-automatic`, {
      association: `fixture:${id}`, sessionId: `session:${id}`, revision: 8, controlRevision: 4 }]);
    await until(`document.getElementById('${id}-takeover-message').textContent.includes('Automatic scheduling selected')`);
    assert.equal(await evaluate(`document.getElementById('${id}-pause-message').textContent`), '',
      'Returning to Automatic clears the superseded Pause receipt');
    await evaluate(`chargingFixture.setCase('charge-now-only'); chargingFixture.writes = []; chargingFixture.hold = true;
      document.getElementById('${id}-device').open = true;
      document.getElementById('${id}-charge-now').scrollIntoView({block:'center'})`);
    assert.equal(await evaluate(`document.getElementById('${id}-enabled').getAttribute('aria-checked')`), 'false');
    assert.equal(await evaluate(`document.getElementById('${id}-charge-now').getAttribute('aria-pressed')`), 'true');
    const point = await evaluate(`(() => { const bounds = document.getElementById('${id}-charge-now').getBoundingClientRect();
      return { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 }; })()`);
    for (const type of ['mousePressed', 'mouseReleased'])
      await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    await until('Boolean(chargingFixture.finish)');
    assert.deepEqual(await evaluate('chargingFixture.writes'), [[`/api/charging/chargers/${id}/resume`,
      { association: `fixture:${id}`, sessionId: `session:${id}`, revision: 7 }]], 'Charge now OFF sends one scoped atomic resume');
    assert.equal(await evaluate(`document.getElementById('${id}-enabled').disabled && document.getElementById('${id}-charge-now').disabled`), true,
      'Both controls are locked for the single pending action');
    assert.equal(await evaluate(`document.getElementById('${id}-enabled').getAttribute('aria-checked')`), 'false');
    assert.equal(await evaluate(`document.getElementById('${id}-charge-now').getAttribute('aria-pressed')`), 'true');
    await evaluate(`document.getElementById('${id}-charge-now').click(); document.getElementById('${id}-enabled').click()`);
    assert.equal(await evaluate('chargingFixture.writes.length'), 1, 'Repeated clicks cannot start a second mutation');
    await evaluate('chargingFixture.hold = false; chargingFixture.finish(); chargingFixture.finish = null');
    await until(`!document.getElementById('${id}-charge-now').disabled`);
    assert.equal(await evaluate(`document.getElementById('${id}-enabled').getAttribute('aria-checked')`), 'true');
    assert.equal(await evaluate(`document.getElementById('${id}-charge-now').getAttribute('aria-pressed')`), 'false');
    assert.equal(await evaluate('chargingFixture.writes.length'), 1, 'The response needs no follow-up preference or takeover request');
    assert.deepEqual(await evaluate(`(() => { const item = chargingFixture.status.charging.chargers.find(item => item.id === '${id}');
      return { controlRevision: item.controls.revision, requestRevision: item.request.revision }; })()`),
    { controlRevision: 5, requestRevision: 8 }, 'The atomic response advances each changed scope');
    const resumeShot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    writeFileSync(join(artifacts, `charging-atomic-resume-${id}.png`), Buffer.from(resumeShot.data, 'base64'));
    await evaluate(`chargingFixture.setCase('manual-stop'); chargingFixture.writes = []; document.getElementById('${id}-enabled').click()`);
    await until('chargingFixture.writes.length === 1');
    assert.equal(await evaluate(`document.getElementById('${id}-allowance').checkVisibility({ visibilityProperty: true })`), true, 'The allowance remains visible beside a saved preference');
    assert.equal(await evaluate(`document.getElementById('${id}-control-message').textContent`), 'Preference saved');
    await evaluate(`chargingFixture.status.now += 24 * 3600_000; chargingFixture.refresh()`);
    assert.equal(await evaluate(`document.getElementById('${id}-control-message').textContent`), '', 'Receipt expires after its unchanged 24-hour lifetime');
    assert.equal(await evaluate(`document.getElementById('${id}-allowance').checkVisibility({ visibilityProperty: true })`), true, 'Allowance remains visible after receipt expiry');
    await evaluate(`chargingFixture.status.now -= 24 * 3600_000; chargingFixture.refresh()`);
    assert.equal((await evaluate('chargingFixture.writes[0]'))[0], `/api/charging/chargers/${id}/control`, 'The preference switch does not take over');
    await evaluate(`chargingFixture.hold = true; document.getElementById('${id}-use-automatic').click()`);
    await until('Boolean(chargingFixture.finish)');
    assert.equal(await evaluate(`document.getElementById('${id}-use-automatic').disabled`), true);
    assert.equal(await evaluate(`document.getElementById('${id}-use-automatic').checkVisibility()`), true, 'The in-flight action remains visible');
    const action = await evaluate('chargingFixture.writes[1]');
    assert.equal(action[0], `/api/charging/chargers/${id}/use-automatic`);
    assert.deepEqual(action[1], { association: `fixture:${id}`, sessionId: `session:${id}`, revision: 7, controlRevision: 5, takeoverToken: `native:${id}` });
    await evaluate('chargingFixture.hold = false; chargingFixture.finish(); chargingFixture.finish = null');
    await until(`!document.getElementById('${id}-use-automatic').checkVisibility()`);
    assert.equal(await evaluate(`document.getElementById('${id}-enabled').getAttribute('aria-checked')`), 'true');
    assert.equal(await evaluate(`document.getElementById('${id}-takeover-message').checkVisibility()`), true, 'The action receipt stays visible after its button is hidden');
    assert.match(await evaluate(`document.getElementById('${id}-takeover-message').textContent`), /confirm/i);
    await evaluate(`chargingFixture.setCase('manual-stop'); chargingFixture.error = 'The charger changed after this view was loaded. Review its latest state before trying again.'; document.getElementById('${id}-use-automatic').click()`);
    await until(`document.getElementById('${id}-takeover-message').classList.contains('form-error')`);
    assert.match(await evaluate(`document.getElementById('${id}-takeover-message').textContent`), /charger changed.*latest state/);
  }
  }
  await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/dashboard` });
  await until('Boolean(globalThis.chargingFixture) && Boolean(document.getElementById("charger2-use-automatic"))');
  const dashboardGeometry = [];
  for (const width of [320, 390, 1280, 1440, 1920]) for (const theme of ['dark', 'light']) for (const role of ['admin', 'family']) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: false });
    await evaluate(`document.documentElement.dataset.theme = '${theme}'; document.body.dataset.accessRole = '${role}'`);
    for (const [soc, energy] of [[56, 0], [56, 16.3], [100, 116.3]]) {
      await evaluate(`chargingFixture.setCase('schedule-overview'); chargingFixture.status.charging.chargers.forEach(item => {
        item.progress.estimatedSoc = ${soc}; item.progress.deliveredGridKwh = ${energy}; item.progress.remainingGridKwh = ${energy};
        item.sessionCost.recordedGridKwh = ${energy};
      }); chargingFixture.refresh(); document.querySelectorAll('.charging-device').forEach(card => card.open = false)`);
      const geometry = `(() => {
        const box = node => { const b = node.getBoundingClientRect(); return { width: b.width, height: b.height }; };
        return { garage: box(document.getElementById('garage-control')), home: box(document.getElementById('home-control')),
          cards: [...document.querySelectorAll('.charging-device')].map(card => ({ summary: box(card.querySelector('summary')),
            charge: box(card.querySelector('.charging-overview')), energy: box(card.querySelector('.charging-fact-overview')) })),
          overflow: document.documentElement.scrollWidth > innerWidth };
      })()`;
      const original = await evaluate(geometry);
      await evaluate(`chargingFixture.status.charging.chargers.forEach(item => { item.progress.basis = { energyCoverageIncomplete: true }; }); chargingFixture.refresh()`);
      const incomplete = await evaluate(geometry);
      dashboardGeometry.push({ width, theme, role, soc, energy, original, incomplete });
      if (!process.argv.includes('--record-layout')) {
        assert.deepEqual(incomplete, original, `${width}px ${theme} ${role} ${soc}%: gap warning preserves complete charger, Garage and Home geometry`);
        assert.equal(incomplete.overflow, false, `${width}px ${theme}: dashboard has no horizontal overflow`);
        for (const id of ['charger1', 'charger2']) {
          assert.equal(await evaluate(`document.getElementById('${id}-sources').textContent`), 'Energy gaps');
          assert.equal(await evaluate(`document.getElementById('${id}-energy-label').textContent`), energy > 0 ? 'Remaining' : 'To target');
          await evaluate(`document.querySelector('#${id}-charge-label button').click()`);
          const chargeDetail = await evaluate("document.getElementById('status-detail-popover').textContent");
          assert.match(chargeDetail, /Energy coverage is incomplete/);
          assert.match(chargeDetail, /cannot establish a missed target/);
          if (soc === 100) assert.doesNotMatch(chargeDetail, /Charge may be higher/);
          await keyPress('Escape', 'Escape', 27);
          await evaluate(`document.querySelector('#${id}-energy-label button').click()`);
          assert.match(await evaluate("document.getElementById('status-detail-popover').textContent"), /Energy coverage is incomplete/);
          await keyPress('Escape', 'Escape', 27);
          assert.equal(await evaluate(`document.getElementById('${id}-device').open`), false, 'Inspecting gap details preserves the folded card');
        }
      }
      if (role === 'admin' && soc === 56 && energy === 16.3) {
        const clip = await evaluate(`(() => { const b = document.getElementById('garage-control').getBoundingClientRect();
          return { x: b.left + scrollX, y: b.top + scrollY, width: b.width, height: b.height, scale: 1 }; })()`);
        const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip });
        writeFileSync(join(artifacts, `dashboard-garage-gaps-${width}-${theme}.png`), Buffer.from(shot.data, 'base64'));
      }
    }
  }
  writeFileSync(join(artifacts, 'dashboard-geometry.json'), JSON.stringify(dashboardGeometry, null, 2));
  console.log(`${process.argv.includes('--record-layout') ? 'Recorded dashboard gap geometry' : 'Dashboard gap geometry checks passed'}: ${dashboardGeometry.length} cases at 320/390/1280/1440/1920px, both themes/admin-family. Artifacts: ${artifacts}`);
  assert.deepEqual(errors, []);
  if (!process.argv.includes('--layout-only') && !process.argv.includes('--record-layout')) console.log(`Charging controls browser checks passed: balanced Pause and Use automatic at all widths, keyboard pause and scoped resume, pending/confirmed/unconfirmed session pause, atomic scoped Charge now OFF enables Automatic with one request, title disclosures, independent report dialogs, conditional shared controls, explicit takeover fencing, visible allowances beside pending/errors and retained 24-hour receipts, shared allowance colors and details, two-line approval status, expanded session settings, shared readings with capability differences, setup links without installation rows, read-only inspection, consistent compact statuses, readable long states and popups at 320/390/1440px in both themes. Screenshots: ${artifacts}`);
} finally {
  socket?.close(); for (const task of pending.values()) clearTimeout(task.timer);
  if (browser && browser.exitCode === null) { browser.kill(); await new Promise(resolve => browser.once('exit', resolve)); }
  await new Promise(resolve => server.close(resolve));
  rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}
