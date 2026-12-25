import WebSocket from 'ws';
import { uiSpacingFailures } from '../../scripts/lib/ui-spacing-checks.js';
// Run after npm run build. Uses only a disposable simulated app and browser.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../../src/main.js';
import { loadConfig } from '../../src/app/config.js';
import { checkOverviewTemperatureFit } from '../../scripts/lib/dashboard-browser-checks.js';

const directory = mkdtempSync(join(tmpdir(), 'stmq-home-controls-browser-'));
const artifacts = mkdtempSync(join(tmpdir(), 'stmq-home-controls-screenshots-'));
const now = Date.parse('2026-09-21T12:00:00Z');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const pending = new Map(), errors = [];
let app, browser, socket, sequence = 0;

try {
  const configuration = join(directory, 'fixture-config.json');
  writeFileSync(configuration, '{}', { mode: 0o600 });
  const config = loadConfig({ STMQ_CONFIG: configuration, STMQ_DATA_DIR: directory,
    STMQ_PORT: '0', STMQ_INPUT: 'simulated' }, directory);
  app = await start({ config, clock: () => now, installSignalHandlers: false });
  browser = spawn(process.env.STMQ_CHROME_BIN ?? '/opt/google/chrome/chrome', [
    '--headless', '--no-sandbox', '--disable-gpu', '--no-first-run', '--disable-background-networking',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${join(directory, 'chromium')}`, 'about:blank',
  ], { stdio: 'ignore' });
  let launchError, port;
  browser.on('error', error => { launchError = error; });
  for (let attempt = 0; attempt < 200 && !port; attempt++) {
    if (launchError) throw launchError;
    try { port = Number(readFileSync(join(directory, 'chromium', 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch {}
    if (!port) await pause(30);
  }
  assert(port, 'Disposable Chromium listener starts');
  const target = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' }).then(response => response.json());
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const task = pending.get(message.id);
      if (!task) return;
      pending.delete(message.id); clearTimeout(task.timer);
      message.error ? task.reject(new Error(message.error.message)) : task.resolve(message.result);
    } else if (message.method === 'Runtime.exceptionThrown') errors.push(
      message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence, timer = setTimeout(() => {
      pending.delete(id); reject(new Error(`CDP timeout: ${method}`));
    }, 15_000);
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', {
      expression: expression.includes('await ') ? `(async () => { ${expression} })()` : expression,
      awaitPromise: true, returnByValue: true,
    });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const until = async expression => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await evaluate(expression)) return;
      await pause(30);
    }
    throw new Error(`UI did not settle: ${expression}; errors: ${errors.join(', ')}`);
  };
  const keyPress = async key => {
    const [code, windowsVirtualKeyCode] = { Enter: ['Enter', 13], ' ': ['Space', 32], Tab: ['Tab', 9], Escape: ['Escape', 27] }[key];
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode,
      ...(key === 'Enter' ? { nativeVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' } : {}) });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode });
  };
  const screenshot = async (name, id = 'home-control') => {
    await evaluate(`document.getElementById('${id}').scrollIntoView({ block: 'start', behavior: 'instant' });
      await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame)`);
    const clip = await evaluate(`(() => {
      const box = document.getElementById('${id}').getBoundingClientRect();
      return { x: box.x + scrollX, y: box.y + scrollY, width: box.width, height: box.height, scale: 1 };
    })()`);
    // Focused evidence rows can be taller than the viewport. Keep their native
    // viewport capture stable rather than resizing around a focused disclosure.
    const shot = await send('Page.captureScreenshot', { format: 'png',
      ...(id === 'home-control' ? { captureBeyondViewport: true, clip } : {}) });
    writeFileSync(join(artifacts, `${name}.png`), Buffer.from(shot.data, 'base64'));
  };
  await send('Runtime.enable'); await send('Page.enable');
  // Exercise the production fetch/render/polling path. Only the presentation of
  // synthetic status is varied; control requests terminate in this fixture.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    globalThis.homeFixture = { paused: false, savingsStrategy: 'balanced', reads: 0, mutations: [],
      automatic: true };
    const nativeFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = async (input, options = {}) => {
      const method = options.method ?? (input instanceof Request ? input.method : 'GET');
      if (!['GET', 'HEAD'].includes(method.toUpperCase())) {
        const path = new URL(String(input), location.href).pathname;
        const body = JSON.parse(options.body ?? '{}');
        homeFixture.mutations.push({ path, body });
        if (path === '/api/automation') {
          homeFixture.automatic = body.enabled; homeFixture.paused = !body.enabled;
          homeFixture.pauseEnd = null; homeFixture.manualPhase = null;
        } else if (path === '/api/temporary') {
          if (Object.hasOwn(body, 'pauseUntilLocal')) {
            homeFixture.automatic = false; homeFixture.paused = true;
            homeFixture.pauseEnd = body.pauseUntilLocal ? Date.parse(body.pauseUntilLocal + '+03:00') : null;
          }
        } else if (path === '/api/heating-test') {
          homeFixture.manualPhase = body.command;
          if (homeFixture.holdTransition) homeFixture.transitionBusy = true;
          homeFixture.receipt = { command: body.command, status: 'mqtt', sent: true,
            at: ${now}, requestedAt: ${now}, holdUntil: null,
            expiresAt: body.command === 'preheat' ? ${now} + 900000 : null };
          return new Response(JSON.stringify(homeFixture.receipt), { headers: { 'Content-Type': 'application/json' } });
        } else throw new Error('Unexpected mutation in browser fixture: ' + path);
        return globalThis.fetch('/api/status');
      }
      const response = await nativeFetch(input, options);
      if (!new URL(typeof input === 'string' ? input : input.url, location.href).pathname.endsWith('/api/status')) return response;
      const status = await response.json();
      status.now += homeFixture.clockOffset ?? 0;
      if (homeFixture.staleReceipt && !homeFixture.currentStatusClock) status.now = ${now} - 1000;
      homeFixture.reads++;
      status.automation = { home: { enabled: homeFixture.automatic && !homeFixture.paused, available: true, activity: homeFixture.automatic && !homeFixture.paused ? 'automatic' : 'paused' } };
      status.decision.reasons = homeFixture.paused ? ['heating-paused'] : ['flat-prices-preserve-normal-warmth'];
      status.settings.savingsStrategy = homeFixture.savingsStrategy;
      status.settings.preheatRoomBoostC = 5;
      status.settings.comfort.maxDropC = 1.5;
      status.settings.comfort.maxRiseC = 1.5;
      if (homeFixture.planningReference) {
        status.demoComfortTargetC = null;
        status.decision = { action: 'normal', phase: 'normal', reasons: ['heating-planning-in-progress'] };
        status.settings.comfort.targetC = null;
        status.learning.adaptive = { ...status.learning.adaptive, comfortReference: {
          targetC: 21.4, confidence: 'observed-heating-baseline', provisional: false } };
      }
      if (homeFixture.estimatedIndoor) {
        status.observations.indoor = { value: null, stale: true };
        status.observations.indoorControl = { value: 20.4, stale: false, estimated: true,
          estimatedSensors: ['bedroom_temperature'], anchorAt: status.now - 3_600_000, uncertaintyC: .16 };
      }
      status.override = homeFixture.paused ? { expiresAt: homeFixture.pauseEnd === undefined ? status.now + 3_600_000 : homeFixture.pauseEnd } : null;
      status.decision.manualHold = homeFixture.paused
        ? { until: homeFixture.manualPhase === 'preheat' ? status.now + 900000 : status.override.expiresAt, phase: homeFixture.manualPhase ?? 'preheat', changed: true } : null;
      status.heatingTests = { ...status.heatingTests, available: true, busy: homeFixture.transitionBusy === true, preheatAvailable: true,
        preheatTargetC: 25, preheatRoomBoostC: 5, lastResult: homeFixture.staleReceipt ?? homeFixture.receipt,
        lastResults: homeFixture.controlReceipts ?? {} };
      status.observations.actual = { ...status.observations.actual, source: 'simulation', verified: homeFixture.confirmed !== false, observedAt: status.now,
        stale: false, mode: 'normal', phase: homeFixture.manualPhase ?? (homeFixture.paused ? 'preheat' : 'normal'),
        requestedPhase: homeFixture.manualPhase ?? (homeFixture.paused ? 'preheat' : 'normal') };
      if (homeFixture.tariffScenario === 'requested') status.observations.actual = {
        source: 'mqtt-request', verified: false, stale: false, mode: 'reduction', requestedPhase: 'reduction' };
      if (homeFixture.tariffScenario === 'unknown') status.observations.actual = {
        source: 'mqtt', verified: false, stale: true, mode: null, requestedPhase: null };
      status.dhwr = { active: false, actualOn: false, confirmed: true, feedback: {
        configured: true, available: true, basis: 'power', stateConfigured: true, powerConfigured: true,
        state: { value: 0, unit: 'state', stale: false, observedAt: status.now },
        power: { value: 0, unit: 'W', stale: false, observedAt: status.now } } };
      if (homeFixture.circulationScenario === 'requested') status.dhwr = {
        active: true, actualOn: null, confirmed: false, feedback: { configured: true, available: false } };
      if (homeFixture.circulationScenario === 'unknown') status.dhwr = {
        active: false, actualOn: null, confirmed: false, feedback: { configured: true, available: false } };
      if (homeFixture.circulationStopAt != null) Object.assign(status.dhwr, {
        stopRequestedAt: homeFixture.circulationStopAt, requestedAt: homeFixture.circulationStopAt });
      if (homeFixture.replica) {
        status.readOnly = true;
        status.dhwr = { ...status.dhwr, confirmed: false, actualOn: null };
      }
      status.h66 = { ...status.h66, manualPreheat: homeFixture.manualPhase === 'preheat' ? { confirmed: true } : null, connected: true, brokerConnected: true, enabled: true,
        readings: Object.fromEntries(Object.entries({ '2201': 1, '0203': 20, '0212': 45,
          '0208': 55, '1A01': 1, '1A07': 0, '3104': 0, '1A20': 0 })
          .map(([key, value]) => [key, { value, available: true, observedAt: status.now }])) };
      if (homeFixture.modelStatus) {
        const modelStatus = homeFixture.modelStatus;
        status.learning = modelStatus === 'unavailable' ? {} : { ...status.learning, status: modelStatus, adaptive: null,
          reconstruction: { status: modelStatus, reason: 'Synthetic reconstruction status.' },
          readiness: { reasons: ['model-rebuilding'] } };
      }
      if (homeFixture.reviewedCycle) {
        status.heatingScenario = {id:'synthetic-approved-cycle',status:'running'};
        status.automation.home.enabled = false;
        status.decision.manualHold = null;
        status.decision.reasons = ['continuing-with-retained-estimates'];
      }
      if (homeFixture.sensorWeights) status.observations.indoor.weights = homeFixture.sensorWeights;
      return new Response(JSON.stringify(status), { status: response.status, headers: response.headers });
    };
    const nativeInterval = globalThis.setInterval;
    globalThis.setInterval = (callback, delay, ...args) => {
      if (delay === 15_000 && callback.toString().includes('background')) homeFixture.poll = callback;
      return nativeInterval(callback, delay, ...args);
    };
  ` });
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1100, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: `http://127.0.0.1:${app.server.address().port}/` });
  await until(`globalThis.homeFixture?.poll && document.getElementById('home-savings-strategy')?.textContent === 'Balanced (80%)'`);
  await evaluate(`document.getElementById('home-heat-pump-details').open=true`);
  for (const [state, title] of [['rebuilding','Rebuilding the heating model'],['reconstruction-failed','Heating model rebuild needs attention'],['unavailable','Awaiting model status']]) {
    await evaluate(`homeFixture.modelStatus='${state}';await homeFixture.poll();document.getElementById('learning-panel-details').open=true`);
    assert.equal(await evaluate(`document.getElementById('learning-title').textContent`), title);
    assert.equal(await evaluate(`document.getElementById('learning-title').checkVisibility()`), true);
    assert.doesNotMatch(await evaluate(`document.getElementById('learning-progress').textContent`), /0 usable|0 accepted/);
    assert.equal(await evaluate(`document.querySelectorAll('#model-coefficients-content .learning-entry-unavailable').length`), 1);
    for (const width of [390,1280]) {
      await send('Emulation.setDeviceMetricsOverride',{width,height:1100,deviceScaleFactor:1,mobile:false});
      await screenshot(`${width}-model-${state}`, 'learning-panel-details');
    }
  }
  await evaluate(`delete homeFixture.modelStatus;homeFixture.reviewedCycle=true;homeFixture.sensorWeights={bedroom_temperature:1,indoor_temperature:2,downstairs_temperature:0};await homeFixture.poll();document.getElementById('home-preferences-details').open=true`);
  assert.match(await evaluate(`document.getElementById('home-policy-current-detail').textContent`), /One cycle approved.*saved automatic control paused or disabled.*accepted schedule/);
  assert.equal(await evaluate(`document.getElementById('home-policy-current-detail').checkVisibility()`), true);
  assert.doesNotMatch(await evaluate(`document.getElementById('home-policy-current-detail').textContent`), /no automatic heating commands/);
  assert.match(await evaluate(`document.getElementById('home-policy-indoor-average').textContent`), /Bedroom 33.33%.*Upstairs 66.67%/);
  assert.match(await evaluate(`document.getElementById('home-preferences-details').textContent`), /Accepted cycles retain their schedule and last valid estimates/);
  assert.doesNotMatch(await evaluate(`document.getElementById('home-preferences-details').textContent`), /lost forecast coverage.*end an action/);
  await evaluate(`delete homeFixture.reviewedCycle;delete homeFixture.sensorWeights;await homeFixture.poll();document.getElementById('learning-panel-details').open=false;document.getElementById('home-preferences-details').open=false`);
  await evaluate(`document.getElementById('home-heat-pump-details').open = true`);
  await evaluate(`homeFixture.planningReference = true; await homeFixture.poll()`);
  await until(`document.getElementById('reference').textContent === '21.4 °C'`);
  assert.equal(await evaluate(`document.getElementById('reference-source').textContent`), 'Learned Normal reference',
    'An unfinished plan retains the published learned comfort reference');
  await evaluate(`homeFixture.planningReference = false; await homeFixture.poll()`);
  assert.equal(await evaluate(`document.getElementById('home-preferences-details').open`), false,
    'Permanent preferences start folded');
  assert.equal(await evaluate(`document.querySelector('#home-automation-pause > span').textContent`), 'Paused');
  assert.equal(await evaluate(`(() => {
    const preferences = document.getElementById('home-preferences-details');
    const summary = document.querySelector('#home-manual-controls .heating-summary');
    return summary.querySelectorAll(':scope > .heating-summary-reading').length === 3
      && Boolean(summary.compareDocumentPosition(document.getElementById('temporary-details')) & Node.DOCUMENT_POSITION_FOLLOWING)
      && ['home-heating-operation', 'tariff-control-state', 'dhwr'].every(id => {
      const element = document.getElementById(id);
      return summary.contains(element) && !preferences.contains(element) && element.checkVisibility() && element.textContent.trim() !== '—';
    }) && document.querySelector('[data-h66-summary="mode"]').checkVisibility()
      && !document.getElementById('home-savings-strategy').checkVisibility();
  })()`), true, 'Three current heating readings remain visible before the optional controls');
  assert.deepEqual(await evaluate(`['home-heating-operation', 'tariff-control-state', 'dhwr']
    .map(id => document.getElementById(id).textContent)`), ['Running', 'Normal heating', 'Off']);
  assert.match(await evaluate(`document.getElementById('tariff-control-note').textContent`), /simulated/i);
  assert.match(await evaluate(`document.getElementById('dhwr-note').textContent`), /power reported/i);
  for (const [id, evidence] of [['home-heating-operation', /compressor/i],
    ['tariff-control-state', /relay.*device report/i], ['dhwr', /power|water flow/i]]) {
    await evaluate(`document.querySelector('#${id} .status-detail-trigger').focus()`);
    await keyPress('Enter');
    assert.equal(await evaluate(`document.querySelector('#${id} .status-detail-trigger').getAttribute('aria-expanded')`), 'true');
    assert.match(await evaluate(`document.getElementById('status-detail-popover').textContent`), evidence,
      `${id} exposes the reading evidence by keyboard`);
    await keyPress('Escape');
    assert.equal(await evaluate(`document.activeElement === document.querySelector('#${id} .status-detail-trigger')`), true,
      `${id} regains keyboard focus after its explanation closes`);
  }
  await evaluate(`homeFixture.tariffScenario = 'requested'; homeFixture.circulationScenario = 'requested'; await homeFixture.poll()`);
  assert.equal(await evaluate(`document.getElementById('tariff-control-state').textContent`), 'Reduced requested');
  assert.equal(await evaluate(`document.getElementById('tariff-control-note').textContent`), 'Not confirmed');
  assert.equal(await evaluate(`document.getElementById('dhwr').textContent`), 'On requested');
  assert.equal(await evaluate(`document.getElementById('dhwr-note').textContent`), 'Not confirmed');
  assert.doesNotMatch(await evaluate(`document.getElementById('dhwr').textContent + ' ' + document.getElementById('dhwr-note').textContent`), /reported|device confirmed/i,
    'A circulation request does not claim physical feedback');
  await evaluate(`homeFixture.tariffScenario = 'unknown'; homeFixture.circulationScenario = 'unknown'; await homeFixture.poll()`);
  assert.deepEqual(await evaluate(`['tariff-control-state', 'dhwr'].map(id => document.getElementById(id).textContent)`),
    ['Unknown', 'Unknown'], 'Missing physical evidence remains unknown in the compact readings');
  await evaluate(`delete homeFixture.tariffScenario; delete homeFixture.circulationScenario; await homeFixture.poll()`);
  assert.match(await evaluate(`document.getElementById('heating-test-help').textContent`), /next controller update.*1 minute.*Preheat.*end time/);
  assert.equal(await evaluate(`document.getElementById('home-comfort-limits').textContent`), '−1.5 / +1.5 °C');
  assert.equal(await evaluate(`(() => {
    const group = document.getElementById('heating-test-buttons');
    return group.getAttribute('role') === 'group'
      && document.getElementById(group.getAttribute('aria-labelledby')).textContent === 'Manual heating override'
      && [...group.querySelectorAll('button')].every(button => button.type === 'button'
        && !button.disabled && button.getAttribute('aria-label') && button.hasAttribute('aria-pressed'));
  })()`), true, 'Temporary actions have an accessible group name, button names and selection state');
  assert.equal(await evaluate(`document.getElementById('home-manual-override-details').open`), false, 'Manual heating starts folded');
  await evaluate(`document.querySelector('#home-manual-override-details > summary').focus()`);
  await keyPress('Enter');
  await evaluate(`document.getElementById('test-normal').focus()`);
  await keyPress('Tab');
  assert.equal(await evaluate('document.activeElement.id'), 'test-preheat', 'Preheat follows Normal in keyboard order');
  await keyPress('Tab');
  assert.equal(await evaluate('document.activeElement.id'), 'test-reduction', 'Reduced heating follows Preheat in keyboard order');
  assert.equal(await evaluate(`(() => {
    const temporary = document.getElementById('temporary-details');
    return temporary.closest('#heating-test-details') !== null
      && Boolean(temporary.compareDocumentPosition(document.getElementById('home-manual-override-details')) & Node.DOCUMENT_POSITION_FOLLOWING)
      && Boolean(temporary.compareDocumentPosition(document.getElementById('home-preferences-details')) & Node.DOCUMENT_POSITION_FOLLOWING);
  })()`), true, 'Schedule and away sits below the mode choice before manual overrides and strategy');
  await screenshot('desktop-dark-folded');
  console.log(`Home controls first screenshot: ${join(artifacts, 'desktop-dark-folded.png')}`);
  await evaluate(`document.querySelector('#home-preferences-details > summary').focus()`);
  await keyPress('Enter');
  assert.equal(await evaluate(`document.getElementById('home-preferences-details').open`), true,
    'Enter opens native preferences disclosure');
  await evaluate(`globalThis.savedPreferences = { fold: document.getElementById('home-preferences-details'),
    summary: document.activeElement, value: document.getElementById('home-savings-strategy') };
    homeFixture.savingsStrategy = 'savings'; await homeFixture.poll()`);
  assert.equal(await evaluate(`savedPreferences.fold.open && document.activeElement === savedPreferences.summary
    && savedPreferences.value === document.getElementById('home-savings-strategy')
    && savedPreferences.value.textContent === 'More savings (100%)'`), true,
    'Status refresh updates preference values without replacing the fold or losing keyboard focus');
  await keyPress(' ');
  assert.equal(await evaluate(`document.getElementById('home-preferences-details').open`), false,
    'Space closes native preferences disclosure');
  await evaluate(`homeFixture.automatic = false; await homeFixture.poll()`);
  assert.equal(await evaluate(`document.getElementById('test-reduction').disabled`), false,
    'Home manual reduction stays available while paused');
  await evaluate(`homeFixture.automatic = true; homeFixture.estimatedIndoor = true; await homeFixture.poll()`);
  // Audit the entire expanded content, including equations, around responsive
  // breakpoints and on short landscape screens. Restore the reader's folds later.
  await evaluate(`globalThis.auditDisclosures = [...document.querySelectorAll(
    '#home-preferences-details, #home-preferences-details details, #learning-panel-details, #learning-panel-details details'
  )].map(node => [node, node.open]);
    for (const [node] of auditDisclosures) if (!node.id.includes('sensor-change')) node.open = true`);
  for (const [width, height] of [[280, 740], [320, 740], [390, 420], [390, 844], [650, 900],
    [651, 900], [768, 1024], [844, 390], [1024, 768], [1280, 1000], [1920, 1080]]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    for (const theme of ['light', 'dark']) {
      await evaluate(`if (document.documentElement.dataset.theme !== '${theme}') document.getElementById('theme-toggle').click();
        await new Promise(requestAnimationFrame)`);
      const layout = await evaluate(`(() => {
        const selectors = ['#home-preferences-details .home-preferences-body', '#home-preferences-details .learning-entry',
          '#learning-panel-details .learning-section-body', '#learning-panel-details .learning-entry',
          '#learning-panel-details .learning-support', '#learning-panel-details .learning-calculation',
          '#learning-panel-details .learning-calculation > summary', '#learning-panel-details .learning-equation-expression'];
        return { page: document.documentElement.scrollWidth, viewport: innerWidth,
          overflow: [...document.querySelectorAll(selectors.join(','))]
            .filter(node => node.checkVisibility() && node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1)
            .map(node => ({ key: node.dataset.learningKey ?? node.className, scroll: node.scrollWidth, client: node.clientWidth })) };
      })()`);
      assert(layout.page <= layout.viewport && layout.overflow.length === 0,
        `Expanded strategy/model explanations fit ${width}×${height} ${theme}: ${JSON.stringify(layout)}`);
      assert.equal(await evaluate(`JSON.stringify((${uiSpacingFailures.toString()})())`), '[]');
    }
  }
  const initialModelSelector = '#coefficient-evidence [data-learning-key="Initial model"]';
  await evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(initialModelSelector)});
    row.open = false; row.querySelector('summary').focus();
  })()`);
  await keyPress('Enter');
  assert(await evaluate(`document.querySelector(${JSON.stringify(initialModelSelector)}).open`),
    'New initial-model disclosure opens by keyboard');
  await evaluate(`globalThis.initialModelFocus = document.activeElement; await homeFixture.poll()`);
  assert(await evaluate(`document.activeElement === initialModelFocus && document.querySelector(${JSON.stringify(initialModelSelector)}).open`),
    'Polling retains the new explanation and keyboard focus');
  for (const [width, theme] of [[280, 'light'], [1280, 'dark']]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: false });
    await evaluate(`(() => {
      if (document.documentElement.dataset.theme !== '${theme}') document.getElementById('theme-toggle').click();
      for (const row of document.querySelectorAll('#learning-panel-details .learning-entry, #home-policy-content .learning-entry')) row.open = false;
      const initial = document.querySelector(${JSON.stringify(initialModelSelector)});
      initial.open = true; initial.id = 'home-audit-initial-model'; initial.querySelector('.learning-calculation').open = true;
      const budget = document.querySelector('#home-policy-content [data-learning-key="Learning trial allowance"]');
      budget.open = true; budget.id = 'home-audit-trial-budget'; budget.querySelector('.learning-calculation').open = true;
    })()`);
    await screenshot(`${width}-${theme}-initial-model`, 'home-audit-initial-model');
    await screenshot(`${width}-${theme}-trial-budget`, 'home-audit-trial-budget');
  }
  await evaluate(`for (const [node, open] of auditDisclosures) node.open = open`);
  for (const width of [320, 360, 390, 768, 820, 1280]) for (const theme of ['dark', 'light']) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 1100, deviceScaleFactor: 1, mobile: false });
    await evaluate(`if (document.documentElement.dataset.theme !== '${theme}') document.getElementById('theme-toggle').click();
      document.getElementById('home-preferences-details').open = true;
      document.getElementById('garage-heating-details').open = true`);
    await checkOverviewTemperatureFit({ evaluate, width });
    const layout = await evaluate(`({ page: document.documentElement.scrollWidth, viewport: innerWidth,
      overflow: [...document.querySelectorAll('#home-preferences-details *')].filter(element => element.scrollWidth > element.clientWidth + 1)
        .map(element => ({ name: element.id || element.tagName, scroll: element.scrollWidth, client: element.clientWidth })),
      rows: [...document.querySelectorAll('.heating-summary, .heating-summary-reading, #home-preferences-details .home-preferences-body, #heating-test-buttons')]
        .map(element => ({ name: element.id || element.className, scroll: element.scrollWidth, client: element.clientWidth })) })`);
    assert.equal(layout.page <= layout.viewport && layout.rows.every(row => row.scroll <= row.client + 1), true,
      `Heating controls and preferences fit ${width}px ${theme} without horizontal overflow: ${JSON.stringify(layout)}`);
    const balance = await evaluate(`['home', 'garage'].map(area => {
      const root = document.getElementById(area + '-manual-controls');
      const buttons = [...root.querySelectorAll('.heating-mode-buttons-two > button')];
      const summary = root.querySelector('.heating-summary'), style = getComputedStyle(summary);
      return { buttons: buttons.map(button => { const box = button.getBoundingClientRect();
          return { height: box.height, top: box.top, width: box.width }; }),
        columns: style.gridTemplateColumns.split(' ').length,
        labels: [...summary.querySelectorAll(':scope > .heating-summary-reading > span')].map(node => node.textContent) };
    })`);
    assert.equal(balance[0].buttons[0].height, balance[1].buttons[0].height,
      `${width}px ${theme} Home and Garage mode cards have matching heights`);
    for (const area of balance) {
      assert.equal(area.buttons[0].top, area.buttons[1].top, 'Primary choices stay side by side');
      assert.equal(area.buttons[0].height, area.buttons[1].height, 'Primary choices share a height');
      assert(Math.abs(area.buttons[0].width - area.buttons[1].width) <= 1, 'Primary choices share equal width');
      assert.equal(area.labels.length, 3, 'Both areas keep three current heating readings');
    }
    assert.equal(balance[0].columns, balance[1].columns, 'Both heating summaries use the same responsive layout');
    assert.equal(await evaluate(`JSON.stringify((${uiSpacingFailures.toString()})())`), '[]', 'Card padding and nested indentation remain independent');
    const margins = await evaluate(`['temporary-details', 'home-preferences-details']
      .map(id => { const style = getComputedStyle(document.getElementById(id));
        return [style.marginInlineStart, style.marginTop, style.borderTopWidth]; })`);
    assert(margins.every(row => JSON.stringify(row) === JSON.stringify(margins[0])),
      'Home preferences use matching nested indentation, spacing and dividers');
    assert.equal(margins[0][0], width <= 480 ? '8px' : width <= 800 ? '10px' : '12px');
    assert.equal(await evaluate(`document.getElementById('indoor-age').textContent`), 'Partly estimated · Bedroom');
    assert.equal(await evaluate(`document.getElementById('indoor').textContent.includes('20.4 °C')`), true);
    assert.equal(await evaluate(`document.getElementById('home-room-references')`), null);
    assert.match(await evaluate(`document.getElementById('home-preferences-details').textContent`), /Individual room temperatures remain visible, but do not impose separate limits/);
    await screenshot(`${width}-${theme}-preferences`);
  }
  await evaluate(`document.getElementById('garage-heating-details').open = false`);
  for (const [policyId, modelId] of [
    ['home-preferences-details', 'learning-panel-details'],
  ]) {
    assert.equal(await evaluate(`(() => {
      const policy = document.getElementById('${policyId}');
      const choices = [...policy.querySelectorAll('.heating-strategy-option')];
      return choices.length === 3 && choices.filter(choice => choice.dataset.selected === 'true').length === 1
        && choices.find(choice => choice.dataset.selected === 'true').textContent.includes('More savings');
    })()`), true, 'Home preferences show the three strategies and identify the configured choice');
    await evaluate(`document.getElementById('${modelId}').open = false;
      document.querySelector('#${policyId} [data-policy-model-link]').focus()`);
    await keyPress('Enter');
    assert.equal(await evaluate(`document.getElementById('${modelId}').open
      && document.activeElement === document.querySelector('#${modelId} > summary')`), true,
    'The heat-model reference opens the separate fold and transfers keyboard focus');
    await evaluate(`document.getElementById('${policyId}').open = false;
      document.querySelector('#${modelId} > .learning-section').open = true;
      document.querySelector('#${modelId} > .learning-model-purpose [data-policy-model-link]').focus()`);
    await keyPress('Enter');
    assert.equal(await evaluate(`(() => {
      const policy = document.getElementById('${policyId}'), summary = policy.querySelector(':scope > summary');
      const bounds = summary.getBoundingClientRect();
      return policy.open && summary.checkVisibility() && document.activeElement === summary
        && bounds.top >= -1 && bounds.bottom <= innerHeight + 1
        && document.getElementById('${modelId}').open
        && document.querySelector('#${modelId} > .learning-section').open;
    })()`), true, 'The model return link opens and focuses the visible strategy without resetting model disclosures');
    await keyPress(' ');
    assert.equal(await evaluate(`!document.getElementById('${policyId}').open
      && document.getElementById('${modelId}').open`), true,
    'The strategy still collapses by keyboard after return-link navigation');
    await evaluate(`document.getElementById('${modelId}').open = false;
      document.querySelector('#${modelId} > .learning-section').open = false`);
  }
  console.log(`Home controls screenshots available: ${artifacts}`);
  await evaluate(`homeFixture.paused = true; await homeFixture.poll()`);
  assert.match(await evaluate(`document.getElementById('heating-test-help').textContent`), /Normal and Reduced stay until.*Automatic.*Preheat always ends/);
  assert.doesNotMatch(await evaluate(`document.getElementById('heating-test-help').textContent`), /1 minute/);
  assert.equal(await evaluate(`document.getElementById('test-preheat').getAttribute('aria-pressed')`), 'true',
    'Paused fixture retains accessible active preheat state');
  assert.equal(await evaluate(`document.getElementById('home-hold-warning').checkVisibility()`), true,
    'The active held-setting warning remains visible outside preferences');
  await evaluate(`document.getElementById('home-preferences-details').open = false;
    document.getElementById('temporary-details').open = true;
    document.getElementById('pause-until').value = '2026-09-21T18:45';
    document.getElementById('pause-until').dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('pause-until').focus(); await homeFixture.poll()`);
  assert.equal(await evaluate(`document.activeElement.id === 'pause-until'
    && document.getElementById('pause-until').value === '2026-09-21T18:45'`), true,
    'Refresh retains an unsaved pause draft and input focus');
  await screenshot('mobile-light-paused');
  await evaluate(`document.getElementById('temporary-details').open = false;
    for (const id of ['learning-panel-details', 'learning-details', 'learning-validation-details'])
      document.getElementById(id).open = true`);
  assert.equal(await evaluate(`document.getElementById('learning-reconstruction-details')
    .parentElement.closest('details').id`), 'learning-validation-details',
    'Reconstruction explanation belongs to Home learning validation');
  assert.equal(await evaluate(`document.getElementById('learning-reconstruction-details').open`), false,
    'The detailed reconstruction contract starts folded');
  await evaluate(`document.querySelector('#learning-reconstruction-details > summary').focus()`);
  await keyPress('Enter');
  assert.equal(await evaluate(`document.getElementById('learning-reconstruction-details').open`), true,
    'Reconstruction disclosure opens by keyboard');
  assert.match(await evaluate(`document.getElementById('learning-reconstruction-details').textContent`),
    /Exactly reproducible:[\s\S]*complete learning journal[\s\S]*matching learning software[\s\S]*observation CSV alone is insufficient[\s\S]*Outside this guarantee:/);
  await evaluate(`globalThis.savedReconstruction = document.activeElement; await homeFixture.poll()`);
  assert.equal(await evaluate(`document.getElementById('learning-reconstruction-details').open
    && document.activeElement === savedReconstruction`), true, 'Reconstruction stays open and focused across refresh');
  for (const [width, theme] of [[360, 'light'], [1280, 'dark']]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 1100, deviceScaleFactor: 1, mobile: false });
    await evaluate(`if (document.documentElement.dataset.theme !== '${theme}') document.getElementById('theme-toggle').click()`);
    const reconstructionLayout = await evaluate(`({ page: document.documentElement.scrollWidth, viewport: innerWidth,
      rows: [...document.querySelectorAll('#learning-reconstruction-details > p')]
        .map(element => ({ scroll: element.scrollWidth, client: element.clientWidth })) })`);
    assert.equal(reconstructionLayout.page <= reconstructionLayout.viewport
      && reconstructionLayout.rows.every(row => row.scroll <= row.client + 1), true,
    `Reconstruction explanation wraps within ${width}px ${theme}: ${JSON.stringify(reconstructionLayout)}`);
    await screenshot(`${width === 360 ? 'mobile' : 'desktop'}-${theme}-reconstruction`);
  }
  await evaluate(`homeFixture.paused = false; await homeFixture.poll()`);
  assert.match(await evaluate(`document.getElementById('heating-test-help').textContent`), /next controller update.*1 minute/);
  assert.deepEqual(await evaluate('homeFixture.mutations'), [], 'Presentation checks sent no commands');
  await evaluate(`document.getElementById('home-automation-pause').click()`);
  await until(`document.getElementById('home-automation-pause').getAttribute('aria-pressed') === 'true'
    && document.getElementById('home-automation-message').textContent.includes('No resume time')`);
  assert.match(await evaluate(`document.getElementById('heating-test-help').textContent`), /stay until you select/);
  await evaluate(`document.getElementById('home-manual-override-details').open = true; homeFixture.confirmed = false;
    document.getElementById('test-reduction').click()`);
  await until(`document.getElementById('heating-test-message').textContent.includes('Waiting for device feedback')`);
  await evaluate(`homeFixture.confirmed = true`);
  await until(`await homeFixture.poll(); return document.getElementById('heating-test-message').textContent.includes('Device confirmed')`);
  assert.match(await evaluate(`document.getElementById('heating-test-message').textContent`), /Device confirmed.*Held until you select/);
  for (const [id, command] of [['test-preheat', 'preheat'], ['test-normal', 'normal']]) {
    await evaluate(`document.getElementById('${id}').click()`);
    await until(`homeFixture.receipt?.command === '${command}' && !document.getElementById('${id}').disabled`);
    await until(`await homeFixture.poll(); return document.getElementById('heating-test-message').textContent.includes('Device confirmed')`);
    assert.match(await evaluate(`document.getElementById('heating-test-message').textContent`), /Device confirmed/);
  }
  await evaluate(`document.getElementById('temporary-details').open = true;
    document.getElementById('pause-until').value = '2026-09-21T17:00';
    document.getElementById('pause-until').dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('temporary-form').requestSubmit()`);
  await until(`document.getElementById('override-status').textContent.includes('17:00')
    && !document.getElementById('pause-until').disabled`);
  await evaluate(`document.getElementById('pause-until').value = '';
    document.getElementById('pause-until').dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('temporary-form').requestSubmit()`);
  await until(`document.getElementById('override-status').textContent === 'Paused until you select Automatic.'`);
  assert.equal(await evaluate(`document.getElementById('home-automation-pause').getAttribute('aria-pressed')`), 'true',
    'Clearing the scheduled end keeps Pause selected');
  await evaluate(`document.getElementById('resume-now').click()`);
  await until(`document.getElementById('home-automation-automatic').getAttribute('aria-pressed') === 'true'`);
  await evaluate(`document.getElementById('home-automation-pause').click()`);
  await until(`document.getElementById('home-automation-pause').getAttribute('aria-pressed') === 'true'`);
  await evaluate(`document.getElementById('home-automation-automatic').click()`);
  await until(`document.getElementById('home-automation-automatic').getAttribute('aria-pressed') === 'true'`);
  assert.deepEqual(await evaluate('homeFixture.mutations.map(row => row.body)'), [
    { feature: 'home', enabled: false }, { command: 'reduction' }, { command: 'preheat' },
    { command: 'normal' }, { pauseUntilLocal: '2026-09-21T17:00' }, { pauseUntilLocal: null },
    { feature: 'home', enabled: true }, { feature: 'home', enabled: false }, { feature: 'home', enabled: true },
  ], 'Primary mode and all three manual buttons send their intended request');
  await evaluate(`homeFixture.holdTransition = true;
    homeFixture.staleReceipt = { command: 'preheat', at: ${now} - 5000, requestedAt: ${now} - 5000,
      status: 'failed', sent: false, error: 'Synthetic older Preheat failure' };
    document.getElementById('test-normal').click()`);
  await until(`homeFixture.transitionBusy && !document.getElementById('heating-test-buttons').hasAttribute('aria-busy')`);
  assert.equal(await evaluate(`['test-normal','test-preheat','test-reduction'].every(id => document.getElementById(id).disabled)`), true,
    'A completed request keeps all three buttons disabled while its background transition continues');
  assert.equal(await evaluate(`document.getElementById('heating-test-message').classList.contains('form-error')`), false,
    'An older status failure cannot replace the newer successful command response');
  assert.match(await evaluate(`document.getElementById('heating-test-message').textContent`), /Normal heating/);
  await evaluate(`homeFixture.currentStatusClock = true; await homeFixture.poll()`);
  assert.match(await evaluate(`document.getElementById('heating-test-message').textContent`), /Normal heating/,
    'An older receipt also stays ignored once the status clock catches up');
  const beforeBusyClick = await evaluate('homeFixture.mutations.length');
  await evaluate(`document.getElementById('test-reduction').click()`);
  assert.equal(await evaluate('homeFixture.mutations.length'), beforeBusyClick, 'Busy buttons send no rejected follow-up request');
  await evaluate(`homeFixture.holdTransition = false; homeFixture.transitionBusy = false; homeFixture.staleReceipt = null`);
  await until(`!document.getElementById('test-reduction').disabled`);
  await evaluate(`homeFixture.clockOffset = 1;
    homeFixture.receipt = { command: 'normal', at: ${now} + 1, requestedAt: ${now} + 1,
    status: 'failed', sent: false, error: 'Synthetic request rejected before dispatch' };
    homeFixture.manualPhase = 'normal'; homeFixture.confirmed = true;`);
  await evaluate(`homeFixture.poll()`);
  assert.equal(await evaluate(`document.getElementById('heating-test-message').classList.contains('form-error')`), true);
  assert.match(await evaluate(`document.getElementById('heating-test-message').textContent`), /rejected before dispatch.*Latest device report: Normal heating/);
  assert.doesNotMatch(await evaluate(`document.getElementById('heating-test-message').textContent`), /Device confirmed|delivery was uncertain/);
  await evaluate(`document.getElementById('dashboard-reset').click()`);
  assert.equal(await evaluate(`document.querySelectorAll('details[open]').length`), 0,
    'Dashboard reset closes controls, strategies and models after cross-link navigation');
  assert.equal(await evaluate(`document.activeElement.id`), 'dashboard-reset');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    homeFixture.paused = true; homeFixture.pauseEnd = null; homeFixture.automatic = false; homeFixture.manualPhase = 'reduction';
    homeFixture.controlReceipts = {
      heating: { command: 'reduction', at: ${now} - 1000, requestedAt: ${now} - 1000, status: 'mqtt', sent: true, holdUntil: null },
      circulation: { command: 'circulation', at: ${now}, requestedAt: ${now}, status: 'mqtt', sent: true }
    };
    homeFixture.receipt = homeFixture.controlReceipts.circulation;
  ` });
  await send('Page.reload');
  await until(`document.getElementById('heating-test-message')?.textContent.includes('Reduced heating requested')
    && document.getElementById('dhwr-message')?.textContent.includes('Circulation requested')`);
  assert.match(await evaluate(`document.getElementById('heating-test-message').textContent`), /Device confirmed.*Held until you select/,
    'A cold page renders the independent heating receipt alongside the newer circulation receipt');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `homeFixture.circulationStopAt = ${now};` });
  await send('Page.reload');
  await until(`document.getElementById('dhwr-message')?.textContent === 'Circulation stopped · device confirmed.'`);
  assert.match(await evaluate(`document.getElementById('heating-test-message').textContent`), /Reduced heating requested/);
  await evaluate(`homeFixture.replica = true; await homeFixture.poll()`);
  await until(`document.getElementById('dhwr-message').textContent === 'Recorded circulation stop request. Live confirmation is unavailable on this computer.'`);
  assert.equal(await evaluate(`document.getElementById('override-status').textContent`), 'Recorded choice · Paused without a resume time.');
  assert.match(await evaluate(`document.getElementById('away-status').textContent`), /^Recorded · /);
  await evaluate(`homeFixture.paused = false; homeFixture.automatic = true; homeFixture.manualPhase = null; await homeFixture.poll()`);
  await until(`document.getElementById('override-status').textContent === 'Recorded choice · Automatic.'`);
  assert.equal(await evaluate(`document.getElementById('home-policy-current-title').textContent`), 'Recorded plan · Normal heating');
  assert.equal(await evaluate(`document.getElementById('test-circulation').disabled`), true,
    'Replica stops report saved intent without pretending to wait for local device feedback');
  assert.deepEqual(errors, [], 'Production monitor runs without browser exceptions');
  console.log(`Home controls browser checks passed. Synthetic screenshots: ${artifacts}`);
} finally {
  for (const task of pending.values()) clearTimeout(task.timer);
  socket?.close();
  if (browser && browser.exitCode === null) {
    browser.kill();
    await new Promise(resolve => { browser.once('exit', resolve); setTimeout(resolve, 3000).unref(); });
  }
  await app?.close();
  rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
