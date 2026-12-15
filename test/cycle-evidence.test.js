import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/storage/store.js';
import { compactJournal } from '../src/storage/journal.js';
import { CycleTracker } from '../src/app/cycles.js';
import { Engine } from '../src/app/engine.js';
import { recordLearningContext } from '../src/app/committed-learning.js';
import { initialAdaptiveModel } from '../src/control/adaptive-learning.js';
import { preheatLeaseOwner } from '../src/control/planner.js';
import { LiveLearning } from '../src/app/live-learning.js';
import { assessCycle, rebuildCycleWorking } from '../src/app/cycle-evaluation.js';

const START = Date.parse('2026-01-01T00:00:00Z'), HOUR = 3600000;
function fixture(t,{file=false,reductionHours=72,equipment={nativeAuxAllowed:false},floor=false,preheatMinutes=0,integral,config={},price=0}={}) {
  const directory = file ? mkdtempSync(join(tmpdir(),'stmq-cycle-evidence-')) : null;
  const store = new Store(file ? join(directory,'synthetic.sqlite') : ':memory:');
  t.after(async()=>{await store.close();if(directory)rmSync(directory,{recursive:true,force:true});});
  const tracker = new CycleTracker({store,input:'synthetic',config:{recoveryTimeoutHours:8,...config}});
  const model = initialAdaptiveModel(floor?{floorThermalPriors:{capacityKwhPerC:2}}:{});
  const plan = {model,initialState:{indoorC:21,reserveC:21,...(floor?{slabC:21}:{}),...(integral===undefined?{}:{integral})},targetC:21,reference:null,
    referenceLabel:'continuous normal operation',occupancy:{mode:'occupied'},maxDropC:1,
    intervals:[{start:START,end:START+HOUR,outdoorC:21,solarRadiationWm2:0,price}],
    equipment,
    schedule:{preheatStart:START,preheatEnd:START+preheatMinutes*60000,reductionStart:START+preheatMinutes*60000,
      reductionEnd:START+reductionHours*HOUR,roomBoostC:floor?1:0,
      ...(floor?{floorOverride:true,treatmentKey:'room-boost-floor-v1'}:{})}};
  tracker.start(plan,sample(START),START);
  return {store,tracker,plan};
}
/** The invented cycle owes heat by its own effect, so only the measured house can end its recovery. */
const oweHeat = tracker => { Object.assign(tracker.cycleEffect.executed, { indoorC: 5, reserveC: 5 }); };
function sample(timestamp,changes={}) {
  return {timestamp,indoorC:21,outdoorC:21,solarRadiationWm2:0,indoorTrendCPerHour:0,
    priceCents:0,priceStart:START,priceEnd:START+200*HOUR,powerKw:0,compressorDuty:0,
    thermalCompressorDuty:0,thermalAuxKw:0,auxKw:0,auxRoute:'space',compressorActivityObserved:true,
    auxiliaryObserved:true,auxiliaryRouteKnown:true,energyBasis:'measured',...changes};
}

test('assessment accepts confirmed floor release at the lease deadline during the native phase handoff',t=>{
  const {store,tracker}=fixture(t,{floor:true,preheatMinutes:1,reductionHours:.25});
  const id=tracker.active().id,treatmentKey='room-boost-floor-v1';
  for(const [offset,phase,floorOverrideMode] of [[60000,'preheat','on'],[60027,'preheat','on'],
    [120000,'preheat','off'],[900000,'reduction','off']])
    tracker.record(sample(START+offset,{phase,floorOverrideMode,treatmentKey}),START+offset);
  const cycle=tracker.active(),before=[...store.cycleEvidence(id)];
  const result=assessCycle(store,{id,count:cycle.observationCount,now:START+900000});
  assert.equal(result.assessment.basis,'estimated-space-heating-execution-and-reference');
  assert.equal(result.assessment.profitCents,0,'Known zero remains an assessed result');
  assert.deepEqual([...store.cycleEvidence(id)],before,'Assessment preserves the original applied-phase and floor evidence');
});

test('assessment uses the recorded expiry of the current native lease during the handoff', t => {
  for (const [offset, proof] of [[-1,'matching'],[-3,'matching'],[2,'matching'],[-3,'missing'],
    [-3,'other-cycle'],[-3,'revised'],[-3,'back-on']]) {
    const {store,tracker,plan} = fixture(t,{floor:true,preheatMinutes:1,reductionHours:.25});
    const cycle = tracker.active(), { schedule } = plan, receivedAt = schedule.preheatEnd + offset;
    const treatmentKey = schedule.treatmentKey;
    const engine = { store, cycles:tracker, config:{input:'synthetic'}, control:{}, checkpoint:null, clock:()=>receivedAt };
    const expiry = { owner: preheatLeaseOwner(proof === 'other-cycle' ? 'other-cycle' : cycle.id,schedule),
      until:schedule.preheatEnd, receivedAt, deviceEnd:60000, deviceMonotonicMs:60000 };
    const record = (at, phase, floorOverrideMode) =>
      tracker.record(sample(at,{phase,floorOverrideMode,treatmentKey}),at);
    recordLearningContext(store,'synthetic',{phase:'preheat', regime:'occupied', floorOverrideMode:'on', treatmentKey},START);
    record(receivedAt,'preheat','on');
    store.transaction(() => Engine.prototype.recordFloorLearningMode.call(engine,
      { mode:'off', at:receivedAt, leaseExpiry:proof === 'missing' ? null : expiry }));
    assert.deepEqual(tracker.active().floorLeaseExpiry,
      ['matching','revised','back-on'].includes(proof) ? expiry : undefined);
    if (proof === 'revised') tracker.revise({ ...schedule, preheatEnd:schedule.preheatEnd + 1000 }, receivedAt, 'test-revision');
    if (proof === 'back-on') record(receivedAt + 1,'preheat','off');
    record(schedule.preheatEnd + 2000,'preheat',proof === 'back-on' ? 'on' : 'off');
    record(schedule.reductionEnd,'reduction','off');
    const before = [...store.cycleEvidence(cycle.id)];
    const result = assessCycle(store,{id:cycle.id,count:before.length,now:schedule.reductionEnd});
    const expected = proof === 'matching' ? 'estimated-space-heating-execution-and-reference' : 'unassessed-floor-treatment-not-confirmed';
    assert.equal(result.assessment.basis,expected,`${offset} ${proof}`);
    assert.deepEqual([...store.cycleEvidence(cycle.id)],before);
    assert(before.some(row => row.start === receivedAt && row.floorOverrideMode === 'off'));
  }
});

test('floor handoff acceptance still refuses early release, unknown states, wrong treatments and reduction activation',t=>{
  for(const changes of [{floorOverrideMode:'off'}, {floorOverrideMode:'unknown'}, {floorOverrideMode:'partial'},
    {floorOverrideMode:'on',treatmentKey:'native'}, {floorOverrideMode:'on',phase:'reduction'}]){
    const {store,tracker}=fixture(t,{floor:true,preheatMinutes:1,reductionHours:.25});
    tracker.record(sample(START+30000,{phase:'preheat',floorOverrideMode:'on',treatmentKey:'room-boost-floor-v1',...changes}),START+30000);
    const cycle=tracker.active();
    const result=assessCycle(store,{id:cycle.id,count:cycle.observationCount,now:START+30000});
    assert.equal(result.assessment.basis,'unassessed-floor-treatment-not-confirmed',JSON.stringify(changes));
    assert.equal(result.assessment.profitCents,null);
  }
});

test('cycle append is atomic, immutable and keeps valid zero evidence with original provenance',t=>{
  const {store,tracker}=fixture(t),id=tracker.active().id;
  const provenance={forecastVersion:'invented-original',sourceTime:START-1000,receivedAt:START,observations:[7,7]};
  tracker.record(sample(START+60000,{provenance}),START+60000);
  const saved=tracker.active(),before=store.checkpoint();
  const rows=[...store.cycleEvidence(id)];
  assert.equal(rows.length,1);assert.equal(rows[0].powerKw,0);assert.equal(rows[0].price,0);
  assert.deepEqual(rows[0].provenance,provenance);
  assert.equal(Object.hasOwn(saved,'observations'),false);
  assert.deepEqual(store.getState(tracker.key),{id});
  const malformed={...saved,observationCount:2,lastSample:{timestamp:START+120000}};
  assert.throws(()=>store.appendCycleEvidence('synthetic',malformed,
    [{start:START+60001,end:START+120000,powerKw:0}],{sampleAt:START+120000}),{code:'CYCLE_EVIDENCE_INVALID'});
  assert.deepEqual(store.checkpoint(),before);assert.deepEqual([...store.cycleEvidence(id)],rows);
  assert.throws(()=>store.cycle('synthetic',{...saved,plan:{...saved.plan,targetC:22}}),{code:'CYCLE_EVIDENCE_INVALID'});
  assert.throws(()=>store.cycle('synthetic',{...saved,observations:[]}),{code:'CYCLE_EVIDENCE_INVALID'});
  assert.throws(()=>store.cycle('synthetic',{...saved,observationCount:99}),{code:'CYCLE_EVIDENCE_INVALID'});
  for(const table of ['learning_cycle_definitions','learning_cycle_samples','learning_cycle_observations'])
    assert.throws(()=>store.db.prepare(`UPDATE ${table} SET ${table === 'learning_cycle_samples' ? 'context=context' : 'payload=payload'}`).run(),/immutable/);
});

test('byte-bounded pages share provenance once per group and pin a stable evidence prefix',t=>{
  const {store,tracker}=fixture(t),id=tracker.active().id;
  const provenance={basis:'invented-page-test',detail:'synthetic'.repeat(1500)};
  const end=START+60000;
  tracker.record(sample(end,{provenance,inputSegments:Array.from({length:100},(_,i)=>({start:START+i*600,end:START+(i+1)*600,
    powerKw:0,thermalCompressorDuty:0,thermalAuxKw:0}))}),end);
  const first=store.cycleEvidencePage({id,maxBytes:20000});
  assert(first.rows.length>0 && first.rows.length<100);
  assert.equal(first.samples.length,1);assert.deepEqual(first.samples[0].provenance,provenance);
  tracker.record(sample(end+60000),end+60000);
  let after=-1,count=0,sourceGroups=0;
  for(;;){const page=store.cycleEvidencePage({id,after,through:first.through,maxBytes:20000});
    count+=page.rows.length;sourceGroups+=page.samples.length;
    assert(Buffer.byteLength(JSON.stringify(page))<25000);
    if(page.complete)break;after=page.next;
  }
  assert.equal(count,100);assert(sourceGroups>1);
  assert.equal([...store.cycleEvidence(id)].length,101);
  assert.throws(()=>store.cycleEvidencePage({id,through:102}),{code:'CYCLE_EVIDENCE_INVALID'});
});

test('a three-day cycle exceeds the former observation cap with constant-size control writes and exact reconstruction',t=>{
  const {store,tracker}=fixture(t),id=tracker.active().id;
  const definition=store.db.prepare('SELECT payload FROM learning_cycle_definitions WHERE id=?').get(id).payload;
  let earlyBytes,lastBytes,largestHeader=0;
  const started=performance.now();
  for(let minute=1;minute<=4320;minute++) {
    const at=START+minute*60000;
    tracker.record(sample(at),at);
    assert(tracker.active(),'Duration and sample count cannot end an otherwise valid reduction');
    const bytes=store.db.prepare('SELECT bytes FROM journal_commits ORDER BY sequence DESC LIMIT 1').get().bytes;
    if(minute===100)earlyBytes=bytes;
    if(minute===4320)lastBytes=bytes;
    if(minute%256===0)compactJournal(store.db,{maxBytes:4*1024*1024,maxCommits:256});
    if(minute%100===0)largestHeader=Math.max(largestHeader,Buffer.byteLength(store.db.prepare('SELECT payload FROM learning_cycles WHERE id=?').get(id).payload));
  }
  const saved=tracker.active();
  assert.equal(saved.observationCount,4320);assert(Math.abs(saved.actual.coveredHours-72)<1e-9);
  assert.equal(saved.actual.electricityKwh,0);assert.equal(saved.actual.costCents,0);
  assert(largestHeader<6000,`header bytes ${largestHeader}`);
  assert(lastBytes<earlyBytes*1.25,JSON.stringify({earlyBytes,lastBytes}));
  assert.equal(store.db.prepare('SELECT payload FROM learning_cycle_definitions WHERE id=?').get(id).payload,definition);
  const rebuilt=rebuildCycleWorking(store,{id,count:4320});
  assert.deepEqual(rebuilt.observer,saved.observerState);
  assert.deepEqual(rebuilt.reference,store.getState(tracker.workingKey(saved)).reference);
  let episode;
  for(let quarter=1;quarter<=4;quarter++){const at=START+72*HOUR+quarter*HOUR/4;episode=tracker.record(sample(at),at)??episode;}
  assert.equal(tracker.active(),null);
  assert.equal(store.cycleById({id}).status,'completed');
  assert.equal(episode.complete,true);
  assert.equal(episode.forecastValidation.eligible,false,'An original short forecast cannot validate a later unforecast cycle');
  assert.equal([...store.cycleEvidence(id)].length,4324);
  t.diagnostic(JSON.stringify({intervals:4320,headerBytes:largestHeader,earlyWriteBytes:earlyBytes,lastWriteBytes:lastBytes,elapsedMs:Math.round(performance.now()-started)}));
});

test('worker reconstruction and full assessment match inline evaluation without delaying queued writes',async t=>{
  const {store,tracker}=fixture(t,{file:true,reductionHours:1});
  for(let minute=1;minute<=59;minute++){const at=START+minute*60000;tracker.record(sample(at),at);}
  const id=tracker.active().id,options={id,count:59,now:START+59*60000,fireplaceEvents:[]};
  const expectedWorking=rebuildCycleWorking(store,options),expectedAssessment=assessCycle(store,options);
  await store.startWriter();const learning=new LiveLearning({store,input:'synthetic'});
  try {
    const working=learning.calculate('cycle-working',options);
    await store.runWrite(()=>store.setState('synthetic-concurrent-write',{valid:true}));
    assert.deepEqual(await working,expectedWorking);
    assert.deepEqual(await learning.calculate('cycle-assess',options),expectedAssessment);
    let current=false;
    await assert.rejects(learning.calculate('cycle-assess',options,null,{isCurrent:()=>current}),{code:'STORAGE_WRITE_CANCELLED'});
    assert.equal(store.cycleById({id}).status,'active','A worker cannot publish or finish a cycle itself');
  } finally {await learning.close();}
});

test('missing or damaged current working caches rebuild exactly without restarting an established recovery hold',t=>{
  for(const damaged of [false,true]){
    const {store,tracker}=fixture(t,{reductionHours:0.5});
    for(const hours of [0.5,0.75]){const at=START+hours*HOUR;tracker.record(sample(at),at);}
    const before=tracker.active(),key=tracker.workingKey(before);
    assert.equal(before.stableSince,START+0.5*HOUR);
    if(damaged){const value=store.getState(key);value.reference.continuation.state.indoorC=99;store.setState(key,value);}
    else store.db.prepare('DELETE FROM state WHERE key=?').run(key);
    assert(tracker.workingJob());
    tracker.record(sample(START+HOUR),START+HOUR);
    assert.equal(tracker.active().stableSince,before.stableSince);
    const episode=tracker.record(sample(START+1.5*HOUR),START+1.5*HOUR);
    assert.equal(episode.complete,true);assert.equal(tracker.active(),null);
    assert.equal(store.db.prepare('SELECT 1 FROM state WHERE key=?').get(key),undefined,'Completed cycles retain no working-cache rows');
    assert.equal([...store.cycleEvidence(before.id)].length,4,'Original source intervals survive cache replacement');
  }
});

test('reopening a cycle preserves its recovery lead over Normal and integral dip', async t => {
  const { store, tracker } = fixture(t, { file: true, reductionHours: 0.5, integral: -17 });
  const at = minute => START + minute * 60_000;
  tracker.record(sample(at(30), { indoorC: 21.25 }), at(30), { equipment: { integral: -77 } });
  for (const minute of [35, 40, 45]) {
    tracker.record(sample(at(minute), { indoorC: 21.2 }), at(minute), { equipment: { integral: -80 } });
  }
  const path = store.path;
  await store.close();
  const reopened = new Store(path);
  try {
    const resumed = new CycleTracker({ store: reopened, input: 'synthetic' });
    assert.equal(resumed.active().stableSince, at(30));
    assert.deepEqual(resumed.active().recoveryConfirmation, { peakLeadC: 0.15, integralBelowSince: at(35) });
    resumed.adoptWorking(rebuildCycleWorking(reopened, resumed.workingJob()));
    assert.equal(resumed.active().stableSince, at(30), 'Rebuilding the in-memory state keeps the confirmed hour');
    resumed.record(sample(at(50), { indoorC: 21.2 }), at(50), { equipment: { integral: -80 } });
    assert.equal(resumed.active().stableSince, null);
  } finally {
    await reopened.close();
  }
});

test('a recovered room closes the cycle after the grace period, and its saving prices the unsettled stored heat', t => {
  const { tracker } = fixture(t, { reductionHours: 6 });
  tracker.config.recoveryTimeoutHours = 48; oweHeat(tracker);
  // A deep invented reduction leaves the observer's latent reserve far behind
  // the Normal reference; the measured room then returns to Normal at once.
  let episode = null, quarter = 1;
  for (; quarter <= 24 * 4 && tracker.active(); quarter++) {
    const at = START + quarter * HOUR / 4;
    episode = tracker.record(sample(at, { indoorC: at <= START + 6 * HOUR ? 15 : 21 }), at) ?? episode;
    if (at === START + 17 * HOUR) {
      const cycle = tracker.active();
      assert.ok(cycle, 'The latent state keeps the cycle open before the grace period ends');
      assert.ok(cycle.observerState.reserveC < cycle.referenceState.reserveC - 0.25, 'The fixture needs an unsettled latent state');
    }
  }
  const endedAt = START + (quarter - 1) * HOUR / 4;
  assert.equal(tracker.active(), null);
  assert.ok(endedAt >= START + 18 * HOUR, 'The room confirms recovery alone only after the grace period');
  assert.ok(endedAt <= START + 19.25 * HOUR, 'One measured room hour after the grace period completes it');
  assert.equal(episode.complete, false);
  assert.equal(episode.responseComplete, true);
  assert.equal(episode.forecastValidation.eligible, false);
  const cycle = tracker.store.cycleById({ id: episode.id });
  assert.equal(cycle.status, 'completed');
  assert.equal(cycle.assessment.basis, 'estimated-space-heating-execution-and-reference');
  assert.equal(cycle.assessment.profitCents, 0, 'A drift the cycle did not cause is neither a cost nor a saving');
  assert.equal(cycle.assessment.recoveryErrorCents, null, 'An unsettled latent state still cannot score the recovery forecast');
});

test('a previously saved confirmation hour needs a qualifying sample under the new rule', t => {
  const { store, tracker } = fixture(t, { reductionHours: 0.5 });
  tracker.record(sample(START + HOUR / 2), START + HOUR / 2);
  const cycle = tracker.active();
  assert.equal(cycle.stableSince, START + HOUR / 2);
  delete cycle.recoveryConfirmation;
  store.cycle('synthetic', cycle);
  tracker.record(sample(START + HOUR), START + HOUR);
  assert.equal(tracker.active().stableSince, START + HOUR);
});

test('an unknown working-cache format rejects writable startup before changing main or WAL bytes',async t=>{
  const {store,tracker}=fixture(t,{file:true}),cycle=tracker.active(),path=store.path;
  const value=store.getState(tracker.workingKey(cycle));value.version=99;
  store.setState(tracker.workingKey(cycle),value);
  const {readFileSync}=await import('node:fs');
  const before=readFileSync(path),wal=readFileSync(path+'-wal');
  assert.throws(()=>new Store(path),{code:'CYCLE_WORKING_STATE_INVALID'});
  assert.deepEqual(readFileSync(path),before);assert.deepEqual(readFileSync(path+'-wal'),wal);
});

test('terminal header, pointer and working-cache removal publish atomically',t=>{
  const {store,tracker}=fixture(t),before=tracker.active(),checkpoint=store.checkpoint();
  const cycle=structuredClone(before);cycle.status='incomplete';cycle.endedAt=START+60000;
  const setState=store.setState;
  store.setState=function(key,...args){if(key===tracker.key)throw Error('Synthetic pointer failure');return setState.call(this,key,...args);};
  try{assert.throws(()=>tracker.save(cycle),/Synthetic pointer failure/);}finally{store.setState=setState;}
  assert.deepEqual(tracker.active(),before);assert.deepEqual(store.checkpoint(),checkpoint);
  assert(store.getState(tracker.workingKey(before)),'The previous valid cache remains selected');
});

const PLANT = { heatPumpCompressorKw: 3, circulationKw: 0.08, auxRatedKw: 9 };
const gapInputs = { powerKw: null, thermalCompressorDuty: null, thermalAuxKw: null };
function runGapCycle(t, gapMinutes) {
  const { store, tracker } = fixture(t, { reductionHours: .25, config: PLANT, price: 20 });
  const priced = changes => sample(0, { priceCents: 20, ...changes });
  const before = START + 6 * 60_000, returned = before + gapMinutes * 60_000;
  tracker.record({ ...priced(), timestamp: before }, before);
  tracker.record({ ...priced(gapInputs), timestamp: returned }, returned);
  const id = tracker.active().id;
  let episode;
  for (let minutes = 30; minutes <= 300 && tracker.active(); minutes += 15) {
    const at = START + minutes * 60_000;
    episode = tracker.record({ ...priced(), timestamp: at }, at) ?? episode;
  }
  return { cycle: store.cycleById({ id }), episode };
}

test('a short equipment-evidence gap widens the saving range by the input it could hide', t => {
  const { cycle, episode } = runGapCycle(t, 5);
  const a = cycle.assessment, gapHours = 5 / 60;
  assert.equal(cycle.status, 'completed');
  assert.equal(a.basis, 'estimated-space-heating-with-bounded-input-gap');
  // This cycle never used the electric heater, so only compressor input is open.
  const hidden = (3 + 0.08) * gapHours * 20;
  assert.ok(a.profitCents - a.profitRangeCents.lowCents >= hidden - 1e-9);
  assert.ok(a.profitRangeCents.highCents - a.profitCents >= hidden - 1e-9);
  assert.equal(a.uncertaintyCents, Math.max(a.profitCents - a.profitRangeCents.lowCents, a.profitRangeCents.highCents - a.profitCents));
  assert.equal(a.actualSpaceHeatingCostCents, null, 'The gap remains unmeasured');
  assert.equal(a.recoveryErrorCents, null);
  assert.equal(episode.complete, false, 'Bounded evidence still cannot calibrate energy');
  assert.equal(episode.responseComplete, true);
  assert.equal(episode.forecastValidation.eligible, false);
});

test('an equipment-evidence gap longer than ten minutes stays without a savings figure', t => {
  const { cycle } = runGapCycle(t, 11);
  assert.notEqual(cycle.assessment?.basis, 'estimated-space-heating-with-bounded-input-gap');
  assert.equal(cycle.assessment?.profitCents ?? null, null);
  assert.equal(cycle.assessment?.profitRangeCents, undefined);
});

test('a 38-second handover gap retains recovery bounds across reconstruction and preserves source evidence', t => {
  const { store, tracker } = fixture(t, { floor: true, reductionHours: .25 });
  const before = START + 6 * 60_000, returned = before + 38_000;
  const known = { floorOverrideMode: 'off', treatmentKey: 'room-boost-floor-v1' };
  tracker.record(sample(before, known), before);
  tracker.record(sample(returned, { ...known, floorOverrideMode: 'unknown', powerKw: null,
    thermalCompressorDuty: null, thermalAuxKw: null }), returned);
  const active = tracker.active();
  assert.equal(active.observerState.gapMs, 38_000);
  assert.ok(active.observerState.upper.reserveC > active.observerState.reserveC);
  const evidence = [...store.cycleEvidence(active.id)];
  assert.equal(evidence.at(-1).powerKw, null);
  assert.equal(evidence.at(-1).floorOverrideMode, 'unknown');

  store.setState(tracker.workingKey(active), null);
  const resumed = new CycleTracker({ store, input: 'synthetic' });
  const rebuilt = rebuildCycleWorking(store, resumed.workingJob());
  assert.deepEqual(rebuilt.observer, active.observerState);
  resumed.adoptWorking(rebuilt);
  let episode;
  for (const minutes of [15, 30, 45, 60, 75, 90, 105, 120]) {
    if (!resumed.active()) break;
    const at = START + minutes * 60_000;
    episode = resumed.record(sample(at, known), at) ?? episode;
  }
  const completed = store.cycleById({ id: active.id });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.assessment.basis, 'estimated-space-heating-with-bounded-input-gap');
  assert.equal(completed.assessment.profitCents, 0, 'The unknown floor state during the gap keeps the last confirmed one');
  assert.equal(completed.assessment.actualCostCents, null);
  assert.equal(episode.complete, false);
  assert.equal(episode.responseComplete, true);
  assert.equal(episode.forecastValidation.eligible, false);
  assert.deepEqual([...store.cycleEvidence(active.id)].slice(0, evidence.length), evidence);
});

test('irrecoverable recovery evidence ends an attempt only after treatment and the fixed hold, including rebuild',t=>{
  for (const gap of [
    {powerKw:null,compressorDuty:null,thermalCompressorDuty:null},
    {thermalAuxKw:null},
    {outdoorC:null},
    {floorOverrideMode:'unknown'},
  ]) {
    const {store,tracker}=fixture(t,{reductionHours:.25});
    const original=structuredClone(tracker.active().plan),id=tracker.active().id;
    // The durable native hold can outlive the schedule's default hold.
    const cycle=tracker.active();cycle.recoveryHoldUntil=START+2*HOUR;tracker.save(cycle);
    tracker.record(sample(START+11*60000,gap),START+11*60000);
    assert.equal(tracker.active().status,'active','Missing evidence cannot cancel accepted treatment');
    assert.equal(tracker.active().observerState,null);
    const before=[...store.cycleEvidence(id)];
    store.setState(tracker.workingKey(tracker.active()),null);
    const job=tracker.workingJob();assert.ok(job);
    tracker.adoptWorking(rebuildCycleWorking(store,job));
    const resumed=new CycleTracker({store,input:'synthetic',config:{recoveryTimeoutHours:8}});
    for (const minute of [15,30,60,90,119]) resumed.record(sample(START+minute*60000),START+minute*60000);
    assert.equal(resumed.active().status,'active','The native recovery hold retains its original authority');
    assert.equal(resumed.active().observerState,null,'Later readings cannot fabricate stored heat across the gap');
    resumed.record(sample(START+2*HOUR),START+2*HOUR);
    assert.equal(resumed.active(),null);
    const ended=store.cycleById({id});
    assert.equal(ended.status,'incomplete');
    assert.equal(ended.incompleteReason,'recovery-evidence-unavailable');
    assert.equal(ended.endedAt,START+2*HOUR);
    assert.equal(ended.assessment,undefined);
    assert.deepEqual(ended.plan,original);
    assert.deepEqual([...store.cycleEvidence(id)].slice(0,before.length),before);
    assert.equal(store.getState(resumed.workingKey(ended)),null);
    assert.equal(resumed.outcomes().assessed,0);
  }
});

test('an evidence gap survives a file restart and ends unassessed when its hold expires',async t=>{
  const {store,tracker}=fixture(t,{file:true,reductionHours:.25});
  const id=tracker.active().id,path=store.path;
  tracker.record(sample(START+11*60000,{powerKw:null}),START+11*60000);
  await store.close();
  const reopened=new Store(path);
  try {
    const resumed=new CycleTracker({store:reopened,input:'synthetic'});
    reopened.setState(resumed.workingKey(resumed.active()),null);
    resumed.adoptWorking(rebuildCycleWorking(reopened,resumed.workingJob()));
    assert.equal(resumed.active().observerState,null);
    for (const minute of [15,30,45,60,75]) resumed.record(sample(START+minute*60000),START+minute*60000);
    assert.equal(resumed.active(),null);
    const ended=reopened.cycleById({id});
    assert.equal(ended.incompleteReason,'recovery-evidence-unavailable');
    assert.equal(ended.assessment,undefined);
    assert.ok(ended.actual.missingHours>0);
  } finally {await reopened.close();}
});

test('failed incomplete-outcome publication rolls back the final sample, pointer and evidence',t=>{
  const {store,tracker}=fixture(t,{reductionHours:.25});
  tracker.record(sample(START+11*60000,{powerKw:null}),START+11*60000);
  for (const minute of [15,30,45,60]) tracker.record(sample(START+minute*60000),START+minute*60000);
  const before=tracker.active(),checkpoint=store.checkpoint(),rows=[...store.cycleEvidence(before.id)],event=store.event;
  store.event=function(type,...args){if(type==='cycle-incomplete')throw Error('Synthetic incomplete publication failure');return event.call(this,type,...args);};
  try {assert.throws(()=>tracker.record(sample(START+75*60000),START+75*60000),/Synthetic incomplete publication failure/);}
  finally {store.event=event;}
  assert.deepEqual(tracker.active(),before);
  assert.deepEqual(store.checkpoint(),checkpoint);
  assert.deepEqual([...store.cycleEvidence(before.id)],rows);
  tracker.record(sample(START+75*60000),START+75*60000);
  assert.equal(tracker.active(),null);
  assert.equal(store.cycleById({id:before.id}).incompleteReason,'recovery-evidence-unavailable');
});

test('a known unresolved heat deficit keeps recovery active after the hold',t=>{
  const {tracker}=fixture(t,{reductionHours:.25});oweHeat(tracker);
  for (let minute=15;minute<=120;minute+=15) tracker.record(sample(START+minute*60000,{indoorC:19}),START+minute*60000);
  assert.equal(tracker.active().status,'active');
  assert.ok(Number.isFinite(tracker.active().observerState.reserveC));
  assert.equal(tracker.active().stableSince,null);
});

test('a failed final hold update rolls back its complete sample rather than retaining stale recovery proof',t=>{
  const {store,tracker}=fixture(t,{reductionHours:0.5});tracker.record(sample(START+HOUR/2),START+HOUR/2);
  const before=tracker.active(),checkpoint=store.checkpoint(),save=store.cycle;
  store.cycle=()=>{throw Error('Synthetic hold publication failure');};
  try{assert.throws(()=>tracker.record(sample(START+HOUR*0.75,{indoorC:19}),START+HOUR*0.75),/Synthetic hold publication failure/);}finally{store.cycle=save;}
  assert.deepEqual(tracker.active(),before);assert.deepEqual(store.checkpoint(),checkpoint);
  assert.equal([...store.cycleEvidence(before.id)].length,1);
  tracker.record(sample(START+HOUR*0.75,{indoorC:19}),START+HOUR*0.75);
  assert.equal(tracker.active().stableSince,null);
  assert.equal([...store.cycleEvidence(before.id)].length,2);
});

test('a changed historical fireplace interpretation cannot retain an earlier recovery hold',t=>{
  const {store,tracker}=fixture(t,{reductionHours:0.5});tracker.record(sample(START+HOUR/2),START+HOUR/2);
  const before=tracker.active();assert.equal(before.stableSince,START+HOUR/2);
  tracker.fireplaceContext={fireplaceRevision:1,fireplaceEvents:[{id:1,kind:'load',at:START,kg:8}]};
  tracker.record(sample(START+HOUR*0.75),START+HOUR*0.75);
  const after=tracker.active();assert.notDeepEqual(after.referenceState,before.referenceState);
  assert.notEqual(after.stableSince,before.stableSince,'Only a hold established under the current interpretation is retained');
  assert.equal([...store.cycleEvidence(before.id)].length,2);
});

test('known stale continuation bindings reconstruct while unknown nested formats reject before mutation',t=>{
  const {store,tracker}=fixture(t,{reductionHours:0.5});tracker.record(sample(START+HOUR/2),START+HOUR/2);
  const cycle=tracker.active(),key=tracker.workingKey(cycle),value=store.getState(key);
  value.reference.continuation.binding='a'.repeat(64);
  // Keep this known shape sealed: semantic binding still needs its own check.
  const {digest:ignored,...body}=value;
  return import('../src/domain/cycle-working-state.js').then(({sealCycleWorking})=>{
    store.setState(key,sealCycleWorking(body));assert(tracker.workingJob());
    tracker.record(sample(START+HOUR*0.75),START+HOUR*0.75);
    assert.equal(tracker.active().stableSince,cycle.stableSince);
    assert.notEqual(store.getState(key).reference.continuation.binding,'a'.repeat(64));
  });
});

test('nested unknown predictor-state formats reject file startup before touching evidence',async t=>{
  const {store,tracker}=fixture(t,{file:true,reductionHours:0.5});tracker.record(sample(START+HOUR/2),START+HOUR/2);
  const key=tracker.workingKey(tracker.active()),value=store.getState(key);value.reference.continuation.version=99;
  store.setState(key,value);const{readFileSync}=await import('node:fs'),before=readFileSync(store.path),wal=readFileSync(store.path+'-wal');
  assert.throws(()=>new Store(store.path),{code:'CYCLE_WORKING_STATE_INVALID'});
  assert.deepEqual(readFileSync(store.path),before);assert.deepEqual(readFileSync(store.path+'-wal'),wal);
});

test('failed working-state adoption cannot publish a cache from an uncommitted interpretation',t=>{
  const {store,tracker}=fixture(t);tracker.record(sample(START+HOUR/4),START+HOUR/4);
  const cycle=tracker.active(),key=tracker.workingKey(cycle),before=store.getState(key),checkpoint=store.checkpoint();
  const events=[{id:1,kind:'load',at:START+HOUR,kg:8}];
  const result=rebuildCycleWorking(store,{id:cycle.id,count:cycle.observationCount,fireplaceEvents:events});
  tracker.fireplaceContext={fireplaceRevision:1,fireplaceEvents:events};
  const save=store.cycle;store.cycle=()=>{throw Error('Synthetic adoption publication failure');};
  try{assert.throws(()=>tracker.adoptWorking(result),/Synthetic adoption publication failure/);}finally{store.cycle=save;}
  assert.deepEqual(store.getState(key),before);assert.deepEqual(tracker.active(),cycle);assert.deepEqual(store.checkpoint(),checkpoint);
});


test('valid zero native-demand history never requires an invented interval before the first source sample',t=>{
  const {store,tracker}=fixture(t,{equipment:{nativeAuxAllowed:false,heatingDemand:{normalAuxiliaryKw:0,observedThrough:START}}});
  assert.equal(tracker.workingJob(),null);
  const cycle=tracker.active();store.db.prepare('DELETE FROM state WHERE key=?').run(tracker.workingKey(cycle));
  const job=tracker.workingJob();assert(job);
  const rebuilt=rebuildCycleWorking(store,job);assert.equal(rebuilt.reference,null);
  tracker.adoptWorking(rebuilt);assert.equal(tracker.workingJob(),null);
  tracker.record(sample(START+60000),START+60000);
  assert.equal(tracker.active().observationCount,1);
  assert.equal(store.getState(tracker.workingKey(cycle)).reference.continuation.origin,START);
  assert.equal([...store.cycleEvidence(cycle.id)][0].start,START);
});

test('a resealed stale time cursor reconstructs its original interval boundary before the next sample',async t=>{
  const {store,tracker}=fixture(t);tracker.record(sample(START+HOUR/4),START+HOUR/4);
  const cycle=tracker.active(),key=tracker.workingKey(cycle),value=store.getState(key);
  value.reference.continuation.previousEnd+=1000;
  const{sealCycleWorking}=await import('../src/domain/cycle-working-state.js');store.setState(key,sealCycleWorking(value));
  assert(tracker.workingJob());
  tracker.record(sample(START+HOUR/2),START+HOUR/2);
  assert.equal(tracker.active().observationCount,2);assert.equal(tracker.workingJob(),null);
  assert.equal(store.getState(key).reference.continuation.previousEnd,START+HOUR/2);
});

test('cycle start cannot attach a mismatched or missing interval endpoint to a new execution',t=>{
  const {store,tracker,plan}=fixture(t);tracker.cancel(START,'invented-fixture-reset');const before=store.checkpoint();
  for(const endpoint of [null,{},sample(START+1),sample(START-1)])assert.throws(()=>tracker.start(plan,endpoint,START),/actual acknowledged start sample/);
  assert.equal(tracker.active(),null);assert.deepEqual(store.checkpoint(),before);
});
