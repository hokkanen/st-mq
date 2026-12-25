// Production dashboard with a synthetic history-recovery API. Disposable data,
// simulation and browser only; no household configuration or equipment access.
import WebSocket from 'ws';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../../src/main.js';
import { loadConfig } from '../../src/app/config.js';
import { SCHEMA_VERSION } from '../../src/storage/schema.js';
import { LEARNING_ALGORITHM } from '../../src/domain/learning-contract.js';
import { uiSpacingFailures } from '../../scripts/lib/ui-spacing-checks.js';

const directory = await mkdtemp(join(tmpdir(), 'history-recovery-browser-'));
const screenshots = await mkdtemp(join(tmpdir(), 'history-recovery-screenshots-'));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const errors = [], requests = [], layouts = [], pending = new Map();
const previewId = 'a'.repeat(64), now = Date.now(), source = { id: 'backup-fixture', kind: 'backup', label: 'Saved backup · 1 October 2026', available: true };
const retainedSignals = ['return_temperature','supply_temperature','brine_in_temperature','brine_out_temperature',
  'dhw_temperature','heating_setpoint','heating_integral','auxiliary_output','compressor_hours','auxiliary_3kw_hours',
  'auxiliary_6kw_hours','dhw_hours','compressor_active','heating_pump_active','dhw_routing','heating_pump_speed',
  'brine_pump_speed','room_setting','dhw_stop_setting','dhw_start_setting','operating_mode','room_influence',
  'heating_curve','maximum_supply_setting','heat_stop_setting','tariff_reduction_setting','alarm_active','alarm_code'];
const preview = { previewId, status: 'checked',
  sourceSoftware: { format: 1, exportedAt: now - 1000, applicationVersion: '0.9.5', schemaVersion: SCHEMA_VERSION, learningAlgorithm: LEARNING_ALGORITHM },
  tables: ['imports', 'import_rows', 'observations', 'recorder_coverage',
  'provider_snapshot_contents', 'provider_snapshot_fetches', 'annotations', 'counters', 'fireplace_events',
  'learning_cycles', 'events', 'energy_audits', 'learning_journal', 'recorder_pending_energy', 'charging_session_keys']
  .map(name => ({ name, count: name === 'observations' ? 57 : 0 })), model: { status: 'not-assessed' },
  coverage: { checkedAt: now,categories: ['energy','temperatures','learning_journal','provider_snapshot_fetches'].map(name => ({ name,
    master: { count: 42,from: now - 86400000,to: now,undated: 0 },
    source: { count: 57,from: now - 172800000,to: now - 1000,undated: 0,
      outsideMaster: { before: { count: 15,from: now - 172800000,to: now - 86400000 },after: { count: 0,from: null,to: null } } } })),
    outages: { total: 30,omitted: 0,counts: { energyIntervals: 1,reportPeriods: 1,pointEvents: 28 },items: [
      { signal: null,energyPrefix: 'ev2',basis: 'energy-interval',from: now - 3600000,to: now - 1800000,potentialCoverage: true },
      { signal: null,signals: retainedSignals,records: 28,basis: 'receipt-coverage',reason: 'retained',status: 'unavailable',
        from: now - 10000,to: now - 10000,potentialCoverage: false },
      { signal: 'indoor_temperature',basis: 'receipt-coverage',reason: 'stale',status: 'stale',
        from: Math.floor(now / 1000) * 1000 - 100000,to: Math.floor(now / 1000) * 1000 - 99750,potentialCoverage: true },
    ] } } };
let app, server, browser, socket, sequence = 0, admin = true, topology = 'standalone', peer = null, finishExport, recoveryReads = 0, verificationReads = 0, energyReads = 0, energyRefreshes = 0;
let recovery = { available: true, readOnly: false, busy: false, job: null, preview: null, sources: [source], nextBefore: '10:old-operation',
  operations: [{ id: 'old-operation', startedAt: now - 86400000, source: { label: 'Earlier backup' }, active: true, status: 'interrupted', canRevert: true,
    contributions: 9, period: { from: now - 259200000, to: now - 172800000 } }] };
try {
  const privatePath = join(directory, 'secrets.json'); await writeFile(privatePath, '{}', { mode: 0o600 });
  const config = loadConfig({ STMQ_CONFIG: privatePath, STMQ_DATA_DIR: directory, STMQ_PORT: '0', STMQ_INPUT: 'simulated' }, directory);
  app = await start({ config });
  const upstream = `http://127.0.0.1:${app.server.address().port}`;
  server = createServer(async (request, response) => {
    const json = (status, value) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(value)); };
    try {
      if (request.url === '/favicon.ico') { response.writeHead(204).end(); return; }
      if (request.url === '/api/pair') return json(200, peer);
      if (request.url === '/api/pair/action' && request.method === 'POST') {
        const chunks = []; for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString()); requests.push(body);
        assert.equal(body.nodeId, peer.nodeId, 'Recovery retains the computer identity confirmed by the user');
        assert.equal(body.action, 'rejoin'); assert.equal(body.confirmed, true);
        assert.equal(body.previewId, peer.recovery.preview.previewId); assert.equal(body.discardUnrecovered, undefined);
        peer = { ...peer, peer: { ...peer.peer, role: 'slave', reason: undefined }, actions: { 'check-recovery': true, recover: false, rejoin: false },
          recovery: { ...peer.recovery, state: 'resolved', report: { status: 'no-recovery-needed', imported: 0, model: { status: 'unchanged' } } },
          uiOperation: { id: body.requestId, action: 'rejoin', state: 'complete' } };
        return json(202, peer);
      }
      if (request.url === '/api/database-verification' && request.method === 'GET') verificationReads++;
      if (request.url === '/api/database-export' && request.method === 'POST') {
        await new Promise(resolve => { finishExport = resolve; });
        return json(200, { filename: 'stmq-2026-10-07T12-00-00-000Z.sqlite', path: '/synthetic/exports/stmq-2026-10-07T12-00-00-000Z.sqlite' });
      }
      if (request.url.startsWith('/api/history-recovery')) {
        if (!admin) return json(403, { error: 'Admin required.' });
        if (request.method === 'GET') {
          recoveryReads++;
          return json(200, { ...recovery, peer, ...(request.url.includes('before=') ? { nextBefore: null } : {}) });
        }
        const chunks = []; for await (const chunk of request) chunks.push(chunk);
        if (request.url.endsWith('/upload')) {
          assert.equal(request.headers['content-type'], 'application/vnd.sqlite3');
          assert(Buffer.concat(chunks).length > 0);
          const uploaded = { id: 'upload-fixture', kind: 'upload', label: 'Uploaded database', available: true,
            createdAt: now, bytes: Buffer.concat(chunks).length };
          recovery.sources.push(uploaded); requests.push({ action: 'upload' });
          return json(200, { sourceId: uploaded.id, source: uploaded });
        }
        const body = JSON.parse(Buffer.concat(chunks).toString()); requests.push(body);
        assert.equal(request.url, '/api/history-recovery/action');
        const selected = recovery.sources.find(item => item.id === body.sourceId);
        if (body.action === 'check') assert.equal(body.installationConfirmed, true);
        recovery = { ...recovery, busy: true, preview: null, job: { id: body.requestId, requestId: body.requestId,
          kind: body.action, status: 'running', source: selected, operationId: body.operationId,
          startedAt: Date.now() - 120000,
          progress: { phase: body.action === 'recover' ? 'rebuilding' : 'checking', processed: 250000, total: 1000000, unit: 'entries', updatedAt: Date.now() } } };
        if (body.action !== 'recover') setTimeout(() => {
          const revision = body.action.startsWith('review-');
          const correction = ['revert', 'restore'].includes(body.action);
          if (correction) recovery.operations[0] = { ...recovery.operations[0], active: body.action === 'restore', canRestore: body.action === 'revert', canRevert: body.action === 'restore' };
          const revisionResult = { previewId, recoveryId: 'old-operation', active: body.action.endsWith('restore'), counts: { affected: 12 }, model: { status: correction ? 'rebuilt' : 'rebuild-required' },
            period: { from: now - 259200000, to: now - 172800000 }, tables: [{ name: 'observations', count: 9 }, { name: 'cycle_assessments', count: 3 }],
            impact: { direct: 9, dependent: 3, retained: 0, categories: [{ name: 'observations', count: 9, from: now - 259200000, to: now - 172800000, undated: 0 },
              { name: 'cycle_assessments', count: 3, from: now - 172800000, to: now - 86400000, undated: 0 }] } };
          recovery = { ...recovery, busy: false, preview: revision ? revisionResult : correction ? null : preview,
            job: { ...recovery.job, status: 'complete', result: revision || correction ? revisionResult : preview } };
        }, 100);
        return json(202, { ...recovery, peer });
      }
      if(request.url.startsWith('/api/energy-audits')) { if(request.method==='GET') energyReads++; else energyRefreshes++; }
      if((request.url==='/api/recording-overview'||request.url.startsWith('/api/energy-audits'))&&request.method==='POST'){
        const chunks=[];for await(const chunk of request)chunks.push(chunk);
        const body=JSON.parse(Buffer.concat(chunks));
        assert.deepEqual(Object.keys(body),['action']);assert(['measure','refresh','cancel'].includes(body.action));
        const result=await fetch(`${upstream}${request.url}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
        return json(result.status,await result.json());
      }
      assert.equal(request.method, 'GET', 'Only synthetic recovery actions and read-only diagnostics are accepted');
      const result = await fetch(`${upstream}${request.url}`);
      const headers = Object.fromEntries([...result.headers].filter(([key]) => !['content-length', 'content-encoding', 'transfer-encoding', 'connection'].includes(key)));
      if (request.url === '/api/status') {
        const status = await result.json(); status.topology = topology; status.pair = peer; status.webAccess = { ...status.webAccess, role: admin ? 'admin' : 'family' };
        response.writeHead(result.status, headers); response.end(JSON.stringify(status));
      } else { response.writeHead(result.status, headers); response.end(Buffer.from(await result.arrayBuffer())); }
    } catch (error) { errors.push(error.message); if (!response.headersSent) json(500, { error: 'Synthetic fixture failed.' }); else response.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const profile = join(directory, 'chromium');
  browser = spawn(process.env.STMQ_CHROME_BIN ?? '/opt/google/chrome/chrome', ['--headless', '--no-sandbox', '--disable-gpu', '--no-first-run',
    '--disable-background-networking', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let port, launchError; browser.on('error', error => { launchError = error; });
  for (let i = 0; i < 200 && !port; i++) { if (launchError) throw launchError; try { port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); } catch {} if (!port) await pause(30); }
  assert(port);
  const target = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' }).then(value => value.json());
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  socket.onmessage = event => { const message = JSON.parse(event.data);
    if (message.id) { const task = pending.get(message.id); if (!task) return; pending.delete(message.id); clearTimeout(task.timer);
      message.error ? task.reject(new Error(message.error.message)) : task.resolve(message.result);
    } else if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++sequence, timer = setTimeout(() => reject(new Error(`Timeout ${method}`)), 20000);
    pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params })); });
  const evaluate = async expression => { const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails)); return result.result.value; };
  const until = async expression => { for (let i = 0; i < 300; i++) { if (await evaluate(`Boolean(document.body && (${expression}))`)) return; await pause(30); } throw Error(`UI did not settle: ${expression}; ${errors.join('; ')}`); };
  const $ = id => `document.getElementById(${JSON.stringify(id)})`;
  const click = id => evaluate(`${$(id)}.click(); true`);
  const accept = async () => { await until("document.querySelector('.confirmation-dialog[open]') !== null"); await evaluate("document.querySelector('.confirmation-dialog[open] .confirmation-actions button:last-child').click(); true"); };
  const key = async (key, code) => { await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: code, ...(key==='Enter'?{text:'\r',unmodifiedText:'\r'}:{}) }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: code }); };
  const capture = async name => {
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(screenshots, `${name}.png`), Buffer.from(shot.data, 'base64'), { mode: 0o600 });
  };
  const reviewLayouts = async name => {
    for (const width of [1440, 390, 320]) for (const theme of ['dark', 'light']) {
      await send('Emulation.setDeviceMetricsOverride', { width, height: width === 320 ? 568 : 900, deviceScaleFactor: 1, mobile: false });
      await evaluate(`document.documentElement.dataset.theme='${theme}';true`);
      assert.deepEqual(await evaluate(`(${uiSpacingFailures.toString()})()`), [], `${name}: card and window padding stays separate from nested folds`);
      if (name === 'revision-review') await evaluate(`${$('history-recovery-review')}.scrollIntoView({block:'end'});true`);
      assert.equal(await evaluate("(() => { const b=document.querySelector('.history-recovery-body'); return b.scrollWidth <= b.clientWidth; })()"), true, `${name} fits the dialog`);
      await capture(`${name}-${width}-${theme}`);
    }
  };
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}` });
  await until("document.body.dataset.authenticated === 'true'");
  assert.equal(await evaluate(`${$('history-recovery-open')}.checkVisibility()`), false, 'Recovery does not escape the closed recording fold');
  await evaluate(`${$('recording-details')}.open = true; true`);
  assert.equal(await evaluate(`${$('recording-growth-retained')}.textContent`), 'Not checked', 'Opening Recording details alone leaves the full inventory lazy');
  assert.equal(energyReads,0,'Energy history stays lazy until its own fold opens');
  await evaluate(`${$('energy-audit-details')}.open=true;true`);
  await until(`${$('energy-audit-message')}.textContent.startsWith('Last checked:')`);
  assert.equal(await evaluate(`!!${$('energy-audit-details')}.querySelector('progress')`),false);
  const firstEnergy = energyReads;
  await pause(4300);
  assert.equal(energyReads,firstEnergy,'Completed checks do not poll or start repeated work');
  await evaluate(`${$('energy-check-period-four-weeks')}.click();true`);
  await until(`${$('energy-audit-message')}.textContent.startsWith('Last checked:')`);
  assert(energyReads>firstEnergy,'A period change requests its own check');
  await evaluate(`${$('energy-audit-refresh')}.click();true`);
  await until(`${$('energy-audit-message')}.textContent.startsWith('Last checked:') && !${$('energy-audit-refresh')}.disabled`);
  assert.equal(energyRefreshes,1,'Explicit refresh reaches the current read-only action');
  await evaluate(`${$('energy-audit-details')}.open=false;true`);

  await evaluate(`${$('recording-disk-card')}.open = true; true`);
  await until(`${$('recording-overview-message')}.textContent.includes('Dataset descriptions')`);
  await evaluate(`${$('recording-overview-refresh')}.click(); true`);
  await until(`${$('recording-growth-inventoryAt')}.textContent.includes('Retained adaptive payload estimate')`);
  await evaluate(`${$('recording-disk-card')}.open = false; true`);
  assert.equal(await evaluate(`${$('recording-overview-details')}.open`), false, 'Storage inventory does not unfold Other recorded data');
  assert.equal(await evaluate(`${$('history-recovery-open')}.checkVisibility()`), false, 'Opening recording details leaves recovery inside its own closed fold');
  assert.equal(await evaluate(`${$('history-recovery-open')}.closest('details').id`), 'history-recovery-details');
  for (const width of [1440, 320]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await evaluate(`${$('recording-details')}.scrollIntoView({block:'start'});true`);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'Folded recording tools fit the viewport');
    await capture(`recording-folded-${width}`);
  }
  await evaluate(`${$('recording-backup-card')}.open = true; ${$('database-export-details')}.open = true; ${$('database-verification-details')}.open = true; ${$('history-recovery-details')}.open = true; ${$('history-recovery-open')}.focus(); true`);
  for (const width of [1440, 768, 390, 320]) for (const theme of ['dark', 'light']) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await evaluate(`document.documentElement.dataset.theme='${theme}';true`);
    await evaluate(`${$('history-recovery-details')}.scrollIntoView({block:'center'});true`);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'Expanded recovery launcher fits');
    assert.equal(await evaluate("(() => { const body=document.querySelector('#history-recovery-details .recording-task-overview'),description=body.querySelector('p').getBoundingClientRect(),button=body.querySelector('button').getBoundingClientRect(),row=body.getBoundingClientRect();return innerWidth>640?Math.abs(button.right-row.right)<2&&Math.abs(button.top-description.top)<2:Math.abs(button.left-description.left)<2&&button.top>=description.bottom; })()"),true,'Recovery aligns its action with the overview on desktop and stacks it beneath the description on mobile');
    assert.equal(await evaluate("(() => {const buttons=['history-recovery-open','database-verification-start'].map(id=>document.getElementById(id).getBoundingClientRect());return buttons.every(b=>b.height>=44&&Math.abs((innerWidth>640?b.right:b.left)-(innerWidth>640?buttons[0].right:buttons[0].left))<2&&Math.abs(b.height-buttons[0].height)<2);})()"),true,'History tools share the same action alignment and touch target height');
    await capture(`recording-recovery-expanded-${width}-${theme}`);
  }
  assert.equal(await evaluate('document.activeElement.id'), 'history-recovery-open', 'Recording opener receives keyboard focus');
  await until(`!${$('database-verification-start')}.disabled`);
  await evaluate(`window.verificationFlashes=[];window.verificationWatcher=new MutationObserver(records=>window.verificationFlashes.push(...records.map(r=>r.attributeName)));window.verificationWatcher.observe(${$('database-verification-start')},{attributes:true,attributeFilter:['disabled']});true`);
  const verificationBeforePolling = verificationReads;
  await pause(4300);
  assert(verificationReads >= verificationBeforePolling + 2, 'Verification has polled repeatedly');
  assert.deepEqual(await evaluate('window.verificationWatcher.disconnect();window.verificationFlashes'), [], 'Background verification reads never flash the button disabled');
  await key('Enter', 13);
  await until(`${$('history-recovery-dialog')}.open`);
  assert.equal(await evaluate('document.activeElement.id'), 'history-recovery-close');
  assert.equal(await evaluate("document.querySelectorAll('#history-recovery-dialog').length"), 1);
  assert.equal(await evaluate(`${$('history-recovery-history')}.checkVisibility()`), false, 'New recovery starts without the previous-recovery list');
  await until(`${$('history-recovery-source')}.options.length === 2`);
  assert.equal(await evaluate(`${$('history-recovery-full-verification')}.tagName`), 'SELECT');
  assert.equal(await evaluate(`${$('history-recovery-full-verification')}.value`), 'standard');
  await evaluate(`${$('history-recovery-source')}.value='backup-fixture'; ${$('history-recovery-source')}.dispatchEvent(new Event('change',{bubbles:true}));true`);
  assert.equal(await evaluate(`${$('history-recovery-check')}.disabled`), true);
  await click('history-recovery-installation-confirm'); await click('history-recovery-check');
  await until(`!${$('history-recovery-apply')}.hidden && !${$('history-recovery-apply')}.disabled`);
  assert.match(await evaluate(`${$('history-recovery-preview')}.textContent.replace(/\\s+/g, ' ')`), /Observations:\s*57/);
  assert.match(await evaluate(`${$('history-recovery-preview')}.innerText`), /History date ranges/);
  assert.match(await evaluate(`${$('history-recovery-preview')}.innerText`), /Backup exported by application version 0.9.5/);
  assert.equal(await evaluate("document.querySelector('.history-recovery-coverage details').open"), false);
  await evaluate("document.querySelector('.history-recovery-coverage details').open=true;true");
  assert.match(await evaluate(`${$('history-recovery-preview')}.innerText`), /Charger 2 energy/);
  assert.equal(await evaluate("document.querySelector('[data-recovery-section=availability-diagnostics]').open"),false,'Availability diagnostics start collapsed');
  assert.equal(await evaluate("document.querySelector('.history-recovery-outages').children.length"),1,'28 retained messages do not inflate the energy-gap list');
  assert.doesNotMatch(await evaluate("document.querySelector('[data-recovery-section=energy-gaps]').textContent"),/Retained|duration unknown/);
  await evaluate("document.querySelector('[data-recovery-section=availability-diagnostics]').open=true;document.querySelector('[data-recovery-section=diagnostic-0]').open=true;document.querySelector('[data-recovery-section=diagnostic-0] summary').focus();document.querySelector('[data-recovery-section=diagnostic-0]').dataset.beforeRefresh='yes';true");
  assert.match(await evaluate("document.querySelector('[data-recovery-section=diagnostic-0]').innerText"),/Retained messages · 28 records/);
  assert.match(await evaluate("document.querySelector('[data-recovery-section=diagnostic-0]').innerText"),/duration unknown/);
  assert.equal(await evaluate("document.querySelectorAll('[data-recovery-section=diagnostic-0] .history-recovery-diagnostic-signals li').length"),28);
  assert.match(await evaluate("document.querySelector('[data-recovery-section=diagnostic-1]').innerText"),/250 ms apart/,'Same formatted endpoints preserve a known subsecond report span');
  assert.doesNotMatch(await evaluate("document.querySelector('[data-recovery-section=availability-diagnostics]').textContent"),/potential coverage|No relevant usable source records|master outages/);
  await evaluate(`window.reloadPollFrames=[];window.reloadPollActive=true;requestAnimationFrame(function sample(){const b=${$('history-recovery-refresh')},r=b.getBoundingClientRect();window.reloadPollFrames.push([b.textContent,b.disabled,r.width,r.height]);if(window.reloadPollActive)requestAnimationFrame(sample);});true`);
  const readsBeforePolling = recoveryReads;
  await pause(4300);
  assert(recoveryReads >= readsBeforePolling + 2, 'The recovery dialog has polled repeatedly');
  const reloadFrames = await evaluate('window.reloadPollActive=false;window.reloadPollFrames');
  assert(reloadFrames.length > 2);
  assert(reloadFrames.every(frame => frame[0] === 'Reload results' && frame[1] === false
    && frame[2] === reloadFrames[0][2] && frame[3] === reloadFrames[0][3]), 'Automatic refresh preserves the reload label, enabled state and dimensions in every frame');
  const readsBeforeRefresh = recoveryReads;
  const checksBeforeRefresh = requests.filter(item => item.action === 'check').length;
  assert.equal(await evaluate(`${$('history-recovery-refresh')}.textContent`), 'Reload results');
  await click('history-recovery-refresh');
  for (let i = 0; i < 200 && recoveryReads === readsBeforeRefresh; i++) await pause(30);
  assert(recoveryReads > readsBeforeRefresh, 'The report refresh reached the synthetic API');
  assert.equal(requests.filter(item => item.action === 'check').length, checksBeforeRefresh, 'Reload never runs a new source check');
  assert.equal(await evaluate("!!document.querySelector('[data-before-refresh]')"), true, 'An unchanged report retains its existing DOM');
  assert.equal(await evaluate("document.querySelector('[data-recovery-section=energy-gaps]').open"), true, 'Refreshing the same report preserves expanded energy gaps');
  assert.equal(await evaluate("document.querySelector('[data-recovery-section=availability-diagnostics]').open"),true);
  assert.equal(await evaluate("document.querySelector('[data-recovery-section=diagnostic-0]').open"),true,'Refreshing preserves the nested signal disclosure');
  assert.equal(await evaluate("document.activeElement.closest('details').dataset.recoverySection"),'diagnostic-0','Refreshing preserves nested summary focus');
  assert.doesNotMatch(await evaluate(`${$('history-recovery-preview')}.textContent`), /master|mirroring/);
  for (const width of [1440, 768, 390, 320]) for (const theme of ['dark', 'light']) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: width === 320 ? 568 : 900, deviceScaleFactor: 1, mobile: false });
    await evaluate(`document.documentElement.dataset.theme='${theme}';true`);
    const geometry = await evaluate(`(() => { const d=${$('history-recovery-dialog')}, b=d.getBoundingClientRect();return {width:innerWidth,page:document.documentElement.scrollWidth,dialog:d.clientWidth,content:d.scrollWidth,left:b.left,right:b.right}; })()`);
    layouts.push({ width, theme, ...geometry });
    assert(geometry.content <= geometry.dialog + 1 && geometry.left >= 0 && geometry.right <= width + 1, `${width}px ${theme}: modal fits`);
    assert.equal(await evaluate("(() => { const b=document.querySelector('.history-recovery-body'); return b.scrollWidth <= b.clientWidth; })()"), true, 'Review content has no horizontal scrolling');
    assert.equal(await evaluate(`${$('history-recovery-close')}.getBoundingClientRect().bottom <= innerHeight`), true, 'Close stays visible on short screens');
    const shot = await send('Page.captureScreenshot', { format: 'png' }); await writeFile(join(screenshots, `${width}-${theme}.png`), Buffer.from(shot.data, 'base64'), { mode: 0o600 });
    await evaluate("document.querySelector('.history-recovery-ranges').scrollIntoView({block:'start'});true");
    await capture(`coverage-ranges-${width}-${theme}`);
    await evaluate("document.querySelector('.history-recovery-outages').scrollIntoView({block:'start'});true");
    await capture(`coverage-outages-${width}-${theme}`);
    await evaluate("document.querySelector('[data-recovery-section=diagnostic-0]').open=false;document.querySelector('[data-recovery-section=availability-diagnostics]').scrollIntoView({block:'start'});true");
    await capture(`availability-diagnostics-${width}-${theme}`);
    await evaluate("document.querySelector('[data-recovery-section=diagnostic-0]').open=true;true");
    assert.equal(await evaluate("(() => { const b=document.querySelector('.history-recovery-body'); return b.scrollWidth <= b.clientWidth; })()"),true,'Expanded grouped diagnostics fit without horizontal scrolling');
    await capture(`availability-signals-${width}-${theme}`);
    await evaluate("document.querySelector('.history-recovery-body').scrollTop=0;true");
    if (width === 320) {
      await evaluate(`${$('history-recovery-apply')}.scrollIntoView({block:'end'});true`);
      assert.equal(await evaluate(`${$('history-recovery-close')}.getBoundingClientRect().top >= 0`), true, 'Header remains available while reviewing a long result');
      await capture(`review-scrolled-${theme}`);
      await evaluate("document.querySelector('.history-recovery-body').scrollTop=0;true");
    }
  }
  await key('Tab', 9); assert.equal(await evaluate(`${$('history-recovery-dialog')}.contains(document.activeElement)`), true, 'Tab remains within native modal');
  await key('Escape', 27); await until(`!${$('history-recovery-dialog')}.open`);
  assert.equal(await evaluate('document.activeElement.id'), 'history-recovery-open');
  await click('history-recovery-open'); await until(`${$('history-recovery-dialog')}.open && !${$('history-recovery-apply')}.disabled`);
  await click('history-recovery-apply'); await accept();
  await until(`${$('history-recovery-status')}.textContent.includes('Rebuilding')`);
  assert.equal(await evaluate(`${$('history-recovery-progress')}.value`), 250000);
  assert.equal(await evaluate(`${$('history-recovery-progress')}.max`), 1000000);
  assert.match(await evaluate(`${$('history-recovery-progress-detail')}.textContent`), /250,000 of 1,000,000 entries/);
  assert.match(await evaluate(`${$('history-recovery-timing')}.textContent`), /Elapsed 2m/);
  await reviewLayouts('running-progress');
  for (const [phase, label] of [['validating', 'Validating'], ['snapshotting', 'Preparing a consistent copy'],
    ['importing', 'Recovering'], ['projecting', 'Preparing corrected history'], ['catching-up', 'Catching up'], ['publishing', 'Publishing']]) {
    recovery.job.progress = { phase, processed: 500000, updatedAt: Date.now() };
    await click('history-recovery-refresh'); await until(`${$('history-recovery-status')}.textContent.includes(${JSON.stringify(label)})`);
    assert.equal(await evaluate(`${$('history-recovery-progress')}.hasAttribute('value')`), false, 'Unknown phase totals never reuse an earlier fraction');
    await click('history-recovery-tab-history'); await click('history-recovery-tab-recover');
    assert.equal(await evaluate(`${$('history-recovery-close')}.disabled`), false);
  }
  recovery.job.progress = { phase: 'rebuilding', processed: 750000, total: 1000000, unit: 'entries', updatedAt: Date.now() };
  await click('history-recovery-close');
  assert.equal(recovery.job.status, 'running');
  await send('Page.reload'); await until("document.body.dataset.authenticated === 'true'");
  await evaluate(`${$('recording-details')}.open=true;${$('history-recovery-details')}.open=true;true`);
  await until(`${$('history-recovery-summary')}.textContent.includes('Rebuilding')`);
  assert.equal(await evaluate(`${$('history-recovery-summary')}.checkVisibility()`),true,'Running recovery progress remains visible in its history tool');
  assert.equal(await evaluate(`${$('history-recovery-dialog')}.open`), false, 'Reload discovers progress without opening a modal');
  await click('history-recovery-open'); await until(`${$('history-recovery-status')}.textContent.includes('Rebuilding')`);
  assert.equal(requests.filter(item => item.action === 'recover').length, 1);
  recovery = { ...recovery, busy: false, job: { ...recovery.job, status: 'complete', result: { status: 'complete', counts: { missing: 12, conflicts: 2, duplicates: 42, skipped: 1 }, imported: 12, model: { status: 'rebuilt' } } } };
  await click('history-recovery-refresh'); await until(`${$('history-recovery-preview')}.innerText.replace(/\\s+/g, ' ').includes('Recovered entries: 12')`);
  await click('history-recovery-tab-history');
  assert.equal(await evaluate(`${$('history-recovery-source-section')}.checkVisibility()`), false, 'Previous recoveries is separate from selecting a new source');
  await reviewLayouts('previous-recoveries');
  assert.match(await evaluate(`${$('history-recovery-operations')}.textContent`), /9 records accepted.*Recorded dates/);
  await evaluate(`${$('history-recovery-revision-verification')}.value='full';${$('history-recovery-revision-verification')}.dispatchEvent(new Event('change',{bubbles:true}));true`);
  await evaluate(`${$('history-recovery-operations')}.querySelector('button').click();true`);
  await until(`!${$('history-recovery-revision-apply')}.hidden && !${$('history-recovery-revision-apply')}.disabled`);
  assert.match(await evaluate(`${$('history-recovery-preview')}.textContent`), /Affected records: 12/);
  assert.match(await evaluate(`${$('history-recovery-preview')}.textContent`), /Originally recovered dates.*9 records from this recovery.*3 records dependent.*Affected dates/);
  assert.equal(requests.findLast(item => item.action === 'review-revert').verifyWithFullSnapshot, true);
  await reviewLayouts('revision-review');
  await click('history-recovery-revision-apply'); await accept();
  await until(`${$('history-recovery-operations')}.textContent.includes('Review restore')`);
  await evaluate(`${$('history-recovery-operations')}.querySelector('button').click();true`);
  await until(`${$('history-recovery-revision-apply')}.textContent==='Restore recovery' && !${$('history-recovery-revision-apply')}.disabled`);
  await click('history-recovery-revision-apply'); await accept();
  await until(`${$('history-recovery-operations')}.textContent.includes('Review revert')`);
  assert.deepEqual(requests.filter(item => ['revert','restore'].includes(item.action)).map(item => [item.action,item.confirmed]), [['revert',true],['restore',true]]);
  await click('history-recovery-earlier'); await until(`${$('history-recovery-earlier')}.hidden && !${$('history-recovery-newest')}.hidden`);
  await click('history-recovery-refresh'); assert.equal(await evaluate(`${$('history-recovery-newest')}.hidden`), false);
  await click('history-recovery-newest');
  await click('history-recovery-tab-recover');
  await evaluate(`${$('history-recovery-source')}.value='upload'; ${$('history-recovery-source')}.dispatchEvent(new Event('change',{bubbles:true}));true`);
  const uploadPath = join(directory, 'synthetic.sqlite'); await writeFile(uploadPath, 'SQLite format 3\0synthetic browser fixture', { mode: 0o600 });
  const { root } = await send('DOM.getDocument'); const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '#history-recovery-file' });
  await send('DOM.setFileInputFiles', { nodeId, files: [uploadPath] });
  await until(`${$('history-recovery-source')}.value==='upload-fixture'`);
  assert.equal(await evaluate(`${$('history-recovery-installation-confirm')}.checked`), false);
  assert.equal(await evaluate(`${$('history-recovery-check')}.disabled`), true);
  recovery.sources.push({ id: 'second-upload-fixture', kind: 'upload', label: 'Uploaded database', available: true, createdAt: now, bytes: 64 });
  await click('history-recovery-refresh');
  await until(`${$('history-recovery-source')}.options.length===4`);
  const uploadLabels = JSON.parse(await evaluate(`JSON.stringify([...${$('history-recovery-source')}.options].filter(o=>o.value.includes('upload-fixture')).map(o=>o.textContent))`));
  assert.equal(new Set(uploadLabels).size, 2, 'Retained uploads have distinguishable labels even at the same receipt time');
  assert(uploadLabels.every(label => label.includes('received') && label.includes('copy ')));
  assert.equal(await evaluate(`${$('history-recovery-source')}.value`), 'upload-fixture', 'Refreshing labels preserves the selected source identity');
  await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 800, deviceScaleFactor: 1, mobile: false });
  await evaluate(`${$('history-recovery-source')}.parentElement.querySelector('.app-select-trigger').click();true`);
  assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'), true, 'Dated upload choices fit the narrow viewport');
  await evaluate(`${$('history-recovery-source')}.parentElement.querySelector('.app-select-trigger').click();true`);
  await click('history-recovery-close');
  await evaluate(`${$('recording-backup-card')}.open=true;${$('database-export-details')}.open=true;true`);
  await click('database-export-save');
  await until(`!${$('database-export-progress')}.hidden && ${$('database-export-detail')}.textContent.includes('Elapsed')`);
  assert.equal(await evaluate(`${$('database-export-progress')}.hasAttribute('value')`), false);
  await click('history-recovery-open'); await until(`${$('history-recovery-dialog')}.open`);
  await click('history-recovery-close');
  assert.equal(await evaluate(`${$('database-export-save')}.disabled`), true);
  assert(finishExport); finishExport();
  await until(`${$('database-export-message')}.textContent.includes('Database copy saved on the server')`);
  assert.equal(await evaluate(`${$('database-export-progress')}.hidden`), true);
  topology = 'pair'; peer = { nodeId: '22222222-2222-4222-8222-222222222222', role: 'master', canControl: true, busy: false, peer: { reachable: true, role: 'slave' }, vip: { owned: true },
    actions: { 'check-recovery': true, recover: false, rejoin: false }, recovery: { state: 'ready', donorRole: 'slave', preview } };
  recovery.sources.unshift({ id: 'peer', kind: 'peer', label: 'Paired computer', available: true });
  await send('Page.reload'); await until(`${$('pairing-panel')} && !${$('pairing-panel')}.hidden`);
  await evaluate(`${$('pairing-details')}.open=true; ${$('pairing-history-recovery')}.click();true`);
  await until(`${$('history-recovery-dialog')}.open && ${$('history-recovery-source')}.value==='peer'`);
  await until(`${$('history-recovery-preview')}.textContent.includes('No recovery needed')`);
  assert.match(await evaluate(`${$('history-recovery-status')}.textContent`), /Valid slave snapshot/);
  assert.equal(await evaluate(`${$('history-recovery-state')}.textContent`), 'No recovery needed');
  assert.doesNotMatch(await evaluate(`${$('history-recovery-status')}.textContent`), /before recovering|History recovery complete/);
  assert.equal(await evaluate("[...document.querySelectorAll('#history-recovery-details button, #history-recovery-dialog button, #pairing-panel button')].some(button => /(?:…|\\.\\.\\.)$/.test(button.textContent.trim()))"), false, 'Recovery and pairing actions use complete labels without ellipses');
  assert.equal(await evaluate(`${$('history-recovery-apply')}.hidden`), true);
  assert.equal(await evaluate(`${$('pairing-rejoin')}.disabled`), true);
  assert.equal(await evaluate(`${$('history-recovery-peer')}.hidden`), true, 'Normal mirroring has no replacement decision');
  assert.equal(await evaluate("document.querySelector('.history-recovery-outcome').dataset.tone"), 'success');
  assert.equal(await evaluate("document.querySelector('.history-recovery-outcome-icon').getAttribute('aria-hidden')"), 'true', 'Visual cue has an accessible text equivalent');
  await reviewLayouts('normal-slave-check');
  assert.equal(await evaluate("document.querySelectorAll('dialog#history-recovery-dialog').length"), 1);
  await click('history-recovery-close'); await until("document.activeElement.id === 'pairing-history-recovery'");
  const checkpoint = sequence => ({ sequence, hash: 'a'.repeat(64), databaseId: '11111111-1111-4111-8111-111111111111' });
  peer = { ...peer, recovery: { ...peer.recovery, preview: { ...preview, coverage: undefined, sourceSoftware: undefined,
    incremental: { records: 57, base: checkpoint(10), checkpoint: checkpoint(15) }, sourceSummary: { checkedAt: now,
      categories: [{ name: 'temperatures', count: 42, from: now - 3600000, to: now - 1000, undated: 0 },
        { name: 'energy', count: 15, from: now - 7200000, to: now - 1000, undated: 0 }] } } } };
  await send('Page.reload'); await until(`${$('pairing-panel')} && !${$('pairing-panel')}.hidden`);
  await evaluate(`${$('pairing-details')}.open=true;${$('pairing-history-recovery')}.click();true`);
  await until(`${$('history-recovery-preview')}.textContent.includes('Changes since the shared checkpoint')`);
  assert.match(await evaluate(`${$('history-recovery-preview')}.textContent`), /Changes since the shared checkpoint.*Changed source records.*Temperatures.*42.*Recorded energy.*15/s);
  assert.doesNotMatch(await evaluate(`${$('history-recovery-preview')}.textContent`), /History date ranges|Recorded energy gaps/);
  await reviewLayouts('incremental-source-check');
  peer = { ...peer, recovery: { ...peer.recovery, preview: { ...peer.recovery.preview,
    tables: preview.tables.map(row => ({ ...row, count: 0 })),
    donorDigest: checkpoint(15).hash, incremental: { records: 0, base: checkpoint(15), checkpoint: checkpoint(15) },
    sourceSummary: { checkedAt: now, categories: [{ name: 'temperatures', count: 0 }, { name: 'energy', count: 0 }] } } } };
  await click('history-recovery-refresh');
  await until(`${$('history-recovery-preview')}.textContent.includes('This result does not mean the database is empty')`);
  assert.match(await evaluate(`${$('history-recovery-preview')}.textContent`), /No recovery needed.*Changes since the shared checkpoint.*No changed history records to review/s);
  assert.equal(await evaluate("document.querySelector('[data-recovery-section=inventory]') === null"), true, 'An empty incremental check does not show a misleading zero database inventory');
  await reviewLayouts('unchanged-slave-check');
  await click('history-recovery-close');
  const normalPeer = peer;
  peer = { ...normalPeer, peer: { reachable: true, role: 'protected' }, actions: { 'check-recovery': true, recover: true, rejoin: true },
    recovery: { ...normalPeer.recovery, donorRole: 'protected', preview: { ...normalPeer.recovery.preview,
      donorDigest: 'b'.repeat(64), incremental: { records: 0, base: checkpoint(15), checkpoint: { ...checkpoint(16), hash: 'b'.repeat(64) } } } } };
  await send('Page.reload'); await until(`${$('pairing-panel')} && !${$('pairing-panel')}.hidden`);
  await evaluate(`${$('pairing-details')}.open=true;${$('pairing-history-recovery')}.click();true`);
  await until(`${$('history-recovery-preview')}.textContent.includes('Changes can include deletions')`);
  assert.equal(await evaluate(`${$('history-recovery-apply')}.hidden`), false, 'Deletion-only changes still require an explicit recovery decision');
  assert.equal(await evaluate(`${$('pairing-rejoin')}.textContent`), 'Resume without recovery');
  assert.doesNotMatch(await evaluate(`${$('history-recovery-preview')}.textContent`), /No additional history to recover|counts are unavailable|Check the source again/);
  await reviewLayouts('deletion-only-protected-check');
  await click('history-recovery-close');
  peer = { ...normalPeer, peer: { reachable: true, role: 'protected', reason: 'snapshot_verification_failed' },
    recovery: { ...normalPeer.recovery, donorRole: 'protected' }, actions: { 'check-recovery': true, recover: false, rejoin: true } };
  await send('Page.reload'); await until(`${$('pairing-panel')} && !${$('pairing-panel')}.hidden`);
  await evaluate(`${$('pairing-details')}.open=true;${$('pairing-history-recovery')}.click();true`);
  await until(`${$('history-recovery-preview')}.textContent.includes('No additional history to recover')`);
  assert.equal(await evaluate(`${$('history-recovery-tab-recover')}.textContent`), 'Review source');
  assert.equal(await evaluate("[...document.querySelectorAll('#history-recovery-dialog button, #pairing-panel button')].some(button => button.checkVisibility() && button.textContent.trim() === 'Recover history')"), false, 'A checked empty source has no visible Recover history button');
  assert.equal(await evaluate(`${$('pairing-history-recovery')}.textContent`), 'Review history');
  assert.equal(await evaluate(`${$('history-recovery-apply')}.hidden`), true);
  assert.equal(await evaluate(`${$('pairing-rejoin')}.textContent`), 'Resume mirroring');
  assert.equal(await evaluate(`${$('pairing-rejoin')}.disabled`), false);
  assert.equal(await evaluate(`${$('pairing-rejoin-storage')}.hidden`), true);
  assert.match(await evaluate(`${$('pairing-sync')}.textContent`), /paused after a failed database check/);
  assert.match(await evaluate(`${$('history-recovery-status')}.textContent`), /paused after a failed database check/);
  assert.doesNotMatch(await evaluate(`${$('history-recovery-review')}.textContent+${$('history-recovery-peer')}.textContent`), /unmatched|divergent|skipped|discard|not yet been assessed/i);
  await evaluate(`${$('pairing-rejoin')}.focus();true`);
  await pause(2400);
  assert.equal(await evaluate('document.activeElement.id'), 'pairing-rejoin', 'Quiet polling keeps focus on empty-source resume');
  assert.equal(await evaluate(`${$('pairing-rejoin')}.textContent`), 'Resume mirroring');
  await reviewLayouts('unchanged-protected-check');
  await click('pairing-rejoin'); await until("document.querySelector('.confirmation-dialog[open]') !== null");
  const message = await evaluate("document.querySelector('.confirmation-dialog[open]').textContent");
  assert.match(message, /No additional history needs recovery.*Verify the other computer.*transaction checkpoint is confirmed/);
  assert.doesNotMatch(message, /skip|discard|unmatched|divergent|retained/i);
  await capture('unchanged-protected-resume-confirmation');
  await accept();
  await until(`${$('history-recovery-preview')}.textContent.includes('Mirroring resumed')`);
  assert.equal(requests.at(-1).action, 'rejoin'); assert.equal(requests.at(-1).discardUnrecovered, undefined);
  assert.doesNotMatch(await evaluate(`${$('history-recovery-preview')}.textContent`), /unmatched|divergent|skipped|discard/i);
  await reviewLayouts('unchanged-protected-resumed');
  await click('history-recovery-close');
  peer = normalPeer;
  peer = { ...peer, peer: { reachable: true, role: 'slave', sync: { state: 'error', error: 'database_algorithm_mismatch' } } };
  await send('Page.reload'); await until(`${$('pairing-panel')} && !${$('pairing-panel')}.hidden`);
  await evaluate(`${$('pairing-details')}.open=true; ${$('pairing-history-recovery')}.click();true`);
  await until(`${$('history-recovery-dialog')}.open && ${$('history-recovery-state')}.textContent==='Database incompatible'`);
  assert.equal(await evaluate(`${$('history-recovery-notice')}.dataset.tone`), 'attention');
  assert.equal(await evaluate(`${$('history-recovery-state-icon')}.textContent`), '!');
  assert.match(await evaluate(`${$('history-recovery-status')}.textContent`), /different learning algorithm/);
  assert.equal(await evaluate("document.querySelector('.history-recovery-outcome').dataset.tone"), 'attention', 'Current failure cannot look like a successful current check');
  await capture('slave-error-after-normal-check-320-light');
  await click('history-recovery-close');
  peer = { ...peer, peer: { reachable: true, role: 'protected' },
    recovery: { state: 'error', donorRole: 'protected', donorBytes: 134217728, preview, error: 'database_algorithm_mismatch' } };
  await send('Page.reload'); await until(`${$('pairing-panel')} && !${$('pairing-panel')}.hidden`);
  await evaluate(`${$('pairing-details')}.open=true; ${$('pairing-history-recovery')}.click();true`);
  await until(`${$('history-recovery-dialog')}.open && ${$('history-recovery-state')}.textContent==='Database incompatible'`);
  assert.equal(await evaluate(`${$('history-recovery-preview')}.hidden`), true, 'A failed recheck cannot retain a successful-looking review');
  assert.match(await evaluate(`${$('history-recovery-status')}.textContent`), /different learning algorithm/);
  assert.equal(await evaluate(`${$('pairing-rejoin')}.disabled`), true);
  assert.match(await evaluate(`${$('pairing-rejoin-help')}.textContent`), /Mirroring stays blocked.*different learning algorithm/);
  assert.match(await evaluate(`${$('pairing-rejoin-storage')}.textContent`), /full database copy.*128 MiB.*accumulate.*no automatic expiry/);
  await reviewLayouts('incompatible-source');
  await click('history-recovery-close');
  await evaluate(`${$('pairing-upgrade-help')}.open=true;${$('pairing-upgrade-help')}.scrollIntoView({block:'start'});true`);
  assert.match(await evaluate(`${$('pairing-upgrade-help')}.innerText`), /Update the slave first.*Hand over here.*confirm its slave role.*mirrors the new master/s);
  for (const width of [1440, 320]) for (const theme of ['dark', 'light']) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await evaluate(`document.documentElement.dataset.theme='${theme}';${$('pairing-upgrade-help')}.scrollIntoView({block:'start'});true`);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true, 'Upgrade guidance fits narrow screens');
    await capture(`upgrade-help-${width}-${theme}`);
  }
  admin = false; await send('Page.reload'); await until("document.body.dataset.authenticated === 'true'");
  await evaluate(`${$('recording-details')}.open=true;${$('history-recovery-details')}.open=true;true`);
  assert.equal(await evaluate(`${$('history-recovery-open')}.disabled`), true);
  const before = requests.length; await click('history-recovery-open'); assert.equal(await evaluate(`${$('history-recovery-dialog')}.open`), false); assert.equal(requests.length, before);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ result: 'history-recovery-browser-passed', layouts, screenshots,
    checks: ['production standalone opener', 'peer same modal and preselection', 'normal comparison cannot recover', 'installation confirmation', 'preview', 'recover with confirmation',
      'nested recording fold', 'aligned history tool actions', 'quiet verification polls', 'stable reload dimensions during automatic refresh', 'energy gaps separate from 28 retained-message diagnostics', 'point duration unknown', 'grouped signal disclosure and focus preserved on refresh',
      'separate recovery/history views', 'close and reopen running job', 'complete result', 'whole operation revert and restore', 'old interrupted recovery', 'earlier pages', 'upload', 'keyboard focus and escape', '320/390/768/1440 both themes', 'short-screen header and scrolled review', 'family restriction',
      'normal slave no-recovery visual cue', 'failed recheck clears prior success', 'incompatible algorithm keeps mirroring blocked', 'exporter version provenance', 'slave-first upgrade guidance',
      'unchanged protected source hides recovery', 'neutral resume confirmation and no discard request', 'verification failure separate from zero changes', 'changed source dates retained', 'quiet empty-source polling keeps focus',
      'deletion-only changes keep known zero history counts and explicit recovery decision',
      'phase counts and elapsed time without ETA', 'navigation during running phases', 'reload discovers server work', 'export preparation stays responsive', 'retained database size and no automatic expiry'] }));
  await send('Browser.close');
} finally {
  socket?.close(); for (const task of pending.values()) clearTimeout(task.timer);
  browser?.kill();
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  await app?.close(); await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
