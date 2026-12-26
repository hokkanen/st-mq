import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/storage/store.js';
import { Engine } from '../src/app/engine.js';
import {controlConfiguration,validateSettings} from '../src/app/config.js';
import publicConfiguration from '../config.json' with {type:'json'};
import { LiveLearning } from '../src/app/live-learning.js';
import { appendLearningRecord } from './helpers/home-learning-fixture.js';
import { committedLearningSample, recordLearningContext, replayLearningJournal, LEARNING_WINDOW_MS as WINDOW }
  from '../src/app/committed-learning.js';

const START = Date.parse('2026-10-01T12:00:00Z');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function fixture(t,{input='mqtt',control={indoorSensorWeights:{indoor_temperature:1}},settings={}}={}) {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-live-learning-'));
  const store = new Store(join(directory, 'synthetic.sqlite'));
  let now = START;
  await store.startWriter();
  let engine;
  await store.runWrite(() => { engine = new Engine({ store, config: {input,settings,control}, clock: () => now }); });
  t.after(async () => {
    engine.beginShutdown({ restore: false });
    await Promise.all([engine.closeFireplace(), engine.charging.close(), engine.garage.close({ restore: false }),
      engine.executor.close({ restore: false })]);
    await store.close(); rmSync(directory, { recursive: true, force: true });
  });
  return { store, engine, advance: (milliseconds = WINDOW) => { now += milliseconds; } };
}

test('an empty persistent installation reaches economic control using shipped coefficients without new training',async t=>{
  const control={...controlConfiguration(publicConfiguration.options.controller),learningTrials:false,
    indoorSensorWeights:{indoor_temperature:1}};
  const {store,engine}=await fixture(t,{input:'providers',control,settings:validateSettings()});
  const commands=[],circulation=[];
  engine.executor.commandTransport={targetIdentity:{tariff:'a'.repeat(64),dhwr:'b'.repeat(64)},
    async publish(batch){commands.push([...batch]);return {status:'mqtt',sent:true,actual:null};},
    async publishDhwr(on){circulation.push(on);return {status:'mqtt',sent:true,actual:null};},async close(){}};
  await store.runWrite(()=>{
    const intervals=Array.from({length:96},(_,i)=>({start:START+i*WINDOW,end:START+(i+1)*WINDOW,
      spotCtPerKwh:i===0?2000:1,unit:'c/kWh',vatIncluded:false}));
    store.setState('provider:market',{fetchedAt:START,intervals});
    store.setState('provider:weather',{issuedAt:START,fetchedAt:START,forecast:[{start:START,end:START+24*3_600_000,
      outdoorC:0,solarRadiationWm2:0,issuedAt:START,fetchedAt:START,source:'synthetic'}]});
    store.setState('contract:providers',{mode:'billing',periods:[{from:0,to:null,marginCtPerKwh:0,taxCtPerKwh:0,
      vatRate:0,tariff:'day-night',transferRates:{vatIncluded:false,dayCtPerKwh:0,nightCtPerKwh:0,winterDayCtPerKwh:0,otherCtPerKwh:0}}]});
    for(const [signal,value]of [['indoor_temperature',21],['outdoor_temperature',0]])engine.ingest({
      source:signal==='outdoor_temperature'?'fmi':'mqtt-temperature',device:'synthetic-room',signal,value,
      unit:'degC',sourceTime:START,receivedAt:START,quality:[],raw:null});
  });
  await engine.update();await engine.initializeCommittedStatus();
  await engine.setAutomation({feature:'home',enabled:true});
  for(let i=0;i<4&&!commands.some(batch=>batch.includes('reduction'));i++){
    await engine.update();
    await engine.heatingPlanning.pending?.promise;
    await engine.update();await engine.dispatchPending;
  }
  assert.ok(commands.some(batch=>batch.includes('reduction')),'Useful execution cannot wait for completed experiments or fitted native samples');
  assert.deepEqual(circulation,[],'A circulation pulse cannot preempt the pending peak-price decision');
  assert.equal(engine.cycles.active()?.plan.trial,false);
  assert.equal(engine.checkpoint.model.trainedAt,null);
  assert.equal(engine.checkpoint.model.validation,null);
  assert.equal(engine.checkpoint.model.initialModel.calibrationId,'thermal-initial-v1');
});

async function rebuildingFixture(t) {
  const f = await fixture(t), { engine } = f;
  const entered = deferred(), release = deferred();
  engine.learningStartupPending = true;
  engine.liveLearning = new LiveLearning({ store: f.store, input: 'mqtt' });
  const calculate = engine.liveLearning.calculate.bind(engine.liveLearning);
  engine.liveLearning.calculate = async (...args) => { entered.resolve(); await release.promise; return calculate(...args); };
  const commands = [];
  engine.executor.commandTransport = { targetIdentity: { tariff: 'a'.repeat(64), dhwr: 'b'.repeat(64) },
    async publish(command) { commands.push(command); return { status: 'mqtt', sent: true }; }, async close() {} };
  await engine.update(); await entered.promise; await engine.initializeCommittedStatus();
  return { ...f, commands, release: async () => { release.resolve(); await engine.startupLearningFlight?.catch(() => {}); } };
}

test('missing model reconstruction keeps committed status and Automatic/Pause available without exposing a prior model', { timeout: 10_000 }, async t => {
  const f = await rebuildingFixture(t), { engine, store } = f;
  try {
    assert.equal(engine.lastLoopCompletedAt, START, 'the conservative control turn completes while replay remains blocked');
    const view = engine.status();
    assert.equal(view.learning.status, 'rebuilding');
    assert.equal(view.learning.adaptive, null);
    assert(view.recording && view.garage && view.charging && view.observations);
    for (const enabled of [true, false]) {
      const edited = await engine.setAutomation({ feature: 'home', enabled });
      assert.equal(edited.automation.home.enabled, enabled);
      assert.equal(edited.learning.adaptive, null);
      assert.equal(store.getState('automation:mqtt').features.home.enabled, enabled);
    }
    await assert.rejects(engine.refreshLearning(), { statusCode: 409 });
    assert.equal(engine.checkpoint, undefined, 'An unfinished replay cannot publish a prior checkpoint');
    assert.equal(f.commands.length, 0, 'Enabling Automatic does not execute economics while rebuilding');
  } finally { await f.release(); }
  assert.equal(engine.learningStartupPending, false);
  assert(engine.status().learning.adaptive?.journalCursor > 0);
  assert.deepEqual(engine.checkpoint, replayLearningJournal(store, 'mqtt', null, { rebuild: true, persistCheckpoint: false }));
});

test('manual reduction and its Pause expiry restore native duty while canonical replay remains held', { timeout: 10_000 }, async t => {
  const f = await rebuildingFixture(t), { engine, store } = f;
  try {
    await store.runWrite(() => engine.setTemporary({ pauseUntil: new Date(START + 60_000).toISOString() }));
    const result = await engine.testHeating({ command: 'reduction' });
    assert.equal(result.status, 'mqtt');
    assert.equal(engine.executor.status().manualRequested?.phase, 'reduction');
    await engine.update(); await engine.dispatchPending;
    assert.equal(engine.executor.status().manualRequested?.phase, 'reduction', 'A valid manual Pause choice remains in force');
    f.advance(61_000);
    await engine.update(); await engine.dispatchPending;
    assert.equal(engine.lastLoopCompletedAt, START + 61_000, 'restoration during rebuilding commits a real control update');
    assert.equal(engine.executor.status().legacyOutstanding, false);
    assert.equal(engine.executor.status().manualRequested, null);
    assert.equal(engine.automationStatus().home.enabled, true, 'Pause expiry restores saved Automatic intent');
    assert.equal(engine.status().learning.adaptive, null);
    assert(f.commands.length >= 2, 'Manual reduction and its normal restoration both reached the transport');
  } finally { await f.release(); }
});

test('Automatic and Pause return a complete view after a live control edit', async t => {
  const { store, engine } = await fixture(t);
  await engine.update();
  engine.executor.commandTransport = { targetIdentity: { tariff: 'a'.repeat(64), dhwr: 'b'.repeat(64) },
    async publish() { return { status: 'mqtt', sent: true }; }, async close() {} };
  for (const enabled of [true, false]) {
    const view = await engine.setAutomation({ feature: 'home', enabled });
    assert.equal(view.automation.home.enabled, enabled);
    assert.equal(view.learning.adaptive.journalCursor, engine.checkpoint.journalCursor);
    assert.equal(store.getState('automation:mqtt').features.home.enabled, enabled);
  }
});

test('learning-only and cancelled worker updates do not renew controller completion', async t => {
  const { engine, advance } = await fixture(t);
  await engine.update(); await engine.startupLearningFlight;
  const completedAt = engine.lastLoopCompletedAt;
  assert.equal(completedAt, START);
  advance(60_000);
  await engine.refreshLearning();
  assert.equal(engine.lastLoopCompletedAt, completedAt);
  await engine.update({ isCurrent: () => false });
  assert.equal(engine.lastLoopCompletedAt, completedAt);
  await engine.update();
  assert.equal(engine.lastLoopCompletedAt, START + 60_000);
});

test('status retains the last complete model and current saved intent during a live update', async t => {
  const { store, engine } = await fixture(t);
  await engine.update(); await engine.initializeCommittedStatus();
  const previous = engine.committedStatus.learning.adaptive;
  engine.executor.commandTransport = { targetIdentity: { tariff: 'a'.repeat(64), dhwr: 'b'.repeat(64) },
    async publish() { return { status: 'mqtt', sent: true }; }, async close() {} };
  const entered = deferred(), release = deferred(), calculate = engine.liveLearning.calculate.bind(engine.liveLearning);
  engine.liveLearning.calculate = async (...args) => { entered.resolve(); await release.promise; return calculate(...args); };
  const change = engine.setAutomation({ feature: 'home', enabled: true });
  change.catch(() => {});
  await entered.promise;
  try {
    assert.equal(engine.latestStatus, null);
    const view = engine.status();
    assert.equal(view.automation.home.enabled, true, 'Saved control intent does not wait for model computation');
    assert.deepEqual(view.learning.adaptive, previous, 'The previous complete model remains available');
    await store.runWrite(() => store.setState('synthetic-priority-during-status', { accepted: true }), { priority: 'control' });
    assert.equal(store.getState('synthetic-priority-during-status').accepted, true);
  } finally { release.resolve(); await change; }
});

test('live worker replays the same ordered inputs, preserves prefixes and reads the same canonical window', async t => {
  const { store, engine } = await fixture(t);
  const worker = engine.liveLearning = new LiveLearning({ store, input: 'mqtt' });
  const sample = at => appendLearningRecord(store, 'mqtt', 'sample', { timestamp: at, indoorC: 21,
    outdoorC: 3, phase: 'normal', regime: 'occupied', quality: [], actualModeKnown: false,
    thermalCompressorDuty: null, thermalAuxKw: null }, { config: engine.control });
  await store.runWrite(() => sample(START - WINDOW));
  const first = await worker.calculate('replay', { config: engine.control });
  assert.deepEqual(first, replayLearningJournal(store, 'mqtt', null, { persistCheckpoint: false }));
  let reply; worker.worker.on('message', message => { if (message.type === 'result') reply = message; });
  assert.strictEqual(await worker.calculate('replay', { config: engine.control }, first), first,
    'an unchanged owned result keeps its identity');
  assert.equal(reply.unchanged, true);
  assert.equal(reply.result, undefined, 'an unchanged model is never sent back to the controller thread');
  await store.runWrite(() => sample(START));
  assert.deepEqual(replayLearningJournal(store, 'mqtt', null,
    { through: first.journalCursor, persistCheckpoint: false }), first, 'bounded replay excludes a later committed suffix');
  const next = await worker.calculate('replay', { config: engine.control }, first);
  assert(next.journalCursor > first.journalCursor);
  assert.deepEqual(next, replayLearningJournal(store, 'mqtt', null, { rebuild: true, persistCheckpoint: false }));
  const options = { at: START, config: engine.control, measurementEpochAt: next.measurementEpochAt };
  assert.deepEqual(await worker.calculate('sample', options), committedLearningSample({ ...options, store, input: 'mqtt' }));
  assert.equal(store.getState('adaptive:mqtt'), null, 'computation has no write authority');
});

test('staged controller update commits complete replay-equivalent learning and reuses it on an unchanged turn', async t => {
  const { store, engine, advance } = await fixture(t);
  await engine.update();
  assert(engine.latestStatus);
  const first = engine.checkpoint;
  assert(first.journalCursor > 0);
  assert.deepEqual(first, replayLearningJournal(store, 'mqtt', null, { rebuild: true, persistCheckpoint: false }));
  assert.deepEqual(store.getState('adaptive:mqtt'), first);
  await engine.update();
  assert.strictEqual(engine.checkpoint, first);
  advance(); await engine.update();
  assert(engine.checkpoint.journalCursor > first.journalCursor);
  assert.deepEqual(engine.checkpoint, replayLearningJournal(store, 'mqtt', null, { rebuild: true, persistCheckpoint: false }));
});

test('an urgent durable save proceeds while a learning result is pending and changed instructions get a fresh control turn', async t => {
  const { store, engine, advance } = await fixture(t);
  await engine.update(); advance();
  const held = deferred(), release = deferred(), calculate = engine.liveLearning.calculate.bind(engine.liveLearning);
  let blocked = false;
  engine.liveLearning.calculate = async (...args) => {
    const result = await calculate(...args);
    if (!blocked && args[0] === 'replay') { blocked = true; held.resolve(); await release.promise; }
    return result;
  };
  const update = engine.update(); await held.promise;
  try {
    assert.equal(store.transactionDepth, 0);
    assert.equal(Boolean(store.writePending), false);
    await store.runWrite(() => {
      store.setState('synthetic:urgent', true);
      engine.settings = { ...engine.settings, comfort: { ...engine.settings.comfort, targetC: 19 } };
    }, { priority: 'control' });
    assert.equal(store.getState('synthetic:urgent'), true);
    assert.equal(engine.status().settings.comfort.targetC, 19, 'committed choices are visible before model completion');
  } finally { release.resolve(); }
  await update;
  assert.equal(engine.latestStatus.settings.comfort.targetC, 19);
  assert.deepEqual(engine.checkpoint, replayLearningJournal(store, 'mqtt', null, { rebuild: true, persistCheckpoint: false }));
});

test('ordinary journal growth retains a completed prefix instead of restarting the control preparation', async t => {
  const { store, engine, advance } = await fixture(t);
  await engine.update(); advance();
  const held = deferred(), release = deferred(), calculate = engine.liveLearning.calculate.bind(engine.liveLearning);
  let blocked = false, prefixes = 0;
  const reconcile = engine.automation.reconcileTargets.bind(engine.automation);
  t.mock.method(engine.automation, 'reconcileTargets', () => { prefixes++; return reconcile(); });
  engine.liveLearning.calculate = async (...args) => {
    const result = await calculate(...args);
    if (!blocked && args[0] === 'replay') { blocked = true; held.resolve(); await release.promise; }
    return result;
  };
  const update = engine.update(); await held.promise;
  try {
    await store.runWrite(() => appendLearningRecord(store, 'mqtt', 'context', { timestamp: START + 1 }, { config: engine.control }));
  } finally { release.resolve(); }
  await update;
  assert.equal(prefixes, 1, 'new ordinary entries extend the model without invalidating a valid prefix');
  assert.deepEqual(engine.checkpoint, replayLearningJournal(store, 'mqtt', null, { rebuild: true, persistCheckpoint: false }));
});

test('a control context recorded during a calculation gives that update a fresh view', async t => {
  const { store, engine, advance } = await fixture(t);
  await engine.update(); advance();
  const reconcile = engine.automation.reconcileTargets.bind(engine.automation);
  let views = 0, receipt;
  t.mock.method(engine.automation, 'reconcileTargets', () => {
    if (++views === 1) {
      // The update has already read its clock, so this receipt is newer.
      advance(500);
      const at = engine.clock();
      receipt = store.runWrite(() => {
        recordLearningContext(store, 'mqtt', { phase: 'normal', roomBoostC: 0, targetC: 20.5, regime: 'occupied',
          treatmentKey: 'normal' }, at, { config: engine.control, seed: engine.checkpoint });
        engine.checkpoint = engine.replayLearning(engine.checkpoint);
      }, { priority: 'control' });
    }
    return reconcile();
  });
  await engine.update(); await receipt;
  assert.equal(views, 2, 'The update restarts instead of saving an older context');
  assert.equal(engine.latestStatus.now, engine.clock());
  assert.deepEqual(engine.checkpoint, replayLearningJournal(store, 'mqtt', null, { rebuild: true, persistCheckpoint: false }));
});

test('control preparation rechecks its age after waiting for writer admission', async t => {
  const { store, engine, advance } = await fixture(t);
  await engine.update(); advance(1000);
  const entered = deferred(), release = deferred();
  t.after(() => release.resolve());
  let controlReady = false, blocked = false;
  const tickSteps = engine.tickSteps.bind(engine), runWrite = engine.runWrite.bind(engine);
  t.mock.method(engine, 'tickSteps', function* () {
    const steps = tickSteps();
    let input;
    try {
      for (;;) {
        const step = steps.next(input);
        if (step.done) return step.value;
        if (step.value.kind === 'control-ready') controlReady = true;
        input = yield step.value;
      }
    } finally { steps.return?.(); }
  });
  t.mock.method(engine, 'runWrite', (operation, options) => {
    if (controlReady && !blocked) {
      blocked = true;
      void store.runPublication(async () => { entered.resolve(); await release.promise; });
    }
    return runWrite(operation, options);
  });
  const update = engine.update();
  await entered.promise;
  try { advance(6000); }
  finally { release.resolve(); }
  await update;
  assert.equal(engine.latestStatus.now, engine.clock(), 'Control must use a new view after the queued one exceeds its age limit');
  assert.deepEqual(engine.checkpoint, replayLearningJournal(store, 'mqtt', null, { rebuild: true, persistCheckpoint: false }),
    'Already committed learning retains its original journal interpretation');
});

test('telemetry received during calculation stays live without becoming future evidence in the captured update', async t => {
  const { store, engine, advance } = await fixture(t);
  const reading = (value, at) => engine.ingest({ source: 'mqtt-temperature', device: 'synthetic-room',
    signal: 'indoor_temperature', value, unit: 'degC', sourceTime: at, receivedAt: at, quality: [], raw: null });
  await store.runWrite(() => reading(21, START));
  await engine.update(); advance();
  const held = deferred(), release = deferred(), calculate = engine.liveLearning.calculate.bind(engine.liveLearning);
  let blocked = false;
  engine.liveLearning.calculate = async (...args) => {
    const result = await calculate(...args);
    if (!blocked && args[0] === 'replay') { blocked = true; held.resolve(); await release.promise; }
    return result;
  };
  const update = engine.update(); await held.promise;
  try {
    advance(1000);
    await store.runWrite(() => reading(22, START + WINDOW + 1000));
  } finally { release.resolve(); }
  await update;
  assert.equal(engine.latestStatus.now, START + WINDOW);
  assert.equal(engine.latestStatus.observations.upstairs.value, 21);
  assert.equal(engine.latestStatus.observations.upstairs.observedAt, START);
  assert.equal(engine.latest.indoor_temperature.value, 22, 'later live ingestion is retained');
  assert.deepEqual(engine.checkpoint, replayLearningJournal(store, 'mqtt', null, { rebuild: true, persistCheckpoint: false }));
});

test('an old worker result cannot reinstate learning after a new empty history epoch is published', async t => {
  const { store, engine, advance } = await fixture(t);
  await engine.update(); advance();
  const prior = engine.checkpoint, held = deferred(), release = deferred();
  const calculate = engine.liveLearning.calculate.bind(engine.liveLearning);
  let blocked = false;
  engine.liveLearning.calculate = async (...args) => {
    const result = await calculate(...args);
    if (!blocked && args[0] === 'replay') { blocked = true; held.resolve(); await release.promise; }
    return result;
  };
  const update = engine.update(); await held.promise;
  try {
    // Same current publication boundary as complete history exclusion: retained
    // source rows stay in their old epoch, while new learning has a fresh seed.
    await store.runWrite(() => {
      store.db.prepare(`INSERT INTO learning_epochs(input,epoch) VALUES('mqtt','synthetic-empty-epoch')
        ON CONFLICT(input) DO UPDATE SET epoch=excluded.epoch`).run();
      store.setState('adaptive:mqtt', null);
      store.afterCommit(() => { engine.checkpoint = null; });
    });
  } finally { release.resolve(); }
  await update;
  const first = store.learningJournal({ input: 'mqtt', limit: 1 })[0];
  assert(first.id > prior.journalCursor);
  assert.equal(first.payload.seed?.journalCursor ?? null, null);
  assert.equal(first.payload.seed?.samples.length ?? 0, 0);
  assert.deepEqual(engine.checkpoint, replayLearningJournal(store, 'mqtt', null, { rebuild: true, persistCheckpoint: false }));
});

test('demotion cancels an unfinished learning turn and joins its worker before shutdown', async t => {
  const { store, engine } = await fixture(t);
  const started = deferred(), release = deferred();
  engine.liveLearning = new LiveLearning({ store, input: 'mqtt' });
  const calculate = engine.liveLearning.calculate.bind(engine.liveLearning);
  engine.liveLearning.calculate = async (...args) => { started.resolve(); await release.promise; return calculate(...args); };
  const update = engine.update(); await started.promise;
  engine.beginShutdown({ restore: false }); release.resolve();
  await assert.rejects(update, { code: 'STORAGE_WRITE_CANCELLED' });
  await engine.closeFireplace();
  assert.equal(engine.liveLearning.worker, null);
  assert.equal(engine.latestStatus, null);
  assert.equal(store.getState('adaptive:mqtt'), null);
});

test('a failed input transaction cannot publish its computed model or dispatch a command', async t => {
  const { store, engine, advance } = await fixture(t);
  await engine.update(); advance();
  const prior = engine.checkpoint, saved = store.getState('adaptive:mqtt'), head = store.learningJournalHead('mqtt');
  const completedAt = engine.lastLoopCompletedAt;
  const calculate = engine.liveLearning.calculate.bind(engine.liveLearning), request = store.writer.request.bind(store.writer);
  let rejectSeal = false, rejected = false, commands = 0;
  engine.executor.execute = () => { commands++; return { status: 'paused', sent: false }; };
  engine.liveLearning.calculate = async (...args) => {
    const result = await calculate(...args);
    if (args[0] === 'sample') rejectSeal = true;
    return result;
  };
  store.writer.request = (operation, ...args) => {
    if (operation === 'seal' && rejectSeal && !rejected) {
      rejected = true;
      return Promise.reject(Object.assign(new Error('Synthetic input transaction failure'), { errcode: 10 }));
    }
    return request(operation, ...args);
  };
  try { await assert.rejects(engine.update(), { errcode: 10 }); }
  finally { store.writer.request = request; engine.liveLearning.calculate = calculate; }
  assert(rejected);
  assert.strictEqual(engine.checkpoint, prior);
  assert.deepEqual(store.getState('adaptive:mqtt'), saved);
  assert.equal(store.learningJournalHead('mqtt'), head);
  assert.equal(commands, 0);
  assert.equal(engine.lastLoopCompletedAt, completedAt, 'failed worker admission cannot publish loop completion');
  await engine.update();
  assert(engine.checkpoint.journalCursor > head);
  assert.deepEqual(engine.checkpoint, replayLearningJournal(store, 'mqtt', null, { rebuild: true, persistCheckpoint: false }));
});
