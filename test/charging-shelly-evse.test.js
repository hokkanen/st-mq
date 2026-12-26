import { shellyComponentReply } from './helpers/shelly-component-reply.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chargingConfiguration } from '../src/charging/config.js';
import { createShellyEvseAdapter, createShellyController, shellyAssociation, validateShellyAcquisitionState, validateShellyOwnershipState } from '../src/charging/shelly-evse.js';
import { shellyProfile } from '../src/charging/shelly-profile.js';
import { shellyCommandCheckDelay, shellyUnansweredEcho } from '../src/charging/shelly-command-check.js';
import { shellyCurrentLimit } from '../src/charging/shelly-limit.js';
import { matchTeslaSession } from '../src/charging/vehicle.js';
import { createChargingTeslaCapture } from '../src/charging/teslamate.js';
import { updateTeslaCurrentRequest } from '../src/charging/tesla-current-request.js';
import { Engine } from '../src/app/engine.js';
import { Store } from '../src/storage/store.js';
import { Recorder } from '../src/storage/recorder.js';
import { createWriteHealth } from '../src/storage/write-health.js';
const NOW = 1800000000000;
const config = extra => shellyProfile(chargingConfiguration({chargers:{charger2:{enabled:true, deviceId:'synthetic-evse',topicPrefix:'test/evse',
  limiterEnabled:false,marginA:[0,0,0],...extra}}}).chargers.charger2);
const reading = (currents, at = NOW) => ({currents,times:[at,at,at],healthy:true,
  evidence:{connected:true,online:true,synchronized:true,epoch:'fixture-epoch'}});
test('phase limiter preserves absolute Shelly capacity, reservation and minimum-current boundary', () => {
  const args={config:config(),now:NOW,property:reading([34,30,32]),easee:reading([12,12,12]),shelly:reading([12,12,12])};
  assert.equal(shellyCurrentLimit(args).currentA,15);
  assert.equal(shellyCurrentLimit({...args,reservationA:8}).currentA,7);
  assert.equal(shellyCurrentLimit({...args,property:reading([44,30,32])}).currentA,0);
  assert.equal(shellyCurrentLimit({...args,property:reading([43,30,32])}).currentA,6);
  assert.equal(shellyCurrentLimit({...args,config:config({marginA:[1,1,1]})}).currentA,14);
  assert.equal(shellyCurrentLimit({...args,property:reading([40,36,38]),easee:reading([18,18,18])}).currentA,15);
});
test('unsynchronized feeds, nonadditive residual and telemetry loss use accepted fallback with tighter known bounds', () => {
  const args={config:config(),now:NOW,property:reading([34,30,32]),easee:reading([12,12,12]),shelly:reading([12,12,12])};
  for(const property of [null,{...reading([34,30,32]),evidence:{connected:true,online:true,synchronized:false,epoch:'fixture-epoch'}},reading([1,1,1])]) {
    const result=shellyCurrentLimit({...args,property});assert.equal(result.currentA,12);assert.equal(result.reason,'telemetry-fallback');assert.equal(result.guaranteedProtection,false);
  }
  assert.equal(shellyCurrentLimit({...args,property:null,vehicleCurrentA:7}).currentA,7);
  assert.equal(shellyCurrentLimit({...args,property:null,allocationA:0}).currentA,0);
});
test('positive vehicle demand below the pilot minimum preserves electrical and zero-current stops', () => {
  const args = { config: config(), now: NOW, property: reading([34, 30, 32]),
    easee: reading([12, 12, 12]), shelly: reading([12, 12, 12]) };
  for (const vehicleCurrentA of [1, 5, 5.5]) {
    assert.equal(shellyCurrentLimit({ ...args, vehicleCurrentA }).currentA, 6,
      'The smallest valid pilot can supply a car that independently draws less');
    assert.equal(shellyCurrentLimit({ ...args, vehicleCurrentA, property: null }).currentA, 6);
    for (const tighter of [{ nativeCurrentA: 5 }, { allocationA: 5 }, { property: reading([44, 30, 32]) }]) {
      const limited = shellyCurrentLimit({ ...args, vehicleCurrentA, ...tighter });
      assert.equal(limited.currentA, 0); assert.equal(limited.pause, true,
        'A native, allocated or physical electrical ceiling below the pilot minimum still stops charging');
    }
  }
  assert.equal(shellyCurrentLimit({ ...args, vehicleCurrentA: 0 }).currentA, 0,
    'A known zero vehicle restriction is not rounded up');
  assert.equal(shellyCurrentLimit({ ...args, vehicleCurrentA: 8 }).currentA, 8);
});
function fixture(t, extra={}, backingStore=null) {
  let now=NOW, authority=true, failSave=false, failSaveWhen=null, holdReply=null;
  let bootAt = null;
  const deviceInfo = { id: 'synthetic-evse', model: 'synthetic-model', fw_id: 'synthetic-firmware' };
  const service={id:0,auto_balance:{enable:false},auto_charge:true,global_charge_limit:0,global_time_limit:0},serviceStatus={state:'running'},schedules={rev:1,jobs:[]};
  const client=new EventEmitter(), values=new Map(), writes=[], energy=[], gaps=[], voltages=[], events=[];
  const roleTypes={current_limit:'number',start_charging:'boolean',work_state:'enum',phase_info:'object'};
  const roles=Object.keys(roleTypes), ids=Object.fromEntries(roles.map((role,i)=>[role,i+200]));
  const currentComponent={id:ids.current_limit,owner:'service:0',access:'crw',min:6,max:16,meta:{ui:{step:1}}};
  const settingClock = new Map(), sources = new Map();
  const fields={current_limit:16,start_charging:true,work_state:'charger_charging',phase_info:{total_power:8.28,total_act_energy:0,phase_a:{voltage:230,current:12,power:2.76},phase_b:{voltage:230,current:12,power:2.76},phase_c:{voltage:230,current:12,power:2.76}}};
  const status = role => {
    const value=fields[role];
      if (['start_charging','current_limit'].includes(role)) {
        if (settingClock.get(role)?.value !== value) settingClock.set(role,{value,at:now});
        return {value,last_update_ts:settingClock.get(role).at/1000,...(sources.has(role)?{source:sources.get(role)}:{})};
      } else return {value:structuredClone(value),last_update_ts:(settingClock.get(role)?.at??now)/1000,
        ...(sources.has(role) ? { source: sources.get(role) } : {})};
  };
  const components = () => Object.fromEntries(roles.map(role => [role, role==='current_limit'?structuredClone(currentComponent):{id:ids[role],owner:'service:0',access:'crw',min:6,max:16,meta:{ui:{step:1}},options:['charger_free','charger_wait','charger_pause','charger_charging','charger_end']} ]));
  client.subscribe=(topics,_opts,cb)=>{client.topics=topics;cb(null,topics.map(topic=>({topic,qos:0})));};
  client.publish=(topic,payload,options,cb)=>{
    const frame=JSON.parse(payload);writes.push({...frame,topic,options});let result;
    if(frame.method==='Sys.GetStatus')result=bootAt === null ? {} : { uptime: Math.floor((now - bootAt) / 1000), unixtime: Math.floor(now / 1000) };
    else if(frame.method==='Shelly.GetDeviceInfo')result=structuredClone(deviceInfo);
    else if(frame.method==='Shelly.GetComponents')result=shellyComponentReply(frame.params.keys,{service,serviceStatus,components:components(),status});
    else if(frame.method==='Service.GetConfig')result=structuredClone(service);
    else if(frame.method==='Schedule.List')result=structuredClone(schedules);
    else if(frame.method==='Schedule.Update') {
      const job=schedules.jobs.find(job=>job.id===frame.params.id);
      assert.ok(job);assert.deepEqual(frame.params,{id:job.id,enable:false});job.enable=false;result={rev:++schedules.rev};
    }
    else if(frame.method==='Service.GetStatus')result=structuredClone(serviceStatus);
    else if(frame.method.endsWith('.GetConfig'))result=components()[frame.params.role];
    else if(frame.method.endsWith('.Set')) {fields[frame.params.role]=frame.params.value;settingClock.set(frame.params.role,{value:frame.params.value,at:now});result=null;}
    else result=status(frame.params.role);
    const reply=()=>client.emit('message',`${frame.src}/rpc`,Buffer.from(JSON.stringify({id:frame.id,src:'synthetic-evse',dst:frame.src,result})),{});
    cb?.();if(!holdReply?.(frame,reply))queueMicrotask(reply);
  };
  const store=backingStore??{writeHealth:createWriteHealth(()=>now),getState:key=>structuredClone(values.get(key)),setState:(key,value)=>{if(failSave||failSaveWhen?.(value))throw Error('disk');values.set(key,structuredClone(value));},transaction:fn=>fn(),
    event:(type,payload,at)=>events.push({type,payload,at})};
  const engine={recorder:{recordEnergy:value=>energy.push(value),energyGap:value=>gaps.push(value)},voltage:{ingest:value=>voltages.push(value)}};
  const createAdapter=()=>createShellyEvseAdapter({config:config(extra),broker:{address:'mqtt://synthetic'},client,store,engine,clock:()=>now,monotonicClock:()=>now-NOW,canControl:()=>authority});
  let adapter=createAdapter();
  t.after(()=>adapter.close());
  return {get adapter(){return adapter;},store,engine,health:store.writeHealth,client,fields,writes,energy,gaps,voltages,events,values,service,serviceStatus,schedules,sources,currentComponent,deviceInfo,now:()=>now,setNow:value=>now=value,setAuthority:value=>authority=value,setFail:value=>failSave=value,
    holdReplies:value=>holdReply=value, setBootAt:value=>bootAt=value, setFailWhen:value=>failSaveWhen=value,
    componentReply(frame, overrides = {}) { return shellyComponentReply(frame.params.keys, { service, serviceStatus, components: components(),
      status: role => Object.hasOwn(overrides, role) ? overrides[role] : status(role) }); },
    restartAdapter() { adapter.close(); adapter=createAdapter(); },
    setSourceTime(role, at) { settingClock.set(role, { value: fields[role], at }); },
    delta(role, delta, { eventAt = now, retained = false, apply = true, method = 'NotifyStatus' } = {}) {
      if (apply) {
        if (Object.hasOwn(delta, 'value')) {
          fields[role] = structuredClone(delta.value);
          settingClock.set(role, { value: delta.value, at: Math.floor(eventAt / 1000) * 1000 });
        }
        if (Object.hasOwn(delta, 'source')) sources.set(role, delta.source);
      }
      client.emit('message', 'test/evse/events/rpc', Buffer.from(JSON.stringify({ src: 'synthetic-evse', method,
        params: { ts: eventAt / 1000, [`${roleTypes[role]}:${ids[role]}`]: delta } })), { retain: retained });
    },
    async ready(){client.emit('connect');client.emit('message','test/evse/online',Buffer.from('true'),{retain:true});await adapter.refresh();},
    notify(role,value,packet={}){if (['start_charging','current_limit'].includes(role) && !packet.retain) settingClock.set(role,{value,at:now});client.emit('message','test/evse/events/rpc',Buffer.from(JSON.stringify({src:'synthetic-evse',method:'NotifyStatus',params:{[`${roleTypes[role]}:${ids[role]}`]:{value,last_update_ts:now/1000}}})),packet);}};
}

async function rebootFixture(t, { autoCharge = false, limiterEnabled = false } = {}) {
  const f = fixture(t, { limiterEnabled }); f.setBootAt(NOW - 100000); f.service.auto_charge = autoCharge; await f.ready();
  const session = f.adapter.snapshot().session;
  f.setBootAt(NOW + 5000); f.setNow(NOW + 10000);
  f.fields.work_state = 'charger_insert'; f.setSourceTime('work_state', NOW - 1000);
  f.fields.start_charging = autoCharge; f.setSourceTime('start_charging', NOW - 1000);
  f.fields.current_limit = 12; f.setSourceTime('current_limit', NOW - 1000);
  for (const role of ['work_state', 'start_charging', 'current_limit']) f.sources.set(role, 'sys');
  f.fields.phase_info.total_power = 0;
  for (const phase of ['phase_a', 'phase_b', 'phase_c']) Object.assign(f.fields.phase_info[phase], { current: 0, power: 0 });
  return { f, session };
}
for (const mode of ['waiting', 'Pause', 'Automatic', 'Charge now', 'OFF'])
test(`zero-timestamp reboot permission recovers ${mode} without fabricating a native clock`, async t => {
  const { f, session } = await rebootFixture(t);
  f.sources.set('start_charging', ''); f.setSourceTime('start_charging', 0);
  let saved;
  let c = createShellyController({ adapter: f.adapter, initialState: { version: 1, association: f.adapter.association,
    sessionId: session.sessionId, phase: 'released', manual: null, ownedPause: false, pending: null,
    lastStart: true, lastStartAt: NOW }, saveState: value => { saved = structuredClone(value); }, clock: f.now, canControl: () => true });
  t.after(() => c.close());
  const charging = mode === 'Automatic' || mode === 'Charge now';
  const input = { enabled: !['OFF', 'Charge now'].includes(mode), plan: { id: 'zero-clock-recovery', deadlineAt: NOW + 120000,
    periods: [{ startAt: charging ? NOW : NOW + 60000, endAt: null }] },
    ...(mode === 'Pause' ? { sessionPause: { connectedAt: session.connectedAt, requestedAt: NOW + 1 } } : {}),
    ...(mode === 'Charge now' ? { chargeNow: { connectedAt: session.connectedAt, requestedAt: NOW + 1 } } : {}) };
  await c.update(input); f.setNow(NOW + 15000); await c.update(input);
  f.setNow(NOW + 20000); const result = await c.update(input);
  assert.equal(f.adapter.snapshot().reboot.incident.phase, 'ready');
  assert.equal(f.adapter.snapshot().controlReady, true); assert.equal(result.manual, null); assert.equal(result.pending, null);
  assert.deepEqual(f.adapter.snapshot().session, session);
  assert.equal(f.fields.start_charging, charging);
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set' && row.params.value === true).length, charging ? 1 : 0);
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set' && row.params.value === false).length, 0);
  if (mode === 'Pause') assert.equal(result.sessionPause.confirmed, true);
  const issue = f.adapter.snapshot().reboot.events.find(row => row.code === 'shelly-reboot-reconciliation');
  assert.equal(issue.reboot.after.start_charging.measuredAt, null);
  assert.equal(issue.reboot.after.start_charging.nativeUpdatedAt, 0);
  if (!charging) {
    assert.equal(f.adapter.snapshot().fields.start_charging.measuredAt, null);
    f.setNow(NOW + 25000); await c.update(input);
    assert.equal(f.adapter.snapshot().controlReady, true, 'ordinary readback keeps the same verified unknown clock');
    validateShellyAcquisitionState(f.values.get(`charging:shelly:${f.adapter.association}`), f.adapter.association);
    validateShellyOwnershipState(saved, f.adapter.association);
    await c.close(); f.restartAdapter(); f.setNow(NOW + 26000); await f.ready();
    c = createShellyController({ adapter: f.adapter, initialState: saved, clock: f.now, canControl: () => true });
    await c.update(input); assert.equal(f.adapter.snapshot().controlReady, true);
    assert.equal(f.adapter.snapshot().fields.start_charging.measuredAt, null);
    if (mode === 'waiting') {
      f.setNow(NOW + 60000); await c.update(input);
      assert.equal(f.fields.start_charging, true, 'the retained price plan can start at its original period boundary');
      assert.equal(f.writes.filter(row => row.method === 'Boolean.Set' && row.params.value === true).length, 1);
    }
  }
});
for (const invalid of ['true', 'RPC source', 'missing source', 'negative clock'])
test(`zero-timestamp recovery rejects unsupported initialization: ${invalid}`, async t => {
  const { f } = await rebootFixture(t);
  f.sources.set('start_charging', invalid === 'RPC source' ? 'rpc' : '');
  if (invalid === 'missing source') f.sources.delete('start_charging');
  f.fields.start_charging = invalid === 'true';
  f.setSourceTime('start_charging', invalid === 'negative clock' ? -1000 : 0);
  await f.adapter.refresh(); f.setNow(NOW + 15000); await f.adapter.refresh();
  f.setNow(NOW + 20000); await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().controlReady, false);
  assert.notEqual(f.adapter.snapshot().reboot.incident.phase, 'ready');
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0);
});
test('a zero timestamp outside confirmed reboot recovery does not acquire readiness', async t => {
  const f = fixture(t); f.fields.start_charging = false; f.sources.set('start_charging', ''); f.setSourceTime('start_charging', 0);
  await f.ready(); assert.equal(f.adapter.snapshot().controlReady, false);
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0);
});
test('zero-timestamp recovery preserves a positively observed later native Stop', async t => {
  const { f, session } = await rebootFixture(t);
  f.sources.set('start_charging', ''); f.setSourceTime('start_charging', 0);
  const c = createShellyController({ adapter: f.adapter, initialState: { version: 1, association: f.adapter.association,
    sessionId: session.sessionId, phase: 'released', manual: null, ownedPause: false, pending: null,
    lastStart: true, lastStartAt: NOW }, clock: f.now, canControl: () => true });
  t.after(() => c.close());
  const input = { enabled: true, plan: { periods: [{ startAt: NOW, endAt: null }] } };
  await c.update(input); f.setNow(NOW + 15000); await c.update(input);
  f.setNow(NOW + 17000); f.delta('start_charging', { value: false, source: 'rpc' });
  f.sources.set('start_charging', ''); f.setSourceTime('start_charging', 0);
  for (const at of [20000, 25000, 30000]) { f.setNow(NOW + at); await c.update(input); }
  assert.equal(f.adapter.snapshot().controlReady, false, 'contradictory untimed readback cannot clear the independent event');
  assert.ok(f.adapter.snapshot().permissionEvents.some(row => row.commandSource === 'rpc' && row.value === false));
  f.sources.set('start_charging', 'rpc'); f.setSourceTime('start_charging', NOW + 17000);
  f.setNow(NOW + 35000); await c.update(input);
  assert.equal(c.status().manual?.kind, 'stop');
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set' && row.params.value === true).length, 0);
});
test('untimed reboot baseline rolls back failed publication and survives another real reboot', async t => {
  const { f, session } = await rebootFixture(t);
  f.sources.set('start_charging', ''); f.setSourceTime('start_charging', 0);
  await f.adapter.refresh(); f.setNow(NOW + 15000); await f.adapter.refresh();
  const before = structuredClone(f.adapter.snapshot().fields.start_charging);
  f.setFailWhen(state => state.fields.start_charging?.nativeUpdatedAt === 0);
  f.setNow(NOW + 20000); await f.adapter.refresh();
  assert.deepEqual(f.adapter.snapshot().fields.start_charging, before);
  assert.equal(f.adapter.snapshot().controlReady, false);
  f.setFailWhen(null); f.setNow(NOW + 25000); await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().controlReady, true);
  const epoch = f.adapter.snapshot().reboot.epoch;
  f.setBootAt(NOW + 30000); f.setNow(NOW + 35000); await f.adapter.refresh();
  f.setNow(NOW + 40000); await f.adapter.refresh(); f.setNow(NOW + 45000); await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().controlReady, true);
  assert.notEqual(f.adapter.snapshot().reboot.epoch, epoch);
  assert.equal(f.adapter.snapshot().fields.start_charging.measuredAt, null);
  assert.deepEqual(f.adapter.snapshot().session, session);
  const state = f.values.get(`charging:shelly:${f.adapter.association}`);
  validateShellyAcquisitionState(state, f.adapter.association);
  for (const change of [row => { row.fields.start_charging.nativeUpdatedAt = 1; },
    row => { delete row.fields.start_charging.bootEpoch; }, row => { row.fields.start_charging.value = true; },
    row => { row.fields.start_charging.readback.extra = true; },
    row => { row.boot.incident = null; },
    row => { row.fields.start_charging.readback.requestedAt = NOW; },
    row => { row.fields.current_limit = structuredClone(row.fields.start_charging); }]) {
    const invalid = structuredClone(state); change(invalid);
    assert.throws(() => validateShellyAcquisitionState(invalid, f.adapter.association), /unsupported-shelly-state/);
  }
});
test('untimed reboot baseline cannot confirm an acknowledged earlier-boot command', async t => {
  const { f, session } = await rebootFixture(t);
  f.sources.set('start_charging', ''); f.setSourceTime('start_charging', 0);
  const pending = { association: f.adapter.association, sessionId: session.sessionId, role: 'start_charging', value: false,
    stage: 'accepted', dispatchedAt: NOW, acceptedAt: NOW + 1, expiresAt: NOW + 10000, revision: 1, reason: 'economic-window' };
  const c = createShellyController({ adapter: f.adapter, initialState: { version: 1, association: f.adapter.association,
    sessionId: session.sessionId, phase: 'uncertain', manual: null, ownedPause: false, pending },
    clock: f.now, canControl: () => true }); t.after(() => c.close());
  const input = { enabled: true, plan: { periods: [{ startAt: NOW, endAt: null }] } };
  await c.update(input); f.setNow(NOW + 15000); await c.update(input);
  f.setNow(NOW + 20000); const result = await c.update(input);
  assert.equal(result.phase, 'uncertain'); assert.deepEqual(result.pending, pending);
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0);
});
test('untimed permission retains packet admission time separately from its unknown native clock', async t => {
  const { f } = await rebootFixture(t);
  f.sources.set('start_charging', ''); f.setSourceTime('start_charging', 0);
  await f.adapter.refresh(); f.setNow(NOW + 15000); await f.adapter.refresh();
  f.setNow(NOW + 20000); await f.adapter.refresh();
  f.setNow(NOW + 25000); f.fields.current_limit = 10; f.setSourceTime('current_limit', NOW + 25400);
  const reading = f.adapter.refresh(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.adapter.snapshot().controlReady, false);
  f.setNow(NOW + 25401); await new Promise(resolve => setTimeout(resolve, 450)); await reading;
  const field = f.adapter.snapshot().fields.start_charging;
  assert.equal(f.adapter.snapshot().controlReady, true);
  assert.equal(field.measuredAt, null); assert.equal(field.admittedAt, undefined);
  assert.equal(field.readback.receivedAt, NOW + 25000); assert.equal(field.readback.admittedAt, NOW + 25401);
  validateShellyAcquisitionState(f.values.get(`charging:shelly:${f.adapter.association}`), f.adapter.association);
});
test('durable uptime anchor follows meaningful acquisition writes without heartbeat writes', async t => {
  const f = fixture(t); f.setBootAt(NOW - 100000);
  for (const role of ['work_state', 'phase_info']) f.setSourceTime(role, NOW);
  await f.ready();
  const key = `charging:shelly:${f.adapter.association}`;
  let writes = 0;
  const set = f.values.set.bind(f.values);
  f.values.set = (...args) => { writes++; return set(...args); };
  f.setNow(NOW + 5000); await f.adapter.refresh();
  f.setNow(NOW + 10000); await f.adapter.refresh();
  assert.equal(writes, 0, 'uptime alone creates no durable acquisition heartbeat');
  f.setNow(NOW + 200000); f.setSourceTime('phase_info', NOW + 200000);
  await f.adapter.refresh();
  f.setNow(NOW + 205000); f.setSourceTime('phase_info', NOW + 205000); await f.adapter.refresh();
  assert.ok(f.values.get(key).boot.anchor.uptime >= 300, 'existing physical evidence write checkpoints recent uptime');
});
test('failed evidence commit rolls back its piggybacked uptime anchor and retries cleanly', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-evse-boot-checkpoint-'));
  const store = new Store(join(directory, 'recording.sqlite')), f = fixture(t, {}, store);
  t.after(async () => { f.adapter.close(); await store.close(); rmSync(directory, { recursive: true, force: true }); });
  f.setBootAt(NOW - 100000); await f.ready();
  const key = `charging:shelly:${f.adapter.association}`;
  const original = structuredClone(store.getState(key).boot.anchor);
  const runWrite = store.runWrite.bind(store); let failCommit = true, rejected = false;
  store.runWrite = (operation, options) => runWrite(() => {
    const result = operation();
    if (failCommit && store.getState(key)?.boot.anchor.uptime >= 300) {
      rejected = true; throw new Error('Synthetic failure after uptime checkpoint write');
    }
    return result;
  }, options);
  f.setNow(NOW + 200000); await f.adapter.refresh();
  f.setNow(NOW + 205000); await f.adapter.refresh();
  assert.equal(rejected, true);
  assert.deepEqual(store.getState(key).boot.anchor, original);
  assert.deepEqual(f.adapter.snapshot().reboot.anchor, original);
  failCommit = false;
  f.setNow(NOW + 210000); await f.adapter.refresh();
  assert.ok(store.getState(key).boot.anchor.uptime >= 300);
  assert.deepEqual(f.adapter.snapshot().reboot.anchor, store.getState(key).boot.anchor);
  assert.equal(f.adapter.snapshot().controlReady, true);
});
test('restart detects reboot whose uptime exceeds the original tracking anchor', async t => {
  const f = fixture(t); f.setBootAt(NOW - 100000); await f.ready();
  const session = f.adapter.snapshot().session;
  f.setNow(NOW + 200000); await f.adapter.refresh();
  f.setNow(NOW + 205000); await f.adapter.refresh();
  f.restartAdapter(); f.setBootAt(NOW + 220000); f.setNow(NOW + 370000);
  f.fields.work_state = 'charger_insert'; f.fields.start_charging = false; f.fields.current_limit = 12;
  for (const role of ['work_state', 'start_charging', 'current_limit']) {
    f.sources.set(role, 'sys'); f.setSourceTime(role, NOW - 1000);
  }
  f.fields.phase_info.total_power = 0;
  for (const phase of ['phase_a', 'phase_b', 'phase_c']) Object.assign(f.fields.phase_info[phase], { current: 0, power: 0 });
  await f.ready();
  f.setNow(NOW + 375000); await f.adapter.refresh();
  f.setNow(NOW + 380000); await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().reboot.incident?.phase, 'ready');
  assert.deepEqual(f.adapter.snapshot().session, session);
});
test('unprovable boot seeds only volatile tracking so a later observed reboot can recover', async t => {
  const f = fixture(t); f.setBootAt(NOW - 100000); await f.ready();
  const key = `charging:shelly:${f.adapter.association}`;
  const original = structuredClone(f.values.get(key).boot.anchor);
  f.restartAdapter(); f.setNow(NOW + 300000); f.setBootAt(NOW + 150000); await f.ready();
  assert.equal(f.adapter.snapshot().reboot.incident, null, 'an unprovable boot creates no incident');
  assert.deepEqual(f.values.get(key).boot.anchor, original, 'an unverified epoch cannot replace the durable anchor');
  f.fields.work_state = 'charger_insert'; f.fields.start_charging = false; f.fields.current_limit = 12;
  for (const role of ['work_state', 'start_charging', 'current_limit']) {
    f.sources.set(role, 'sys'); f.setSourceTime(role, NOW - 1000);
  }
  f.fields.phase_info.total_power = 0;
  for (const phase of ['phase_a', 'phase_b', 'phase_c']) Object.assign(f.fields.phase_info[phase], { current: 0, power: 0 });
  f.setNow(NOW + 600000); f.setBootAt(NOW + 480000); await f.adapter.refresh();
  f.setNow(NOW + 605000); await f.adapter.refresh();
  f.setNow(NOW + 610000); await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().reboot.incident?.phase, 'ready');
  assert.equal(f.adapter.snapshot().reboot.events.filter(row => row.code === 'shelly-reboot-observed').length, 1);
});
test('confirmed charger reboot reconciles backward initialization without a plug edge or another SYS incident', async t => {
  const { f, session } = await rebootFixture(t);
  await f.adapter.refresh(); assert.equal(f.adapter.snapshot().commandBlockReason, 'evse-reboot-checking');
  f.setNow(NOW + 15000); await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().reboot.incident.phase, 'reconciling');
  assert.equal(f.adapter.snapshot().controlReady, false);
  f.setNow(NOW + 20000); await f.adapter.refresh();
  const s = f.adapter.snapshot();
  assert.equal(s.reboot.incident.phase, 'ready'); assert.equal(s.controlReady, true);
  assert.deepEqual(s.session, session); assert.equal(s.fields.work_state.value, 'charger_insert');
  assert.equal(s.fields.work_state.measuredAt, NOW - 1000);
  assert.equal(s.fields.work_state.rebootBaseline, s.reboot.epoch);
  assert.equal(s.permissionEvents.length, 0);
  assert.equal(s.reboot.events.filter(row => row.code === 'shelly-reboot-observed').length, 1);
  assert.equal(s.reboot.events.filter(row => row.code === 'shelly-reboot-reconciliation').length, 1);
  validateShellyAcquisitionState(f.values.values().next().value, f.adapter.association);
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0);
  assert(f.gaps.some(row => row.quality.includes('meter-report-gap')));
});
test('reboot recovery restores Automatic charging through the normal command path', async t => {
  const { f, session } = await rebootFixture(t);
  const saved = { version: 1, association: f.adapter.association, sessionId: session.sessionId,
    phase: 'released', manual: null, ownedPause: false, pending: null, lastStart: true, lastStartAt: NOW };
  const c = createShellyController({ adapter: f.adapter, initialState: saved, clock: f.now, canControl: () => true });
  t.after(() => c.close());
  const input = { enabled: true, plan: { periods: [{ startAt: NOW, endAt: null }] } };
  await c.update(input);
  f.setNow(NOW + 15000); await c.update(input);
  f.setNow(NOW + 20000); const result = await c.update(input);
  assert.equal(result.devicePermissionHeld, false); assert.equal(f.fields.start_charging, true);
  assert.equal(result.phase, 'released'); assert.equal(result.pending, null);
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set' && row.params.value === true).length, 1);
  assert.equal(f.adapter.snapshot().reboot.events.filter(row => row.code === 'shelly-reboot-restored').length, 1);
});
test('reboot waiting and Pause recover without claiming a new Stop or physical charging', async t => {
  for (const pause of [false, true]) await t.test(pause ? 'Pause' : 'economic wait', async t => {
    const { f, session } = await rebootFixture(t);
    const c = createShellyController({ adapter: f.adapter, initialState: { version: 1, association: f.adapter.association,
      sessionId: session.sessionId, phase: 'waiting', manual: null, ownedPause: true, pending: null,
      lastStart: false, lastStartAt: NOW }, clock: f.now, canControl: () => true });
    t.after(() => c.close());
    const input = { enabled: true, plan: { id: 'synthetic-reboot-plan', deadlineAt: NOW + 120000,
      periods: [{ startAt: NOW + 60000, endAt: null }] },
      ...(pause ? { sessionPause: { connectedAt: session.connectedAt, requestedAt: NOW + 1 } } : {}) };
    await c.update(input); f.setNow(NOW + 15000); await c.update(input);
    f.setNow(NOW + 20000); const result = await c.update(input);
    assert.equal(result.pending, null); assert.equal(result.phase, 'waiting');
    assert.equal(result.pauseConfirmed, true);
    assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 0);
    assert.equal(f.adapter.snapshot().reboot.events.findLast(row => row.code === 'shelly-reboot-restored')?.reboot.outcome, 'waiting');
  });
});

test('reboot with native auto-charge enabled reapplies retained Pause through a real Stop', async t => {
  const { f, session } = await rebootFixture(t, { autoCharge: true });
  const c = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
  t.after(() => c.close());
  const input = { enabled: true, sessionPause: { connectedAt: session.connectedAt, requestedAt: NOW } };
  await c.update(input);
  f.setNow(NOW + 15000); await c.update(input);
  f.setNow(NOW + 20000); const result = await c.update(input);
  assert.equal(result.phase, 'waiting'); assert.equal(f.fields.start_charging, false);
  assert.equal(result.sessionPause.confirmed, true);
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set' && row.params.value === false).length, 1);
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set' && row.params.value === true).length, 0);
  assert.deepEqual(f.adapter.snapshot().session, session);
});
test('a positively ordered post-reboot unplug ends the retained physical session', async t => {
  const { f, session } = await rebootFixture(t);
  f.fields.work_state = 'charger_free'; f.setSourceTime('work_state', NOW + 10000);
  await f.adapter.refresh();
  f.setNow(NOW + 15000); await f.adapter.refresh();
  f.setNow(NOW + 20000); await f.adapter.refresh();
  const snapshot = f.adapter.snapshot();
  assert.equal(snapshot.reboot.incident.phase, 'ready');
  assert.equal(snapshot.session.connected, false);
  assert.notEqual(snapshot.session.sessionId, session.sessionId);
  assert.equal(snapshot.reboot.incident.connectedAt, null, 'the witnessed unplug preceded boot confirmation');
  assert.equal(snapshot.reboot.incident.reason, 'reconciled');
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0);
});
test('restart during reboot verification revalidates two rounds and never renews the physical session', async t => {
  const { f, session } = await rebootFixture(t);
  await f.adapter.refresh(); f.setNow(NOW + 15000); await f.adapter.refresh();
  const epoch = f.adapter.snapshot().reboot.epoch;
  f.restartAdapter(); f.setNow(NOW + 20000); await f.ready();
  assert.equal(f.adapter.snapshot().controlReady, false);
  f.setNow(NOW + 25000); await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().controlReady, true); assert.equal(f.adapter.snapshot().reboot.epoch, epoch);
  assert.deepEqual(f.adapter.snapshot().session, session);
  assert.equal(f.adapter.snapshot().reboot.events.filter(row => row.code === 'shelly-reboot-observed').length, 1);
});
test('a later independent Stop during reboot verification wins over saved Automatic intent', async t => {
  const { f, session } = await rebootFixture(t);
  const c = createShellyController({ adapter: f.adapter, initialState: { version: 1, association: f.adapter.association,
    sessionId: session.sessionId, phase: 'released', manual: null, ownedPause: false, pending: null,
    lastStart: true, lastStartAt: NOW }, clock: f.now, canControl: () => true }); t.after(() => c.close());
  const input = { enabled: true, plan: { periods: [{ startAt: NOW, endAt: null }] } };
  await c.update(input); f.setNow(NOW + 15000); await c.update(input);
  f.setNow(NOW + 17000); f.delta('start_charging', { value: false, source: 'rpc' });
  await new Promise(resolve => setImmediate(resolve)); await c.update(input);
  f.setNow(NOW + 22000); await c.update(input);
  f.setNow(NOW + 27000); const result = await c.update(input);
  assert.equal(f.fields.start_charging, false); assert.equal(result.manual?.kind, 'stop');
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set' && row.params.value === true).length, 0);
});
test('failed reboot baseline persistence leaves the previous fields and session intact', async t => {
  const { f, session } = await rebootFixture(t);
  await f.adapter.refresh(); f.setNow(NOW + 15000); await f.adapter.refresh();
  const prior = f.adapter.snapshot().fields.work_state;
  f.setNow(NOW + 20000); f.setFail(true); await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().controlReady, false);
  assert.deepEqual(f.adapter.snapshot().fields.work_state, prior); assert.deepEqual(f.adapter.snapshot().session, session);
  f.setFail(false); f.setNow(NOW + 25000); await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().controlReady, true);
});
test('another reboot supersedes an unfinished incident without refreshing SYS retry budgets', async t => {
  const { f } = await rebootFixture(t);
  await f.adapter.refresh(); f.setNow(NOW + 15000); await f.adapter.refresh();
  const first = f.adapter.snapshot().reboot.epoch;
  f.setBootAt(NOW + 18000); f.setNow(NOW + 20000); await f.adapter.refresh();
  f.setNow(NOW + 25000); await f.adapter.refresh();
  assert.notEqual(f.adapter.snapshot().reboot.epoch, first);
  const events = f.adapter.snapshot().reboot.events;
  assert.equal(events.filter(row => row.code === 'shelly-reboot-observed').length, 2);
  assert.equal(events.filter(row => row.code === 'shelly-reboot-superseded').length, 1);
  assert.equal(events.filter(row => row.code === 'shelly-reboot-restored').length, 0);
});
test('a stale reply in the previous boot cannot replace a reconciled current field', async t => {
  const { f } = await rebootFixture(t); let release;
  f.holdReplies((frame, reply) => frame.method === 'Enum.GetStatus' ? (release = reply, true) : false);
  const old = f.adapter.rpc('Enum.GetStatus', { owner: 'service:0', role: 'work_state' }, { statusReadback: true });
  await new Promise(resolve => setImmediate(resolve));
  await f.adapter.refresh(); f.setNow(NOW + 15000); await f.adapter.refresh();
  f.setNow(NOW + 20000); await f.adapter.refresh();
  const before = f.adapter.snapshot().fields.work_state;
  release(); await old;
  assert.deepEqual(f.adapter.snapshot().fields.work_state, before);
});

test('retained Charge now recovers with Automatic off and keeps both SYS retry budgets', async t => {
  const { f, session } = await rebootFixture(t);
  const c = createShellyController({ adapter: f.adapter, initialState: { version: 1, association: f.adapter.association,
    sessionId: session.sessionId, phase: 'released', manual: null, ownedPause: false, pending: null,
    lastStart: true, lastStartAt: NOW, compatibility: { sessionId: session.sessionId, connectedAt: session.connectedAt,
      sequence: 0, scheduledRetries: 5, requestAt: NOW, chargeNowRetries: 2, start: null, incident: null, events: [] } },
  clock: f.now, canControl: () => true }); t.after(() => c.close());
  const input = { enabled: false, chargeNow: { connectedAt: session.connectedAt, requestedAt: NOW } };
  await c.update(input); f.setNow(NOW + 15000); await c.update(input);
  f.setNow(NOW + 20000); const result = await c.update(input);
  assert.equal(f.fields.start_charging, true); assert.equal(result.pending, null); assert.equal(result.enabled, false);
  assert.equal(result.compatibility.scheduledRetries, 5); assert.equal(result.compatibility.chargeNowRetries, 2);
  assert.equal(result.snapshot.powerKw, 0, 'A confirmed Start is not invented physical charging');
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 1);
});
test('fresh native restrictions withhold reboot recovery and clear through ordinary polling', async t => {
  const { f } = await rebootFixture(t); f.serviceStatus.flags = ['synthetic-protection'];
  await f.adapter.refresh(); f.setNow(NOW + 15000); await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().controlReady, false);
  assert.equal(f.adapter.snapshot().reboot.incident.reason, 'native-restriction');
  f.serviceStatus.flags = []; f.setNow(NOW + 20000); await f.adapter.refresh();
  f.setNow(NOW + 25000); await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().controlReady, true);
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0);
});
test('a fresh independent scalar event fences an already staged reboot baseline', async t => {
  const { f } = await rebootFixture(t);
  await f.adapter.refresh(); f.setNow(NOW + 15000); await f.adapter.refresh();
  let release;
  f.holdReplies((frame, reply) => frame.method === 'Schedule.List' ? (release = reply, true) : false);
  f.setNow(NOW + 20000); const read = f.adapter.refresh(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof release, 'function');
  f.setNow(NOW + 21000); f.delta('start_charging', { value: false, source: 'rpc', last_update_ts: (NOW + 21000) / 1000 });
  await new Promise(resolve => setImmediate(resolve)); release(); await read;
  const s = f.adapter.snapshot();
  assert.equal(s.controlReady, false); assert.notEqual(s.reboot.incident.phase, 'ready');
  assert.equal(s.fields.start_charging.commandSource, 'rpc');
  assert.equal(s.fields.start_charging.measuredAt, NOW + 21000);
});

test('reboot initialization cannot replace a saved manual current ceiling', async t => {
  const { f, session } = await rebootFixture(t, { limiterEnabled: true });
  const c = createShellyController({ adapter: f.adapter, initialState: { version: 1, association: f.adapter.association,
    sessionId: session.sessionId, phase: 'released', manual: null, manualCurrentA: 8, ownedPause: false, pending: null,
    lastStart: true, lastStartAt: NOW, lastCurrent: 8, lastCurrentAtSource: NOW, lastCurrentInstructionAt: NOW },
  clock: f.now, canControl: () => true }); t.after(() => c.close());
  const input = { enabled: true, plan: { periods: [{ startAt: NOW, endAt: null }] } };
  await c.update(input); f.setNow(NOW + 15000); await c.update(input);
  f.setNow(NOW + 20000); const result = await c.update(input);
  assert.equal(result.manualCurrentA, 8); assert.equal(f.fields.current_limit, 8);
  assert.equal(f.fields.start_charging, true); assert.equal(result.pending, null);
});
test('a confirmed reboot cannot turn an older command acknowledgement into current confirmation', async t => {
  const { f, session } = await rebootFixture(t);
  const original = { association: f.adapter.association, sessionId: session.sessionId, role: 'start_charging', value: true,
    stage: 'accepted', dispatchedAt: NOW, acceptedAt: NOW + 1, expiresAt: NOW + 10000, revision: 1, reason: 'economic-window' };
  const c = createShellyController({ adapter: f.adapter, initialState: { version: 1, association: f.adapter.association,
    sessionId: session.sessionId, phase: 'uncertain', manual: null, ownedPause: false, pending: original },
  clock: f.now, canControl: () => true }); t.after(() => c.close());
  const input = { enabled: true, plan: { periods: [{ startAt: NOW, endAt: null }] } };
  await c.update(input); f.setNow(NOW + 15000); await c.update(input);
  f.setNow(NOW + 20000); const result = await c.update(input);
  assert.equal(result.phase, 'uncertain'); assert.deepEqual(result.pending, original);
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0);
  assert.equal(f.adapter.snapshot().reboot.incident.controlRestoredAt, null);
});
test('boot tracking can be introduced without invalidating ordinary current-format command readback', async t => {
  const f = fixture(t); await f.ready(); const session = f.adapter.snapshot().session;
  f.setBootAt(NOW - 100000); f.setNow(NOW + 1000);
  const c = createShellyController({ adapter: f.adapter, initialState: { version: 1, association: f.adapter.association,
    sessionId: session.sessionId, phase: 'released', manual: null, ownedPause: false, pending: null,
    lastStart: true, lastStartAt: NOW }, clock: f.now, canControl: () => true }); t.after(() => c.close());
  const result = await c.update({ enabled: true, plan: { periods: [{ startAt: NOW + 60000, endAt: null }] } });
  assert.equal(result.pending, null); assert.equal(f.fields.start_charging, false);
  assert.equal(f.adapter.snapshot().reboot.incident, null);
  assert.equal(f.adapter.snapshot().reboot.events.length, 0);
});

test('a cached preboot electrical sample cannot qualify recovery even with a fresh correlated receipt', async t => {
  const { f } = await rebootFixture(t);
  f.fields.phase_info.total_power = 8.28;
  for (const phase of ['phase_a', 'phase_b', 'phase_c']) Object.assign(f.fields.phase_info[phase], { current: 12, power: 2.76 });
  f.setSourceTime('phase_info', NOW);
  await f.adapter.refresh(); f.setNow(NOW + 15000); await f.adapter.refresh();
  f.setNow(NOW + 20000); await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().controlReady, false);
  assert.equal(f.adapter.snapshot().reboot.incident.reason, 'readback-required');
  f.fields.phase_info.total_power = 0;
  for (const phase of ['phase_a', 'phase_b', 'phase_c']) Object.assign(f.fields.phase_info[phase], { current: 0, power: 0 });
  f.setNow(NOW + 25000); f.setSourceTime('phase_info', NOW + 25000); await f.adapter.refresh();
  f.setNow(NOW + 30000); f.setSourceTime('phase_info', NOW + 30000); await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().controlReady, true);
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0);
});

test('an old disconnected startup value cannot retain a live connection or invent an unplug boundary', async t => {
  const { f, session } = await rebootFixture(t);
  f.fields.work_state = 'charger_free'; f.setSourceTime('work_state', NOW - 1000);
  await f.adapter.refresh(); f.setNow(NOW + 15000); await f.adapter.refresh();
  f.setNow(NOW + 20000); await f.adapter.refresh();
  const blocked = f.adapter.snapshot();
  assert.equal(blocked.controlReady, false); assert.equal(blocked.pluggedIn, null);
  assert.equal(blocked.reboot.incident.reason, 'session-changed');
  assert.deepEqual(blocked.session, session, 'The saved scope is historical until a supported physical boundary arrives');
  assert.equal(blocked.reboot.events.filter(row => row.code === 'shelly-reboot-reconciliation').length, 1,
    'The startup inconsistency is recorded even while recovery is blocked');
  f.setNow(NOW + 21000); f.delta('work_state', { value: 'charger_free', source: 'sys', last_update_ts: (NOW + 21000) / 1000 });
  await new Promise(resolve => setImmediate(resolve)); await f.adapter.refresh();
  f.setNow(NOW + 26000); await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().session.connected, false);
  assert.equal(f.adapter.snapshot().session.lastDisconnectedAt, NOW + 21000);
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0);
});

test('failure at the baseline publication itself rolls back every staged setting and can retry', async t => {
  const { f, session } = await rebootFixture(t);
  await f.adapter.refresh(); f.setNow(NOW + 15000); await f.adapter.refresh();
  const before = f.adapter.snapshot().fields.work_state;
  f.setFailWhen(state => state.boot?.incident?.phase === 'ready');
  f.setNow(NOW + 20000); await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().controlReady, false);
  assert.equal(f.adapter.snapshot().reboot.incident.phase, 'reconciling');
  assert.deepEqual(f.adapter.snapshot().fields.work_state, before);
  assert.deepEqual(f.adapter.snapshot().session, session);
  f.setFailWhen(null); f.setNow(NOW + 25000); await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().controlReady, true);
  assert.equal(f.adapter.snapshot().reboot.events.filter(row => row.code === 'shelly-reboot-reconciliation').length, 1);
});

test('unacknowledged reboot evidence stays bounded without corrupting persisted state on overflow', async t => {
  const { f } = await rebootFixture(t);
  await f.adapter.refresh(); f.setNow(NOW + 15000); await f.adapter.refresh();
  f.setNow(NOW + 20000); await f.adapter.refresh();
  const key = `charging:shelly:${f.adapter.association}`, saved = f.values.get(key);
  const evidence = saved.boot.events.find(row => row.code === 'shelly-reboot-observed');
  saved.boot.events = Array.from({ length: 128 }, (_, index) => ({ ...structuredClone(evidence), sequence: index + 1 }));
  saved.boot.sequence = 128; f.values.set(key, saved); f.restartAdapter(); await f.ready();
  f.setBootAt(NOW + 25000); f.setNow(NOW + 30000); await f.adapter.refresh();
  f.setNow(NOW + 35000); await f.adapter.refresh();
  const blocked = f.adapter.snapshot();
  assert.equal(blocked.controlReady, false); assert.equal(blocked.error, 'evse-reboot-report-overflow');
  assert.equal(blocked.commandBlockReason, 'evse-reboot-report-overflow');
  assert.equal(blocked.reboot.events.length, 128); assert.equal(blocked.reboot.sequence, 128);
  validateShellyAcquisitionState(f.values.get(key), f.adapter.association);
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0);
});

test('a failed worker source-time save preserves an independently started native read', { timeout: 10_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-evse-worker-requests-'));
  const store = new Store(join(directory, 'recording.sqlite')), f = fixture(t, {}, store);
  let release, reply;
  t.after(async () => {
    release?.(); f.adapter.close(); await store.close(); rmSync(directory, { recursive: true, force: true });
  });
  await f.ready(); await store.runWrite(() => {}); await store.startWriter();
  let entered;
  const held = new Promise(resolve => { entered = resolve; });
  const resumed = new Promise(resolve => { release = resolve; });
  const request = store.writer.request.bind(store.writer);
  let intercepted = false;
  store.writer.request = async (operation, args) => {
    if (operation === 'commit' && !intercepted) {
      intercepted = true; entered(); await resumed;
      throw Object.assign(new Error('Synthetic source-time commit failure'), { code: 'ERR_SQLITE_ERROR', errcode: 10 });
    }
    return request(operation, args);
  };
  f.setNow(NOW + 1000); f.setSourceTime('phase_info', f.now() + 25);
  const original = f.adapter.rpc('Object.GetStatus', { owner: 'service:0', role: 'phase_info' }, { statusReadback: true });
  void original.catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.adapter.snapshot().commandBlockReason, 'evse-source-time-pending');
  f.setNow(f.now() + 25); await held;
  f.holdReplies((frame, respond) => { if (frame.method === 'Schedule.List') { reply = respond; return true; } return false; });
  const newer = f.adapter.rpc('Schedule.List');
  void newer.catch(() => {});
  await new Promise(resolve => setImmediate(resolve)); assert.equal(typeof reply, 'function');
  release(); await store.whenWritesSettled();
  reply(); await store.runWrite(() => {});
  // The RPC's own deadline bounds this receipt. A separate 200 ms polling
  // window confuses slower persistence on constrained hosts with lost ownership.
  // If rollback loses the newer owner, this still rejects at the native deadline.
  assert.deepEqual(await newer, f.schedules);
  await original;
});

for (const completion of ['reply', 'timeout'])
test(`malformed Shelly RPC outcomes cannot complete a request, cancel its deadline or become native evidence: ${completion}`, async t => {
  const f = fixture(t); await f.ready(); f.setNow(NOW + 1000);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let frame, reply, settled = false;
  f.holdReplies((request, respond) => {
    if (request.method !== 'Boolean.Set') return false;
    frame = request; reply = respond; return true;
  });
  const request = f.adapter.rpc('Boolean.Set', { owner: 'service:0', role: 'start_charging', value: false },
    { mutation: true, guard: () => true }).finally(() => { settled = true; });
  void request.catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  for (const outcome of [{}, { result: null, error: { code: -1 } }, { result: null, error: null },
    { error: null }, { error: false }, { error: {} }, { error: { code: '-1' } }, { error: { code: 1.5 } }, null, []]) {
    const body = outcome === null || Array.isArray(outcome) ? outcome
      : { id: frame.id, src: 'synthetic-evse', dst: frame.src, ...outcome };
    f.client.emit('message', `${frame.src}/rpc`, Buffer.from(JSON.stringify(body)), {});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    assert.equal(f.adapter.snapshot().controlReady, true);
  }
  if (completion === 'reply') {
    reply(); await request;
    assert.equal(f.adapter.snapshot().rpcDiagnostics.series.find(row => row.method === 'Boolean.Set').replies, 1);
  } else {
    const timeout = assert.rejects(request, { code: 'evse-command-unconfirmed' });
    f.setNow(NOW + 11000); t.mock.timers.tick(10000); await timeout;
    const diagnostics = f.adapter.snapshot().rpcDiagnostics;
    assert.equal(diagnostics.series.find(row => row.method === 'Boolean.Set').replies, 0);
    assert.equal(diagnostics.retainedReferences, 1);
    reply(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.adapter.snapshot().rpcDiagnostics.retainedReferences, 0, 'Only a supported late reply consumes the original reference');
  }
  assert.equal(f.adapter.snapshot().fields.start_charging.value, true, 'Acknowledgement remains distinct from native readback');
});

for (const mutation of [false, true]) for (const delay of [7700, 9999])
test(`Shelly ${mutation ? 'command acknowledgement' : 'native read'} succeeds after ${delay} ms`, async t => {
  const f = fixture(t); await f.ready();
  f.setNow(NOW + 1000);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let elapsed = 0, reply, settled = false;
  t.mock.method(performance, 'now', () => elapsed);
  const method = mutation ? 'Boolean.Set' : 'Number.GetStatus';
  f.holdReplies((frame, respond) => {
    if (frame.method !== method) return false;
    reply = respond; return true;
  });
  const before = structuredClone(f.adapter.snapshot().fields.current_limit);
  if (!mutation) f.fields.current_limit = 7;
  const request = f.adapter.rpc(method, { owner: 'service:0', role: mutation ? 'start_charging' : 'current_limit',
    ...(mutation ? { value: false } : {}) }, mutation ? { mutation: true, guard: () => true } : { statusReadback: true })
    .finally(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof reply, 'function');
  elapsed = delay; f.setNow(NOW + 1000 + delay); t.mock.timers.tick(delay);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, 'The original request remains pending beyond five seconds');
  assert.deepEqual(f.adapter.snapshot().fields.current_limit, before, 'A pending reply supplies no new native evidence');
  reply(); await request;
  t.mock.timers.tick(10000 - delay);
  assert.equal(f.adapter.snapshot().lastRpcTimeout, null);
  assert.equal(f.adapter.snapshot().rpcDiagnostics.retainedReferences, 0);
  assert.equal(f.events.some(row => row.type.startsWith('shelly-rpc-')), false);
  if (!mutation) assert.equal(f.adapter.snapshot().fields.current_limit.value, 7);
  assert.equal(f.writes.filter(row => row.method === method).length, 1, 'One publication, without replay');
});

for (const kind of ['success', 'error', 'query', 'reconnect', 'report', 'recording-failure'])
test(`late RPC recording is passive and keeps the ten-second deadline: ${kind}`, async t => {
  const f = fixture(t); await f.ready();
  const captured = [];
  if (kind === 'report') f.engine.charging = { sessionDiagnostics: { rpcReportId: () => 'c'.repeat(64), recordRpcDiagnostic(code, payload) {
    captured.push({ type: code, payload }); return true;
  } } };
  if (kind === 'recording-failure') f.store.event = (type, payload) => {
    captured.push({ type, payload }); throw Error('fixture-recording-failure');
  };
  const rows = kind === 'report' || kind === 'recording-failure' ? captured : f.events;
  let reply, expire, handle, frame;
  const timeout = globalThis.setTimeout;
  const timerMock = t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    const timer = timeout(callback, ms, ...args);
    if (ms === 10000) { expire = callback; handle = timer; }
    return timer;
  });
  const query = kind === 'query', method = query ? 'Number.GetStatus' : 'Boolean.Set';
  f.holdReplies((request, respond) => {
    if (request.method !== method) return false;
    frame = request; reply = respond; return true;
  });
  const original = structuredClone(f.adapter.snapshot().fields);
  if (query) f.fields.current_limit = 7;
  const rejected = assert.rejects(f.adapter.rpc(method,
    query ? { owner: 'service:0', role: 'current_limit' } : { owner: 'service:0', role: 'start_charging', value: false },
    query ? { statusReadback: true } : { mutation: true, guard: () => true }),
  { code: query ? 'evse-read-timeout' : 'evse-command-unconfirmed' });
  await new Promise(resolve => setImmediate(resolve)); timerMock.mock.restore();
  assert.equal(typeof expire, 'function'); clearTimeout(handle);
  f.setNow(NOW + 10000); expire(); await rejected;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rows.filter(row => row.type === 'shelly-rpc-timeout').length, 1);
  assert.equal(f.adapter.snapshot().lastRpcTimeout.requestedAt, NOW);
  assert.equal(f.adapter.snapshot().rpcDiagnostics.retainedReferences, 1);
  if (kind === 'reconnect') {
    f.client.emit('offline'); await f.ready();
    assert.equal(f.adapter.snapshot().rpcDiagnostics.retainedReferences, 1);
  }
  const before = structuredClone(f.adapter.snapshot().fields);
  f.setNow(NOW + 11500);
  const body = { id: frame.id, src: 'synthetic-evse', dst: frame.src, result: null };
  for (const [change, packet] of [[{ src: 'fixture-other-device' }, {}], [{ dst: 'fixture-other-client' }, {}], [{}, { retain: true }]])
    f.client.emit('message', `${frame.src}/rpc`, Buffer.from(JSON.stringify({ ...body, ...change })), packet);
  assert.equal(f.adapter.snapshot().rpcDiagnostics.retainedReferences, 1, 'Unmatched/retained replies do not consume the reference');
  if (kind === 'error') {
    delete body.result; body.error = { code: -104, message: 'fixture-private-error' };
    f.client.emit('message', `${frame.src}/rpc`, Buffer.from(JSON.stringify(body)), {});
  } else reply();
  await new Promise(resolve => setImmediate(resolve));
  const late = rows.filter(row => row.type === 'shelly-rpc-late-reply'); assert.equal(late.length, 1);
  assert.equal(late[0].payload.elapsedMs, 11500); assert.equal(late[0].payload.afterTimeoutMs, 1500);
  assert.equal(late[0].payload.replyBudgetMs, 10000);
  assert.equal(late[0].payload.outcome, kind === 'error' ? 'error' : 'success');
  assert.equal(late[0].payload.requestedValue, query ? undefined : false);
  assert.equal(late[0].payload.sameConnection, kind !== 'reconnect');
  assert.equal(late[0].payload.reportId, kind === 'report' ? 'c'.repeat(64) : null);
  assert.deepEqual(f.adapter.snapshot().fields, before, 'Late replies admit no readings');
  if (query) assert.equal(f.adapter.snapshot().fields.current_limit.value, original.current_limit.value);
  reply(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(rows.filter(row => row.type === 'shelly-rpc-late-reply').length, 1, 'Duplicate reply is ignored');
  assert.equal(f.writes.filter(row => row.method === method).length, 1, 'No command/query replay');
  assert.equal(f.adapter.snapshot().rpcDiagnostics.recording.failed, kind === 'recording-failure' ? 2 : 0);
  if (kind === 'report') assert.equal(f.events.filter(row => row.type.startsWith('shelly-rpc-')).length, 0, 'Report-owned evidence creates no duplicate operational row');
  assert.doesNotMatch(JSON.stringify(late), /fixture-private-error|stmq-evse-|"params"/);
});

test('worker source-time rollback cannot revive a timed-out native read', { timeout: 10_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-evse-worker-expiry-'));
  const store = new Store(join(directory, 'recording.sqlite')), f = fixture(t, {}, store);
  let release, reply, expire;
  t.after(async () => {
    release?.(); f.adapter.close(); await store.close(); rmSync(directory, { recursive: true, force: true });
  });
  await f.ready(); await store.runWrite(() => {}); await store.startWriter();
  const timeout = globalThis.setTimeout;
  const timerMock = t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    const handle = timeout(callback, ms, ...args);
    if (ms === 10000) { expire = callback; t.after(() => clearTimeout(handle)); }
    return handle;
  });
  f.fields.current_limit = 7;
  f.holdReplies((frame, respond) => { if (frame.method === 'Number.GetStatus') { reply = respond; return true; } return false; });
  const timedOut = assert.rejects(f.adapter.rpc('Number.GetStatus', { owner: 'service:0', role: 'current_limit' },
    { statusReadback: true }), { code: 'evse-read-timeout' });
  await new Promise(resolve => setImmediate(resolve)); timerMock.mock.restore();
  assert.equal(typeof expire, 'function'); assert.equal(typeof reply, 'function');
  let entered;
  const held = new Promise(resolve => { entered = resolve; });
  const resumed = new Promise(resolve => { release = resolve; });
  const request = store.writer.request.bind(store.writer);
  let intercepted = false;
  store.writer.request = async (operation, args) => {
    if (operation === 'commit' && !intercepted) {
      intercepted = true; entered(); await resumed;
      throw Object.assign(new Error('Synthetic source-time commit failure'), { code: 'ERR_SQLITE_ERROR', errcode: 10 });
    }
    return request(operation, args);
  };
  f.setNow(NOW + 1000); f.setSourceTime('phase_info', f.now() + 25);
  const original = f.adapter.rpc('Object.GetStatus', { owner: 'service:0', role: 'phase_info' }, { statusReadback: true });
  void original.catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.adapter.snapshot().commandBlockReason, 'evse-source-time-pending');
  f.setNow(f.now() + 25); await held;
  expire(); await timedOut;
  release(); await store.whenWritesSettled();
  reply(); await original; await store.runWrite(() => {});
  assert.equal(f.adapter.snapshot().fields.current_limit.value, 16,
    'An expired correlated reply cannot become a newly admitted native observation after rollback');
});

test('worker input admission and native reply share the original command timeout budget', { timeout: 10_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-evse-worker-budget-'));
  const store = new Store(join(directory, 'recording.sqlite')), f = fixture(t, {}, store);
  let release;
  t.after(async () => { release?.(); f.adapter.close(); await store.close(); rmSync(directory, { recursive: true, force: true }); });
  await f.ready(); await store.runWrite(() => {}); await store.startWriter();
  let entered;
  const held = new Promise(resolve => { entered = resolve; });
  const resumed = new Promise(resolve => { release = resolve; });
  const request = store.writer.request.bind(store.writer);
  let intercepted = false;
  store.writer.request = async (operation, args) => {
    if (operation === 'commit' && !intercepted) { intercepted = true; entered(); await resumed; }
    return request(operation, args);
  };
  f.setNow(NOW + 1000); f.notify('phase_info', structuredClone(f.fields.phase_info)); await held;
  let dispatched = false, commandTimer, published;
  const publication = new Promise(resolve => { published = resolve; });
  const timeout = globalThis.setTimeout, timers = [];
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    const handle = timeout(callback, ms, ...args);
    timers.push({ callback, ms, handle });
    return handle;
  });
  f.holdReplies(frame => {
    if (frame.method !== 'Boolean.Set') return false;
    dispatched = true; commandTimer = timers.at(-1); published(); return true;
  });
  const native = f.adapter.rpc('Boolean.Set', { owner: 'service:0', role: 'start_charging', value: false },
    { mutation: true, guard: () => true });
  const rejected = assert.rejects(native, { code: 'evse-command-unconfirmed' });
  assert.equal(dispatched, false, 'The command cannot pass the unsettled input');
  // Keep the real worker admission boundary, but inspect the scheduled reply
  // budget directly: a busy test host may delay either timer or worker receipt.
  f.setNow(NOW + 10000); release();
  await publication;
  assert(commandTimer.ms > 0 && commandTimer.ms <= 1000,
    'The admitted command has at most one second left, not another ten');
  clearTimeout(commandTimer.handle); commandTimer.callback();
  await rejected;
  assert.equal(dispatched, true);
  const diagnostic = f.adapter.snapshot().lastRpcTimeout;
  assert.equal(diagnostic.method, 'Boolean.Set');
  assert.equal(diagnostic.timerOverrunMs, Math.max(0, diagnostic.elapsedMs - commandTimer.ms),
    'Overrun uses the actual remaining reply deadline');
});
test('contended Shelly notification closes command readiness until its original receipt is committed', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-evse-contention-'));
  const store = new Store(join(directory, 'recording.sqlite')), writer = new DatabaseSync(store.path);
  let locked = false;
  const f = fixture(t, {}, store);
  t.after(() => {
    if (locked) writer.exec('ROLLBACK');
    f.adapter.close(); writer.close(); store.close(); rmSync(directory, { recursive: true, force: true });
  });
  await f.ready(); assert.equal(f.adapter.snapshot().controlReady, true);
  writer.exec('BEGIN IMMEDIATE'); locked = true;
  f.setNow(NOW + 1000); f.notify('start_charging', false);
  assert.equal(f.adapter.snapshot().controlReady, false, 'A queued native Stop cannot be overtaken by a control save');
  const before = f.writes.filter(row => row.method.endsWith('.Set')).length;
  await assert.rejects(f.adapter.rpc('Boolean.Set', { owner: 'service:0', role: 'start_charging', value: true },
    { mutation: true }), { code: 'evse-control-unavailable' });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(f.adapter.snapshot().fields.start_charging.value, true);
  assert.equal(store.writeHealth.status().failing, false);
  f.setNow(NOW + 2000); writer.exec('ROLLBACK'); locked = false;
  const deadline = performance.now() + 2000;
  while (store.writeQueueStatus().pending) {
    assert.ok(performance.now() < deadline); await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(f.adapter.snapshot().fields.start_charging.value, false);
  assert.equal(f.adapter.snapshot().fields.start_charging.receivedAt, NOW + 1000);
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, before);
  assert.equal(store.writeHealth.status().failing, false);
});

for (const scenario of ['ordinary', 'expired-wait', 'slow-ordinary-work', 'accumulated-waits'])
  test(`explicit takeover bounds admission waiting independently of ordinary work: ${scenario}`, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'stmq-takeover-admission-'));
    const store = new Store(join(directory, 'recording.sqlite')), writer = new DatabaseSync(store.path);
    const f = fixture(t, {}, store), turn = () => new Promise(resolve => setImmediate(resolve));
    let armed = false, injected = 0, locked = false, release, receiptAt;
    t.after(async () => {
      if (locked) { writer.exec('ROLLBACK'); locked = false; }
      await release; f.adapter.close(); await turn(); writer.close(); store.close(); rmSync(directory, { recursive: true, force: true });
    });
    await f.ready(); f.setNow(NOW + 1000);
    const controller = createShellyController({ adapter: f.adapter, clock: f.now,
      hasAuthority: () => true,
      canControl: () => f.adapter.snapshot().commandBlockReason !== 'evse-input-persistence-pending',
      saveState: async state => {
        await store.runWrite(() => store.setState('controller', state));
        if (!armed || injected >= (scenario === 'accumulated-waits' ? 2 : 1)) return;
        if (scenario === 'slow-ordinary-work') f.setNow(NOW + 7000);
        receiptAt = f.now();
        injected++; writer.exec('BEGIN IMMEDIATE'); locked = true;
        f.notify('phase_info', structuredClone(f.fields.phase_info));
        assert.equal(f.adapter.snapshot().commandBlockReason, 'evse-input-persistence-pending');
        release = (async () => {
          for (let index = 0; index < 5; index++) await turn();
          if (scenario === 'expired-wait') f.setNow(NOW + 12000);
          if (scenario === 'accumulated-waits') f.setNow(f.now() + (injected === 1 ? 6000 : 4500));
          writer.exec('ROLLBACK'); locked = false;
        })();
      } });
    t.after(() => controller.close());
    await controller.update({ enabled: false });
    const token = controller.status().takeover.token;
    armed = true;
    await controller.update({ enabled: true, takeover: token,
      plan: { id: 'same-economic-wait', periods: [{ startAt: NOW + 1800000, endAt: null }] } });
    await release; await store.runWrite(() => {});
    assert.equal(injected, scenario === 'accumulated-waits' ? 2 : 1);
    const writes = f.writes.filter(row => row.method.endsWith('.Set'));
    if (scenario === 'expired-wait' || scenario === 'accumulated-waits') {
      assert.equal(controller.status().takeover.state, 'blocked');
      assert.equal(writes.length, 0, 'Expiry cannot renew admission or dispatch an old action');
    } else {
      assert.equal(controller.status().takeover.state, 'confirmed');
      assert.equal(writes.length, 1);
      assert.equal(writes[0].method, 'Boolean.Set');
      assert.equal(writes[0].params.value, false, 'The original economic wait progresses without another action');
      assert.equal(f.adapter.snapshot().fields.phase_info.receivedAt, receiptAt);
    }
  });

for (const action of ['identification-pause', 'automatic-off', 'charge-now', 'planning-interrupt'])
  test(`an obsolete Shelly economic wait releases the native queue for ${action}`, async t => {
    const f = fixture(t); await f.ready();
    let finish, calls = 0, identification = null, completed = false;
    const held = new Promise(resolve => { finish = resolve; });
    const selected = { periods: [{ startAt: NOW + 1800_000, endAt: null }] };
    const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
      getIdentification: () => identification, getPlan: () => { calls++; return held; } });
    t.after(async () => { finish(selected); await controller.close(); });
    const first = controller.update({ enabled: true, plan: selected });
    for (let i = 0; i < 30 && !calls; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    const connectedAt = f.adapter.snapshot().session.connectedAt, input = { enabled: true, plan: selected };
    if (['identification-pause', 'planning-interrupt'].includes(action))
      identification = { id: 'bounded-native-pause', connectedAt, phase: 'pausing', pauseUntil: NOW + 90_000 };
    if (action === 'automatic-off') input.enabled = false;
    if (action === 'charge-now') input.chargeNow = { connectedAt };
    if (action === 'planning-interrupt') assert.equal(controller.interruptPlanning(), true);
    else controller.invalidate();
    const second = controller.update(input).then(value => { completed = true; return value; });
    try {
      for (let i = 0; i < 30 && !completed; i++) await new Promise(resolve => setImmediate(resolve));
      assert.equal(completed, true, 'The scoped action must finish while the old numerical result remains unresolved');
      const commandCount = f.writes.filter(row => row.method.endsWith('.Set')).length;
      const state = controller.status();
      finish(selected); await first;
      assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, commandCount);
      assert.deepEqual(controller.status(), state, 'The late old result cannot rewrite the current instruction');
      assert.equal(controller.interruptPlanning(), false);
    } finally { finish(selected); await Promise.all([first, second]); }
  });

for (const action of ['automatic-off', 'charge-now'])
  test(`Shelly ${action} at entry completes without an economic calculation`, async t => {
    const f = fixture(t); await f.ready();
    let calls = 0;
    const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
      getPlan: () => { calls++; return new Promise(() => {}); } });
    t.after(() => controller.close());
    const input = { enabled: action !== 'automatic-off',
      ...(action === 'charge-now' ? { chargeNow: { connectedAt: f.adapter.snapshot().session.connectedAt } } : {}) };
    await controller.update(input);
    assert.equal(calls, 0);
  });

test('revoked Shelly automatic takeover planning cannot hold OFF or apply its late result', async t => {
  const f = fixture(t); f.fields.start_charging = false; await f.ready();
  let finish, options, completed = false;
  const held = new Promise(resolve => { finish = resolve; });
  const selected = { periods: [{ startAt: NOW + 1800_000, endAt: null }] };
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    getPlan: (_snapshot, requested) => { options = requested; return held; } });
  t.after(async () => { finish(selected); await controller.close(); });
  const takeover = controller.update({ enabled: true, plan: selected });
  for (let i = 0; i < 30 && !options; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(options.takeover, true);
  controller.invalidate();
  const off = controller.update({ enabled: false }).then(value => { completed = true; return value; });
  try {
    for (let i = 0; i < 30 && !completed; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(completed, true);
    const commands = f.writes.filter(row => row.method.endsWith('.Set')).length;
    finish(selected); await takeover;
    assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, commands);
  } finally { finish(selected); await Promise.all([takeover, off]); }
});

test('session Charge now supplies permission for a new automatic takeover without economic planning', async t => {
  const f = fixture(t); f.fields.start_charging = false; await f.ready();
  let calls = 0;
  const selected = { periods: [{ startAt: NOW + 1800_000, endAt: null }] };
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    getPlan: () => { calls++; return Promise.resolve(selected); } });
  t.after(() => controller.close());
  await controller.update({ enabled: true, plan: selected, chargeNow: { connectedAt: f.adapter.snapshot().session.connectedAt } });
  assert.equal(calls, 0, 'The new connection already owns automatic takeover and Charge now supplies its immediate permission');
  assert.equal(f.fields.start_charging, true);
});

test('Shelly action admission waits for a real queued receipt and preserves its original scope and clocks', async t => {
  for (const transition of ['unchanged', 'stop', 'disconnect', 'transport-loss', 'failure', 'cancel', 'deadline']) await t.test(transition, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'stmq-evse-action-admission-'));
    const store = new Store(join(directory, 'recording.sqlite')), writer = new DatabaseSync(store.path);
    const f = fixture(t, {}, store);
    let locked = false, rejectWrite = false;
    const setState = store.setState.bind(store);
    store.setState = (...args) => {
      if (rejectWrite) throw Object.assign(new Error('Synthetic observation persistence failure'), { code: 'SQLITE_IOERR' });
      return setState(...args);
    };
    t.after(() => {
      if (locked) writer.exec('ROLLBACK');
      f.adapter.close(); writer.close(); store.close(); rmSync(directory, { recursive: true, force: true });
    });
    await f.ready();
    const before = f.adapter.snapshot(), commandsBefore = f.writes.filter(row => row.method.endsWith('.Set')).length;
    writer.exec('BEGIN IMMEDIATE'); locked = true;
    f.setNow(NOW + 1000);
    if (transition === 'stop') f.notify('start_charging', false);
    else if (transition === 'disconnect') f.notify('work_state', 'charger_free');
    else f.notify('phase_info', structuredClone(f.fields.phase_info));
    assert.equal(f.adapter.snapshot().commandBlockReason, 'evse-input-persistence-pending');
    const signal = new AbortController();
    let completed = false;
    const waiting = f.adapter.waitForInputAdmission({ deadlineAt: f.now() + (transition === 'deadline' ? 30 : 1000), signal: signal.signal })
      .then(value => { completed = true; return value; });
    const scopedCommand = ['unchanged', 'stop', 'disconnect', 'failure'].includes(transition)
      ? f.adapter.rpc('Boolean.Set', { owner: 'service:0', role: 'start_charging', value: false },
        { mutation: true, guard: () => f.adapter.snapshot().session.sessionId === before.session.sessionId
          && f.adapter.snapshot().fields.start_charging.value === before.fields.start_charging.value })
        .then(() => null, error => error.code) : null;
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(completed, false, 'Uncommitted observations still fence the action');
    assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, commandsBefore);
    if (transition === 'cancel') signal.abort();
    if (transition === 'transport-loss') f.client.emit('offline');
    if (transition === 'deadline') assert.equal(await waiting, false, 'Monotonic timeout holds even if the wall clock does not advance');
    rejectWrite = transition === 'failure';
    writer.exec('ROLLBACK'); locked = false;
    const settled = await waiting;
    assert.equal(settled, !['transport-loss', 'failure', 'cancel', 'deadline'].includes(transition));
    const deadline = performance.now() + 2000;
    while (store.writeQueueStatus().pending) {
      assert.ok(performance.now() < deadline); await new Promise(resolve => setTimeout(resolve, 5));
    }
    const after = f.adapter.snapshot();
    if (transition === 'unchanged') {
      assert.equal(after.controlReady, true);
      assert.equal(after.session.sessionId, before.session.sessionId);
      assert.equal(after.fields.phase_info.receivedAt, NOW + 1000);
      assert.equal(await scopedCommand, null);
      assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, commandsBefore + 1);
    } else {
      if (scopedCommand) assert.equal(await scopedCommand, 'evse-control-unavailable');
      if (transition === 'stop') assert.equal(after.fields.start_charging.value, false);
      if (transition === 'disconnect') assert.equal(after.session.connected, false);
      if (transition === 'failure') assert.equal(after.controlReady, false);
      assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, commandsBefore,
        'Settling admission never dispatches or authorizes a replacement action');
    }
  });
});

test('Shelly valid intent persistence does not shorten the native response deadline', async t => {
  const f = fixture(t); await f.ready();
  let elapsed = 0, outcome = null;
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const publish = f.client.publish;
  f.client.publish = (topic, body, options, callback) => {
    const frame = JSON.parse(body);
    if (frame.method === 'Boolean.Set') { f.writes.push(frame); callback?.(); return; }
    return publish(topic, body, options, callback);
  };
  const command = f.adapter.rpc('Boolean.Set', { owner: 'service:0', role: 'start_charging', value: false },
    { mutation: true, guard: () => true, beforePublish: () => { elapsed = 6000; f.setNow(NOW + 6000); } })
    .then(() => { outcome = 'accepted'; }, error => { outcome = error.code; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 1,
    'Valid unchanged persistence work must not introduce a whole-action deadline');
  assert.equal(outcome, null);
  elapsed = 15999; t.mock.timers.tick(9999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome, null, 'The device still owns its existing full response allowance');
  elapsed = 16000; t.mock.timers.tick(1);
  await command;
  assert.equal(outcome, 'evse-command-unconfirmed');
  assert.equal(f.adapter.snapshot().lastRpcTimeout.requestedAt, NOW + 6000);
  assert.equal(f.adapter.snapshot().lastRpcTimeout.elapsedMs, 10000);
});

test('Shelly input admission keeps its bounded wait after ordinary intent persistence', async t => {
  const f = fixture(t); await f.ready();
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let outcome = null;
  const command = f.adapter.rpc('Boolean.Set', { owner: 'service:0', role: 'start_charging', value: false },
    { mutation: true, guard: () => true, beforePublish: () => {
      elapsed = 4800;
      f.delta('phase_info', { value: structuredClone(f.fields.phase_info) }, { eventAt: f.now() + 400 });
    } }).then(() => { outcome = 'published'; }, error => { outcome = error.code; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.adapter.snapshot().commandBlockReason, 'evse-source-time-pending');
  elapsed = 14799; t.mock.timers.tick(9999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome, null);
  elapsed = 14800; t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome, 'evse-control-unavailable', 'A stationary wall clock cannot extend actual admission waiting');
  await command;
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0);
  assert.equal(f.health.status().history.windows.day.commandsNotSent, 0, 'Source-clock waiting is not storage waiting');
});

test('Shelly admission joins share actual waiting before and after persistence', async t => {
  let elapsed = 0, outcome = null;
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t); await f.ready();
  f.delta('phase_info', { value: structuredClone(f.fields.phase_info) }, { eventAt: NOW + 400 });
  const command = f.adapter.rpc('Boolean.Set', { owner: 'service:0', role: 'start_charging', value: false },
    { mutation: true, guard: () => true, beforePublish: () => {
      f.delta('phase_info', { value: structuredClone(f.fields.phase_info) }, { eventAt: NOW + 800 });
    } }).then(() => { outcome = 'accepted'; }, error => { outcome = error.code; });
  elapsed = 3000; f.setNow(NOW + 400); t.mock.timers.tick(400);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome, null);
  assert.equal(f.adapter.snapshot().commandBlockReason, 'evse-source-time-pending');
  elapsed = 10500; f.setNow(NOW + 800); t.mock.timers.tick(400);
  await command;
  assert.equal(outcome, 'evse-control-unavailable', 'A second receipt cannot restart the admission allowance');
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0);
});

test('queued unrelated messages preserve observed limits and the adopted plan without renewing evidence', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-evse-readiness-'));
  const store = new Store(join(directory, 'recording.sqlite')), writer = new DatabaseSync(store.path);
  let locked = false;
  const f = fixture(t, { limiterEnabled: true }, store);
  t.after(() => {
    if (locked) writer.exec('ROLLBACK');
    f.adapter.close(); writer.close(); store.close(); rmSync(directory, { recursive: true, force: true });
  });
  f.fields.start_charging = false; f.fields.work_state = 'charger_pause';
  f.fields.phase_info.total_power = 0;
  for (const phase of ['phase_a', 'phase_b', 'phase_c']) {
    f.fields.phase_info[phase].current = 0; f.fields.phase_info[phase].power = 0;
  }
  await f.ready();
  const before = f.adapter.normalize(), scope = f.adapter.snapshot().session;
  const initialState = { version: 1, association: f.adapter.association, sessionId: scope.sessionId,
    phase: 'waiting', reason: 'economic-wait', manual: null, ownedPause: true, pending: null,
    lastStart: false, lastStartAt: NOW, execution: { planId: 'synthetic-stable-plan', deadlineAt: NOW + 7200_000,
      finalStartAt: NOW + 3600_000, periods: [{ startAt: NOW + 3600_000, endAt: null }] } };
  // Hold only ingestion. Controller snapshots must retain the instruction while
  // its adapter blocks all writes, even when reconciliation hits that window.
  const adapter = { ...f.adapter, refresh: async () => {} };
  let saved;
  const controller = createShellyController({ adapter, initialState, clock: f.now, canControl: () => true,
    saveState: state => { saved = structuredClone(state); } });
  t.after(() => controller.close());
  writer.exec('BEGIN IMMEDIATE'); locked = true;
  f.setNow(NOW + 1000);
  for (let index = 0; index < 3; index++)
    f.client.emit('message', 'test/evse/events/rpc', Buffer.from(JSON.stringify({ src: 'synthetic-evse',
      method: 'NotifyStatus', params: { ts: f.now() / 1000, 'unknown:999': { value: index } } })), {});
  const held = f.adapter.snapshot();
  assert.equal(held.controlReady, false); assert.equal(held.currentControlReady, false);
  assert.equal(held.observationReady, true); assert.equal(held.currentObservationReady, true);
  assert.equal(held.commandBlockReason, 'evse-input-persistence-pending');
  assert.deepEqual(f.adapter.normalize().currentA, before.currentA);
  assert.deepEqual(f.adapter.normalize().maximumCurrentA, before.maximumCurrentA);
  await assert.rejects(f.adapter.rpc('Number.Set', { owner: 'service:0', role: 'current_limit', value: 6 },
    { mutation: true }), { code: 'evse-control-unavailable' });
  const view = await controller.update({ enabled: true });
  assert.equal(view.phase, 'waiting'); assert.equal(view.reason, 'economic-wait');
  assert.deepEqual(saved.execution, initialState.execution);
  assert.equal(view.snapshot.commandBlockReason, 'evse-input-persistence-pending');
  assert.equal(view.confirmed, true, 'An ingestion hold cannot erase the accepted permission');
  assert.equal(view.scheduleConfirmed, true);
  assert.equal(view.ownsInstruction, true); assert.equal(view.pauseConfirmed, true);
  assert.equal(view.pending, null);
  assert.equal(view.snapshot.fields.start_charging.measuredAt, NOW);
  assert.equal(view.snapshot.fields.start_charging.receivedAt, NOW, 'Waiting does not renew evidence');
  writer.exec('ROLLBACK'); locked = false;
  const deadline = performance.now() + 2000;
  while (store.writeQueueStatus().pending) {
    assert.ok(performance.now() < deadline); await new Promise(resolve => setTimeout(resolve, 5));
  }
  const recovered = controller.status();
  assert.equal(recovered.phase, 'waiting'); assert.equal(recovered.reason, 'economic-wait');
  assert.equal(recovered.snapshot.controlReady, true); assert.equal(recovered.snapshot.commandBlockReason, null);
  assert.deepEqual(f.adapter.normalize().maximumCurrentA, before.maximumCurrentA);
  assert.deepEqual(f.adapter.normalize().currentA, before.currentA);
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0);
  f.setNow(NOW + f.adapter.config.maxAgeMs + 1);
  assert.equal(f.adapter.snapshot().currentObservationReady, false, 'Waiting cannot prolong evidence freshness');
  assert.equal(f.adapter.normalize().maximumCurrentA.available, false);
  assert.equal(controller.status().confirmed, false, 'Expired observations still withdraw confirmation');
  assert.equal(controller.status().scheduleConfirmed, false);
  assert.equal(controller.status().pauseConfirmed, false);
});

test('native restrictions and storage failures withdraw observations instead of masquerading as processing holds', async t => {
  const f = fixture(t, { limiterEnabled: true }); await f.ready();
  f.setFail(true); f.setNow(NOW + 1000); f.notify('start_charging', false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.adapter.snapshot().observationReady, false);
  assert.equal(f.adapter.snapshot().currentObservationReady, false);
  assert.equal(f.adapter.snapshot().commandBlockReason, 'evse-recording-unavailable');
  assert.equal(f.adapter.normalize().maximumCurrentA.available, false);
  f.setFail(false); await f.adapter.refresh({ force: true });
  assert.equal(f.adapter.snapshot().observationReady, true);
  f.serviceStatus.flags = ['synthetic-native-restriction'];
  await f.adapter.refresh({ force: true });
  assert.equal(f.adapter.snapshot().currentObservationReady, false);
  assert.equal(f.adapter.snapshot().commandBlockReason, 'evse-native-restriction');
  assert.equal(f.adapter.normalize().maximumCurrentA.available, false);
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
  t.after(() => controller.close());
  assert.equal((await controller.update({ enabled: true })).reason, 'evse-native-restriction');
  f.client.emit('offline');
  assert.equal((await controller.update({ enabled: true })).reason, 'provider-offline');
  assert.equal(f.adapter.normalize().maximumCurrentA.available, false);
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0);
});

test('a removed current setting invalidates that observation while retaining the independently confirmed maximum', async t => {
  const f = fixture(t, { limiterEnabled: true }); await f.ready();
  const maximum = f.adapter.normalize().maximumCurrentA;
  f.setNow(NOW + 1000); f.delta('current_limit', { value: null }, { apply: false });
  assert.equal(f.adapter.snapshot().observationReady, false);
  assert.equal(f.adapter.snapshot().currentObservationReady, false);
  assert.equal(f.adapter.snapshot().controlReady, false);
  assert.equal(f.adapter.snapshot().commandBlockReason, 'evse-notification-readback-required');
  assert.equal(f.adapter.normalize().currentA.available, false);
  assert.deepEqual(f.adapter.normalize().maximumCurrentA, maximum);
  await f.adapter.refresh({ force: true });
  assert.equal(f.adapter.snapshot().currentObservationReady, true);
  assert.equal(f.adapter.snapshot().commandBlockReason, null);
  assert.equal(f.adapter.normalize().currentA.available, true);
  assert.equal(f.adapter.normalize().currentA.measuredAt, NOW, 'Readback retains the native setting clock');
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0);
});

test('unplugged capacity keeps updating without current or charging commands', async t => {
  const f = fixture(t, { limiterEnabled: true });
  f.fields.work_state = 'charger_free'; f.fields.start_charging = false; f.fields.current_limit = 6;
  for (const phase of ['phase_a', 'phase_b', 'phase_c']) f.fields.phase_info[phase].current = 0;
  f.fields.phase_info.total_power = 0;
  await f.ready();
  let household = 12, healthy = true, saved;
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    getAllocation: () => ({ property: { ...reading([household, household, household], f.now()), healthy },
      easee: reading([0, 0, 0], NOW), vehicleCurrentA: 0, nativeCurrentA: 6 }),
    saveState: value => { saved = structuredClone(value); } });
  t.after(() => controller.close());
  for (const [load, expected] of [[12, 13], [19, 6], [20, 0], [9, 16]]) {
    household = load; f.setNow(f.now() + 5000);
    const view = await controller.update({ enabled: true, chargeNow: true });
    assert.equal(view.limiter.loadCurrentA, expected);
    assert.equal(view.limiter.currentA, expected, 'Departed vehicle and native session choices are not carried over');
    assert.equal(view.limiter.fallback, false);
    assert.equal(view.limiter.evaluatedAt, f.now());
    assert.equal(view.phase, 'off'); assert.equal(view.reason, 'disconnected');
  }
  healthy = false; f.setNow(f.now() + 5000);
  assert.equal((await controller.update({ enabled: false })).limiter.fallback, true);
  assert.equal(saved.limiter.currentA, 12);
  assert.equal(f.fields.current_limit, 6); assert.equal(f.fields.start_charging, false);
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set') || row.method === 'Schedule.Update').length, 0);
});

test('unplugged disabled limiter publishes no capacity or device instruction', async t => {
  const f = fixture(t, { limiterEnabled: false }); f.fields.work_state = 'charger_free'; await f.ready();
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    getAllocation: () => { throw Error('Disabled current adjustment does not assess capacity'); } });
  t.after(() => controller.close());
  assert.equal((await controller.update({ enabled: true })).limiter, null);
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set') || row.method === 'Schedule.Update').length, 0);
});

test('charger product metadata is scoped, read-only and keeps its discovery receipt', async t => {
  const f = fixture(t);
  Object.assign(f.deviceInfo, { ver: '2.0.1', mac: '00:00:00:00:00:00', key: 'synthetic-cloud-key' });
  assert.equal(f.adapter.deviceInfo(), null);
  await f.ready();
  const expected = { model: 'synthetic-model', firmware: '2.0.1', source: 'shelly-device-info', receivedAt: NOW, available: true };
  assert.deepEqual(f.adapter.deviceInfo(), expected);
  const reads = f.writes.filter(row => row.method === 'Shelly.GetDeviceInfo').length;
  f.setNow(NOW + 5000); await f.adapter.refresh();
  assert.deepEqual(f.adapter.deviceInfo(), expected);
  assert.equal(f.writes.filter(row => row.method === 'Shelly.GetDeviceInfo').length, reads);
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0);
  f.client.emit('close');
  assert.deepEqual(f.adapter.deviceInfo(), { ...expected, available: false });
  Object.assign(f.deviceInfo, { model: '<script>invalid</script>', ver: 'x'.repeat(129) });
  await f.ready();
  assert.equal(f.adapter.deviceInfo(), null, 'Malformed metadata is unavailable without disabling supported control');
  assert.equal(f.adapter.snapshot().controlReady, true);
  f.restartAdapter();
  assert.equal(f.adapter.deviceInfo(), null, 'Persisted sessions do not supply discovery metadata');
});

test('missing startup planning evidence preserves an adopted Shelly program through its original transitions', async t => {
  const f = fixture(t, { limiterEnabled: false }); await f.ready();
  advanceCommandClock(f);
  let saved = null, controller;
  const attach = () => createShellyController({ adapter: f.adapter, initialState: saved,
    clock: f.now, canControl: () => true, saveState: value => { saved = structuredClone(value); } });
  controller = attach(); t.after(() => controller.close());
  const original = { id: 'adopted-shelly-program', startAt: NOW + 30 * 60_000, deadlineAt: NOW + 120 * 60_000,
    periods: [{ startAt: NOW + 30 * 60_000, endAt: NOW + 60 * 60_000 },
      { startAt: NOW + 90 * 60_000, endAt: null }], feasible: true };
  await controller.update({ enabled: true, plan: original });
  assert.equal(f.fields.start_charging, false);
  assert.equal(saved.execution.planId, original.id);
  await controller.close(); controller = attach();
  f.setNow(NOW + 60_000);
  const missing = { id: 'missing-inputs', startAt: f.now(), deadlineAt: original.deadlineAt,
    periods: [{ startAt: f.now(), endAt: null }], reason: 'electrical-telemetry-unavailable', feasible: false, provisional: true };
  const writesBefore = f.writes.filter(row => row.method === 'Boolean.Set').length;
  await controller.update({ enabled: true, plan: missing });
  assert.equal(f.fields.start_charging, false);
  assert.equal(saved.execution.planId, original.id);
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, writesBefore);
  f.setNow(NOW + 30 * 60_000);
  assert.equal((await controller.update({ enabled: true, plan: missing })).phase, 'active');
  assert.equal(f.fields.start_charging, true);
  f.setNow(NOW + 60 * 60_000);
  assert.equal((await controller.update({ enabled: true, plan: missing })).phase, 'waiting');
  assert.equal(f.fields.start_charging, false);
  f.setNow(NOW + 90 * 60_000);
  const released = await controller.update({ enabled: true, plan: missing });
  assert.equal(released.phase, 'released');
  assert.equal(released.provisional, false);
  assert.equal(f.fields.start_charging, true);
});

test('MQTT diagnostics distinguish subscription health from charger availability and use real routes', async t => {
  const f = fixture(t);
  assert.deepEqual(f.adapter.snapshot().mqtt, { brokerConnected: false, subscribed: false,
    subscriptionStatus: 'disconnected', lastLiveAt: null });
  let subscribed, acknowledge;
  f.client.subscribe = (topics, _options, callback) => { subscribed = topics; acknowledge = callback; };
  f.client.emit('connect');
  assert.equal(f.adapter.snapshot().mqtt.subscriptionStatus, 'pending');
  assert.equal(f.adapter.snapshot().mqtt.brokerConnected, true);
  acknowledge(null, subscribed.map((topic, index) => ({ topic, qos: index === 0 ? 128 : 0 })));
  assert.equal(f.adapter.snapshot().mqtt.subscriptionStatus, 'failed');
  assert.equal(f.adapter.snapshot().mqtt.subscribed, false);
  assert.equal(f.adapter.snapshot().mqtt.lastLiveAt, null);
  assert.equal(f.writes.length, 0);

  f.client.emit('connect');
  acknowledge(null, subscribed.map(topic => ({ topic, qos: 0 })));
  await f.adapter.refresh();
  const snapshot = f.adapter.snapshot();
  assert.equal(snapshot.mqtt.subscriptionStatus, 'subscribed');
  assert.equal(snapshot.mqtt.lastLiveAt, NOW);
  assert.equal(snapshot.online, false, 'RPC reception does not invent charger availability');
  assert.deepEqual(snapshot.topics.filter(row => row.direction === 'subscribe').map(row => row.topic), subscribed);
  assert.deepEqual(snapshot.topics.find(row => row.direction === 'publish'),
    { role: 'RPC requests', topic: 'test/evse/rpc', direction: 'publish' });
  assert.ok(f.writes.every(row => row.topic === snapshot.topics.find(row => row.direction === 'publish').topic));
  snapshot.topics[0].topic = 'modified';
  assert.notEqual(f.adapter.snapshot().topics[0].topic, 'modified');

  const provider = Engine.prototype.providerStatus.call({ config: { input: 'offline' }, store: { getState: () => null },
    charging: { chargers: { charger2: { adapter: f.adapter } }, configuration: { chargers: { charger2: { enabled: true } } } } })['shelly-evse'];
  assert.deepEqual(provider.mqttStatus, snapshot.mqtt);
  assert.deepEqual(provider.topics, f.adapter.snapshot().topics);
});
test('MQTT live receipt time excludes retained, duplicate, unrelated and disconnected packets', async t => {
  const f = fixture(t); await f.ready();
  f.setNow(NOW + 1000);
  f.notify('current_limit', 16, { retain: true });
  f.client.emit('message', 'test/evse/online', Buffer.from('true'), { retain: true });
  f.client.emit('message', 'test/evse/events/rpc', Buffer.from(JSON.stringify({ src: 'another-device', method: 'NotifyStatus', params: {} })), {});
  assert.equal(f.adapter.snapshot().mqtt.lastLiveAt, NOW);
  f.notify('current_limit', 16, { dup: true, messageId: 81 });
  assert.equal(f.adapter.snapshot().mqtt.lastLiveAt, NOW + 1000);
  f.setNow(NOW + 2000);
  f.client.emit('message', 'test/evse/events/rpc', Buffer.from(JSON.stringify({ src: 'synthetic-evse', method: 'NotifyStatus',
    params: { 'number:200': { value: 16, last_update_ts: (NOW + 1000) / 1000 } } })), { dup: true, messageId: 81 });
  assert.equal(f.adapter.snapshot().mqtt.lastLiveAt, NOW + 1000);
  f.client.emit('offline');
  f.notify('current_limit', 16);
  assert.deepEqual(f.adapter.snapshot().mqtt, { brokerConnected: false, subscribed: false,
    subscriptionStatus: 'disconnected', lastLiveAt: NOW + 1000 });
});
test('official-shaped role RPC discovers capabilities and canonical C2 energy never uses a vehicle feed', async t=>{
  const f=fixture(t);await f.ready();assert.equal(f.adapter.snapshot().controlReady,true);
  assert.deepEqual([...new Set(f.writes.flatMap(row => row.params.role ? [row.params.role] : []))].sort(),
    ['current_limit', 'phase_info', 'start_charging', 'work_state']);
  assert.equal(Object.hasOwn(f.adapter.snapshot(), 'sessionReference'), false);
  f.setNow(NOW+1000);f.fields.phase_info.total_act_energy=.002;await f.adapter.refresh();
  assert.equal(f.energy.length,1);assert.equal(f.energy[0].source,'shelly-evse');assert.equal(f.energy[0].prefix,'ev2');
  assert.equal(f.energy[0].energies.length,3);
  assert.equal(f.energy[0].energies.reduce((sum,value)=>sum+value,0),.002);
  await f.adapter.refresh();assert.equal(f.energy.length,1);
  f.setNow(NOW+2000);f.fields.phase_info.total_act_energy=0;await f.adapter.refresh();assert.equal(f.energy.length,1);
  assert.equal(f.adapter.snapshot().meterError,'evse-counter-reset');
  assert.equal(f.adapter.snapshot().error,null,'Meter quality must not mask control readiness');
  assert.equal(f.gaps.length,1);assert.equal(f.gaps[0].prefix,'ev2');
  assert.deepEqual(f.gaps[0].quality,['meter-counter-reset']);
  f.setNow(NOW+3000);f.fields.phase_info.total_act_energy=.002;await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().meterError,null,'The next accepted meter increment clears the transient warning');
});

test('fresh phase snapshots with a held counter do not split or discard a charging increment', async t => {
  const f = fixture(t);
  await f.ready();
  f.setNow(NOW + 4000);
  await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().fields.phase_info.measuredAt, NOW + 4000);
  assert.equal(f.energy.length, 0);
  f.setNow(NOW + 10000);
  f.fields.phase_info.total_act_energy = .027;
  await f.adapter.refresh();
  f.setNow(NOW + 15000);
  await f.adapter.refresh();
  f.restartAdapter();
  await f.ready();
  f.setNow(NOW + 20000);
  f.fields.phase_info.total_act_energy = .054;
  await f.adapter.refresh();
  assert.deepEqual(f.energy.map(({ start, end, energies }) => [start - NOW, end - NOW, energies.reduce((a, b) => a + b, 0)]),
    [[0, 10000, .027], [10000, 20000, .027]]);
  assert.equal(f.gaps.length, 0);
  assert.equal(f.adapter.snapshot().meterError, null);
});

test('an unresolved counter hold leaves a gap and resumes with independently observed idle zero', async t => {
  const f = fixture(t);
  await f.ready();
  f.setNow(NOW + 4000);
  await f.adapter.refresh();
  f.fields.phase_info.total_power = 0;
  for (const phase of ['phase_a', 'phase_b', 'phase_c']) Object.assign(f.fields.phase_info[phase], { current: 0, power: 0 });
  f.setNow(NOW + 10000);
  await f.adapter.refresh();
  assert.equal(f.energy.length, 0);
  f.setNow(NOW + 20000);
  await f.adapter.refresh();
  assert.deepEqual(f.gaps.map(({ start, end, quality }) => [start - NOW, end - NOW, quality]),
    [[0, 10000, ['meter-report-gap']]]);
  assert.deepEqual(f.energy.map(({ start, end, energies }) => [start - NOW, end - NOW, energies]),
    [[10000, 20000, [0, 0, 0]]]);
});

for (const charging of [true, false]) test(`two missed reports keep the exact meter increment while ${charging ? 'charging' : 'idle'}`, async t => {
  const f = fixture(t);
  if (!charging) {
    f.fields.phase_info.total_power = 0;
    for (const phase of ['phase_a', 'phase_b', 'phase_c']) Object.assign(f.fields.phase_info[phase], { current: 0, power: 0 });
  }
  await f.ready();
  const before = f.fields.phase_info.total_act_energy, added = charging ? .05 : 0;
  f.fields.phase_info.total_act_energy = before + added;
  f.setNow(NOW + 31_000);
  await f.adapter.refresh();
  assert.deepEqual(f.gaps, []);
  assert.deepEqual(f.energy.map(({ start, end }) => [start - NOW, end - NOW]), [[0, 31_000]]);
  assert(Math.abs(f.energy[0].energies.reduce((sum, value) => sum + value, 0) - added) < 1e-12);
  f.setNow(NOW + 72_000);
  await f.adapter.refresh();
  assert.deepEqual(f.gaps.map(({ start, end }) => [start - NOW, end - NOW]), [[31_000, 72_000]], 'A third missed report stays a gap');
});

test('a held counter cannot extend the meter window or bridge a genuine gap', async t => {
  const f = fixture(t);
  await f.ready();
  const expiry = 35_000;
  for (let elapsed = 5000; elapsed <= expiry; elapsed += 5000) {
    f.setNow(NOW + elapsed);
    await f.adapter.refresh();
  }
  assert.equal(f.energy.length, 0);
  assert.equal(f.gaps.length, 0);
  f.setNow(NOW + expiry + 1000);
  await f.adapter.refresh();
  assert.deepEqual(f.gaps.map(({ start, end, quality }) => [start - NOW, end - NOW, quality]),
    [[0, expiry + 1000, ['meter-report-gap']]]);
  f.setNow(NOW + expiry + 11000);
  f.fields.phase_info.total_act_energy = .027;
  await f.adapter.refresh();
  assert.deepEqual(f.energy.map(({ start, end }) => [start - NOW, end - NOW]),
    [[expiry + 1000, expiry + 11000]]);
});

test('native kW power agrees with phase current and supplies independent Tesla matching evidence', async t => {
  const f = fixture(t);
  Object.assign(f.fields.phase_info, { total_power: 4.138,
    phase_a: { current: 6.1, voltage: 230, power: 1.402 },
    phase_b: { current: 6.0, voltage: 230, power: 1.379 },
    phase_c: { current: 5.9, voltage: 230, power: 1.357 } });
  await f.ready();
  const physical = f.adapter.normalize(null);
  assert.equal(physical.powerKw.value, 4.138);
  assert.equal(f.adapter.snapshot().powerKw, 4.138);
  assert.equal(physical.actualCurrentA.value, 6.1);
  assert.equal(f.adapter.readings().ev2_active_power.value, 4.138);
  assert.equal(matchTeslaSession({ association: 'synthetic-tesla', healthy: true,
    pluggedIn: true, charging: true, atHome: true, actualPowerKw: 4,
    fields: { charger_power: { value: 4, receivedAt: NOW, retained: false },
      plugged_in: { value: true, receivedAt: NOW, retained: false } } },
  { physical, connectedAt: NOW, chargingAt: [NOW], now: NOW }), true);
  f.setNow(NOW + 1000);
  assert.throws(() => f.adapter.accept('phase_info', { last_update_ts: (NOW + 1000) / 1000,
    value: { ...f.fields.phase_info, total_power: 4138 } }, NOW + 1000),
  /invalid-evse-electrical-range/, 'The EVSE profile never guesses an alternative watt unit');
});
test('retired Shelly session state and unused cached native counters reject before mutation', () => {
  const configuration = config(), broker = { address: 'mqtt://synthetic' };
  const association = shellyAssociation(configuration, broker);
  const current = { version: 2, association, fields: {}, connection: null, counter: null, sessionSequence: 0 };
  for (const obsolete of [{ version: 1 }, { sessionCheck: null }, { sessionCheck: { version: 1 } }, { checkSession: null },
    { counter: { powerW: 0 } }, { fields: { energy_charge: { value: 0 } } },
    { fields: { time_charge: { value: 0 } } }]) {
    let writes = 0;
    assert.throws(() => createShellyEvseAdapter({ config: configuration, broker, client: new EventEmitter(),
      store: { getState: () => ({ ...current, ...obsolete }), setState: () => { writes++; } }, engine: {} }),
    /unsupported-shelly-state/);
    assert.equal(writes, 0);
  }
});
test('native Shelly phases expose current, voltage and active power in installed L1–L3 order', async t => {
  const f = fixture(t, { phaseMap: [2, 0, 1] });
  f.serviceStatus.errors = ['synthetic-native-fault'];
  Object.assign(f.fields.phase_info, { total_power: 6.0, total_act_energy: 42.5,
    phase_a: { current: 10, voltage: 231, power: 2.2 },
    phase_b: { current: 8, voltage: 228, power: 1.7 },
    phase_c: { current: 9, voltage: 233, power: 2.1 } });
  await f.ready();
  const readings = f.adapter.readings();
  assert.deepEqual([1, 2, 3].map(n => readings[`ev2_current_l${n}`].value), [9, 10, 8]);
  assert.deepEqual([1, 2, 3].map(n => readings[`ev2_voltage_l${n}`].value), [233, 231, 228]);
  assert.equal(f.voltages.length, 0, 'Shelly voltage remains local electrical evidence and never feeds the shared estimate');
  assert.deepEqual(f.adapter.normalize(null).phaseVoltageV.value, [233, 231, 228]);
  await f.adapter.refresh();
  assert.equal(f.voltages.length, 0);
  assert.deepEqual([1, 2, 3].map(n => readings[`ev2_active_power_l${n}`].value), [2.1, 2.2, 1.7]);
  assert.equal(readings.ev2_active_power.value, 6);
  assert.equal(readings.ev2_import_energy_counter.value, 42.5);
  assert.equal(Object.keys(readings).length, 11);
  assert.deepEqual(readings.ev2_active_power_l1, { value: 2.1, unit: 'kW', source: 'shelly-evse',
    sourceTime: NOW, receivedAt: NOW, available: true, quality: [], acquisitionOnly: true });
  assert.ok(Object.values(readings).every(row => row.available), 'Read-only measurements do not require permission to control');
  assert.equal(f.adapter.snapshot().controlReady, false);
  const provider = Engine.prototype.providerStatus.call({ config: { input: 'offline' }, store: { getState: () => null },
    charging: { chargers: { charger2: { adapter: f.adapter } }, configuration: { chargers: { charger2: { enabled: true } } } } })['shelly-evse'];
  assert.deepEqual(provider.readings, readings);
  assert.equal(provider.maxAgeMs, 15000);
  assert.equal(f.energy.length, 0, 'A live phase snapshot does not create another history channel');
  readings.ev2_current_l1.value = 999;
  assert.equal(f.adapter.readings().ev2_current_l1.value, 9, 'Public values cannot mutate the native snapshot');
});

test('C2 phase energy follows measured changing phase shares in installation order and conserves its native total', async t => {
  const f = fixture(t, { phaseMap: [2, 0, 1] }); await f.ready();
  f.setNow(NOW + 1000);
  Object.assign(f.fields.phase_info, { total_power: 6.0, total_act_energy: .002,
    phase_a: { voltage: 230, current: 4, power: 1.0 }, phase_b: { voltage: 230, current: 9, power: 2.0 },
    phase_c: { voltage: 230, current: 13, power: 3.0 } });
  await f.adapter.refresh();
  assert.equal(f.energy.length, 1);
  const [phases] = f.energy;
  assert.equal(phases.prefix, 'ev2');
  assert.deepEqual(phases.powers, [3, 1, 2]);
  const weights = [2760 + 3000, 2760 + 1000, 2760 + 2000];
  phases.energies.forEach((value, index) => assert(Math.abs(value - .002 * weights[index] / weights.reduce((a,b)=>a+b,0)) < 1e-12));
  assert.equal(phases.energies.reduce((a,b)=>a+b,0), .002);
  assert(phases.quality.includes('phase_allocation_estimated'));
  assert(phases.quality.includes('native_counter'));
});

test('C2 single-phase and skewed allocations remain nonnegative and conserve the native delta within machine precision', async t => {
  for (const [delta, shares] of [[.000565, [14, 0, 0]], [.000565, [0, 14, 0]], [.000565, [0, 0, 14]],
    [.000224, [6, 2, 16]], [.000333, [1e-12, 30, 1]], [.000999, [30, 1, 1e-12]]]) {
    const f = fixture(t);
    ['phase_a', 'phase_b', 'phase_c'].forEach((name, index) => f.fields.phase_info[name].power = shares[index] / 10);
    f.fields.phase_info.total_power = shares.reduce((sum, value) => sum + value, 0) / 10;
    await f.ready();
    f.setNow(NOW + 1000); f.fields.phase_info.total_act_energy = delta; await f.adapter.refresh();
    assert.equal(f.energy.length, 1);
    const { energies } = f.energy[0];
    assert(energies.every(value => Number.isFinite(value) && value >= 0));
    assert(Math.abs(energies.reduce((sum, value) => sum + value, 0) - delta) <= delta * Number.EPSILON * 2);
    if (shares.filter(value => value > 0).length === 1)
      assert.deepEqual(energies, shares.map(value => value > 0 ? delta : 0));
    assert.equal(f.gaps.length, 0);
  }
});

test('a positive C2 meter increment with no phase-power evidence remains exceptional evidence and records a phase gap', async t => {
  const f = fixture(t); await f.ready();
  for (const name of ['phase_a','phase_b','phase_c']) f.fields.phase_info[name].power = 0;
  f.fields.phase_info.total_power = 0;
  f.setNow(NOW + 1000); await f.adapter.refresh();
  f.energy.length = 0;
  f.setNow(NOW + 2000); f.fields.phase_info.total_act_energy = .001; await f.adapter.refresh();
  assert.equal(f.energy.length, 0);
  assert.equal(f.gaps.at(-1).prefix, 'ev2');
  assert.deepEqual(f.gaps.at(-1).quality, ['unknown-phase-share']);
  assert.deepEqual(f.events, [{ type: 'charging-energy-unallocated', at: NOW + 2000,
    payload: { source: 'shelly-evse', device: f.adapter.association, start: NOW + 1000, end: NOW + 2000,
      referenceKwh: .001, reason: 'unknown-phase-share' } }]);
  await f.adapter.refresh();
  assert.equal(f.events.length, 1, 'Repeated source evidence cannot duplicate the exceptional increment');
  f.setNow(NOW + 3000); f.notify('work_state', 'charger_free');
  assert.equal(f.events.length, 1, 'Disconnecting does not create a redundant native-meter comparison');
  f.setNow(NOW + 34000); f.notify('current_limit', 16);
  assert.equal(f.events.length, 1, 'Only the unallocated energy diagnostic is recorded');
});

test('a valid zero C2 meter delta requires no positive phase-power weights', async t => {
  const f = fixture(t);
  for (const name of ['phase_a','phase_b','phase_c']) f.fields.phase_info[name].power = 0;
  f.fields.phase_info.total_power = 0;
  await f.ready();
  f.setNow(NOW + 1000); await f.adapter.refresh();
  assert.equal(f.energy.length, 1);
  assert.equal(f.energy[0].prefix, 'ev2');
  assert.deepEqual(f.energy[0].energies, [0, 0, 0]);
  assert.deepEqual(f.energy[0].powers, [0, 0, 0]);
  assert.equal(f.gaps.length, 0);
  assert.equal(f.events.length, 0);
});

test('C2 phase records and unallocated diagnostics commit with their source cursor and survive adapter restart', t => {
  const store = new Store(':memory:');
  const engine = { recorder: new Recorder(store, { clock: () => NOW + 5000 }) };
  const create = () => createShellyEvseAdapter({ config: config(), broker: { address: 'mqtt://synthetic' },
    client: new EventEmitter(), store, engine, clock: () => NOW + 5000 });
  let adapter = create();
  t.after(() => { adapter.close(); store.close(); });
  const sample = (at, total, powers) => ({ last_update_ts: at / 1000, value: {
    total_act_energy: total, total_power: powers.reduce((sum, power) => sum + power, 0),
    ...Object.fromEntries(['phase_a', 'phase_b', 'phase_c'].map((name, index) => [name,
      { voltage: 230, current: powers[index] * 1000 / 230, power: powers[index] }])) } });
  adapter.accept('phase_info', sample(NOW, 0, [0, 0, 0]), NOW);
  adapter.accept('work_state', { value: 'charger_charging', last_update_ts: NOW / 1000 }, NOW);
  const key = `charging:shelly:${adapter.association}`;
  const sourceBefore = store.getState(key), setState = store.setState;
  const unallocated = sample(NOW + 1000, .001, [0, 0, 0]);
  const failCursorSave = (name, value) => {
    if (name === key) throw new Error('Synthetic cursor persistence failure');
    return setState.call(store, name, value);
  };
  store.setState = failCursorSave;
  assert.throws(() => adapter.accept('phase_info', unallocated, NOW + 1250), /Synthetic cursor persistence failure/);
  assert.deepEqual(store.getState(key), sourceBefore);
  assert.equal(adapter.snapshot().fields.phase_info.measuredAt, NOW);
  assert.equal(store.observations().length, 0, 'A failed cursor cannot leave committed gap rows');
  assert.equal(store.events().length, 0, 'A failed cursor cannot leave an exceptional event');
  store.setState = setState;
  assert.equal(adapter.accept('phase_info', unallocated, NOW + 1250), true);
  const gaps = store.observations();
  assert.equal(gaps.length, 3);
  assert.deepEqual(gaps.map(row => row.signal).sort(), ['ev2_energy_l1', 'ev2_energy_l2', 'ev2_energy_l3']);
  assert(gaps.every(row => row.value === null && row.quality.includes('unknown-phase-share')));
  assert.deepEqual(store.events().map(({ type, at, payload }) => ({ type, at, payload })), [{
    type: 'charging-energy-unallocated', at: NOW + 1250,
    payload: { source: 'shelly-evse', device: adapter.association, start: NOW, end: NOW + 1000,
      referenceKwh: .001, reason: 'unknown-phase-share' },
  }]);

  adapter.close(); engine.recorder = new Recorder(store); adapter = create();
  assert.equal(adapter.accept('phase_info', unallocated, NOW + 1500), false);
  assert.equal(store.events().length, 1, 'Restart does not duplicate exceptional evidence');
  const allocated = sample(NOW + 2000, .003, [1, 2, 3]);
  store.setState = failCursorSave;
  assert.throws(() => adapter.accept('phase_info', allocated, NOW + 2250), /Synthetic cursor persistence failure/);
  assert.equal(store.observations().length, 3, 'A failed cursor cannot leave any phase energy credited');
  assert.equal(store.getState(key).counter.at, NOW + 1000);
  store.setState = setState;
  assert.equal(adapter.accept('phase_info', allocated, NOW + 2250), true);
  const phases = store.observations().filter(row => row.value !== null);
  assert.equal(phases.length, 3);
  assert.equal(phases.reduce((sum, row) => sum + row.value, 0), .002, 'Unallocated consumption is never added to a later split');
  assert(phases.every(row => row.sourceTime === NOW + 2000 && row.receivedAt === NOW + 2250
    && row.raw.intervalStart === NOW + 1000 && row.raw.intervalEnd === NOW + 2000));
  assert.equal(Object.hasOwn(store.getState(key), 'sessionCheck'), false);
  adapter.close(); engine.recorder = new Recorder(store); adapter = create();
  assert.equal(adapter.accept('phase_info', allocated, NOW + 2500), false);
  assert.equal(store.observations().length, 6);
});

test('public Shelly phase readings preserve source age and withdraw availability on retained, stale or offline evidence', async t => {
  const f = fixture(t);
  assert.equal(f.adapter.readings().ev2_current_l1.value, null);
  assert.deepEqual(f.adapter.readings().ev2_current_l1.quality, ['missing', 'mqtt-disconnected']);
  await f.ready();
  f.setNow(NOW + 1000);
  f.notify('phase_info', f.fields.phase_info, { retain: true });
  assert.deepEqual(f.adapter.readings().ev2_current_l1.quality, ['retained']);
  assert.equal(f.adapter.readings().ev2_current_l1.available, false);
  await f.adapter.refresh();
  assert.equal(f.adapter.readings().ev2_current_l1.available, true);
  assert.equal(f.adapter.readings().ev2_current_l1.sourceTime, NOW + 1000);
  f.setNow(NOW + 16001);
  for (const reading of Object.values(f.adapter.readings())) {
    assert.equal(reading.available, false);
    assert.deepEqual(reading.quality, ['stale']);
    assert.equal(reading.sourceTime, NOW + 1000);
  }
  assert.equal(f.adapter.readings().ev2_active_power.value, 8.28, 'Keep stale values for diagnosis');
  assert.equal(f.adapter.readings(NOW).ev2_active_power.quality[0], 'future_source_time');
  f.setNow(NOW + 2000);
  f.client.emit('offline');
  assert.deepEqual(f.adapter.readings().ev2_active_power.quality, ['mqtt-disconnected']);
  assert.equal(f.adapter.readings().ev2_active_power.available, false);
});
test('invalid or future Shelly phase packets cannot replace supported electrical readings', async t => {
  const f = fixture(t); await f.ready();
  f.setNow(NOW + 1000);
  const incomplete = structuredClone(f.fields.phase_info); delete incomplete.phase_b.current;
  assert.throws(() => f.adapter.accept('phase_info', { value: incomplete, last_update_ts: f.now() / 1000 }), /invalid-evse-electrical-units/);
  assert.equal(f.adapter.accept('phase_info', { value: f.fields.phase_info, last_update_ts: (f.now() + 1000) / 1000 }), false);
  assert.equal(f.adapter.readings().ev2_current_l2.sourceTime, NOW);
  assert.equal(f.adapter.readings().ev2_current_l2.value, 12);
  f.fields.phase_info.phase_a = { current: 0, voltage: 0, power: 0 };
  f.fields.phase_info.phase_b = { current: 0, voltage: 0, power: 0 };
  f.fields.phase_info.phase_c = { current: 0, voltage: 0, power: 0 };
  f.fields.phase_info.total_power = 0;
  await f.adapter.refresh();
  assert.ok(Object.values(f.adapter.readings()).every(row => row.available));
  assert.equal(f.adapter.readings().ev2_active_power_l3.value, 0, 'Reported idle zero is a valid measurement');
  assert.equal(f.energy.length, 1);
  assert.deepEqual(f.energy[0].energies, [0, 0, 0], 'Only the three phase contributions are recorded');
});
test('small future native Stop events wait once, fence commands, and retain original clocks after admission', async t => {
  for (const lead of [1, 400, 1000]) await t.test(`${lead} ms`, async t => {
    const f = fixture(t); await f.ready();
    const scope = f.adapter.snapshot().session;
    const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
      initialState: { version: 1, association: f.adapter.association, sessionId: scope.sessionId,
        phase: 'released', reason: 'economic-window', manual: null, ownedPause: false, pending: null,
        lastStart: true, lastStartAt: NOW, execution: { planId: 'source-admission-plan', deadlineAt: NOW + 7200_000,
          finalStartAt: NOW, periods: [{ startAt: NOW, endAt: null }] } } });
    t.after(() => controller.close());
    assert.equal(controller.status().scheduleConfirmed, true);
    f.setNow(NOW + 1000);
    const receivedAt = f.now(), sourceAt = receivedAt + lead;
    const maximum = f.adapter.normalize().maximumCurrentA;
    f.delta('start_charging', { value: false, source: 'sys' }, { eventAt: sourceAt });
    assert.equal(f.adapter.snapshot().controlReady, false, 'An uncommitted future instruction fences command publication');
    assert.equal(f.adapter.snapshot().commandBlockReason, 'evse-source-time-pending');
    assert.equal(f.adapter.snapshot().observationReady, true);
    assert.deepEqual(f.adapter.normalize().maximumCurrentA, maximum, 'Time admission cannot erase or renew the confirmed equipment limit');
    assert.equal(f.adapter.snapshot().fields.start_charging.value, true, 'Future state cannot become current authority');
    assert.equal(controller.status().scheduleConfirmed, true, 'The existing committed instruction retains its confirmation during time admission');
    assert.equal(f.adapter.snapshot().permissionEvents.length, 0);
    await assert.rejects(f.adapter.rpc('Boolean.Set', { owner: 'service:0', role: 'start_charging', value: true }, { mutation: true }),
      { code: 'evse-control-unavailable' });
    f.setNow(sourceAt + 1);
    await new Promise(resolve => setTimeout(resolve, lead + 15));
    const event = f.adapter.snapshot().permissionEvents[0];
    assert.equal(event.value, false); assert.equal(event.eventAt, sourceAt); assert.equal(event.receivedAt, receivedAt);
    assert.ok(event.admittedAt >= sourceAt);
    assert.equal(f.adapter.snapshot().fields.start_charging.value, false);
    assert.equal(controller.status().confirmed, false, 'The newly admitted Stop withdraws the superseded confirmation');
    assert.equal(controller.status().scheduleConfirmed, false);
    const saved = f.values.get(`charging:shelly:${f.adapter.association}`);
    assert.doesNotThrow(() => validateShellyAcquisitionState(saved));
    const unsupported = structuredClone(saved); delete unsupported.permissionEvents[0].admittedAt;
    assert.throws(() => validateShellyAcquisitionState(unsupported), /unsupported-shelly-state/);
    f.restartAdapter();
    assert.equal(f.adapter.snapshot().permissionEvents[0].receivedAt, receivedAt, 'Restart preserves the original source evidence');
    assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0);
  });
});
test('deferred Shelly unplug and replug preserve both physical boundaries before the next poll', async t => {
  const f = fixture(t); await f.ready(); const original = f.adapter.snapshot().session.sessionId;
  f.setNow(NOW + 1000); f.delta('work_state', { value: 'charger_free' }, { eventAt: NOW + 1400 });
  f.setNow(NOW + 3000); f.delta('work_state', { value: 'charger_charging' }, { eventAt: NOW + 3400 });
  assert.equal(f.adapter.snapshot().controlReady, false);
  f.setNow(NOW + 5000); await new Promise(resolve => setTimeout(resolve, 30)); await f.adapter.refresh();
  const session = f.adapter.snapshot().session;
  assert.notEqual(session.sessionId, original);
  assert.equal(session.lastDisconnectedAt, NOW + 1400); assert.equal(session.connectedAt, NOW + 3400);
});
test('writer-delayed ready native Stop retains original permission clocks and never grants Start', async t => {
  const store = new Store(':memory:'), f = fixture(t, {}, store);
  t.after(() => { f.adapter.close(); store.close(); });
  await f.ready();
  const scope = f.adapter.snapshot().session;
  const plan = { periods: [{ startAt: NOW, endAt: null }] };
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    initialState: { version: 1, association: f.adapter.association, sessionId: scope.sessionId,
      phase: 'released', reason: 'economic-window', manual: null, ownedPause: false, pending: null,
      lastStart: true, lastStartAt: NOW, execution: { planId: 'delayed-permission-plan', deadlineAt: NOW + 7200_000,
        finalStartAt: NOW, periods: plan.periods } } });
  t.after(() => controller.close());
  f.setNow(NOW + 1000);
  const receivedAt = f.now(), sourceAt = receivedAt + 801;
  f.delta('start_charging', { value: false, source: 'sys' }, { eventAt: sourceAt });
  while (store.writeQueueStatus().pending) await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.adapter.snapshot().fields.start_charging.value, true);
  assert.equal(f.adapter.snapshot().controlReady, false);
  await assert.rejects(f.adapter.rpc('Boolean.Set', { owner: 'service:0', role: 'start_charging', value: true },
    { mutation: true }), { code: 'evse-control-unavailable' });
  let release, started = false;
  const held = new Promise(resolve => { release = resolve; });
  const publication = store.runPublication(async () => { started = true; await held; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(started, true);
  f.setNow(receivedAt + 5400);
  await new Promise(resolve => setTimeout(resolve, 5400));
  assert(store.writeQueueStatus().pending >= 2);
  release(); await publication;
  const limit = performance.now() + 2000;
  while (store.writeQueueStatus().pending) {
    assert(performance.now() < limit); await new Promise(resolve => setTimeout(resolve, 5));
  }
  const event = f.adapter.snapshot().permissionEvents[0];
  assert.equal(event.value, false); assert.equal(event.eventAt, sourceAt);
  assert.equal(event.receivedAt, receivedAt); assert.equal(event.admittedAt, f.now());
  assert.equal(event.valueUpdatedAt, null, 'A partial event supplies no invented native value clock');
  const field = f.adapter.snapshot().fields.start_charging;
  assert.equal(field.value, false);
  assert.equal(field.measuredAt, Math.floor(sourceAt / 1000) * 1000,
    'The correlated setting readback retains its genuine whole-second source clock');
  assert.equal(field.receivedAt, f.now());
  assert.equal(field.readback.receivedAt, f.now(), 'A new correlated query has its own genuine receipt');
  assert.equal(field.admittedAt, undefined, 'The ordinary query cannot borrow the event admission proof');
  await controller.update({ enabled: true, plan });
  assert.equal(f.adapter.snapshot().fields.start_charging.value, false);
  assert.equal(controller.status().scheduleConfirmed, false);
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0,
    'A delayed native Stop restricts the existing execution; it supplies no replacement Start');
});
test('deferred Shelly transitions survive commit failure with original clocks and ordered admission', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-evse-time-rollback-'));
  const store = new Store(join(directory, 'recording.sqlite'));
  const f = fixture(t, {}, store);
  t.after(() => { f.adapter.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  await f.ready();
  const runWrite = store.runWrite.bind(store); let failCommit = true;
  store.runWrite = (operation, options) => runWrite(() => {
    const result = operation();
    if (failCommit) throw new Error('Synthetic failure after deferred event admission');
    return result;
  }, options);
  f.setNow(NOW + 1000);
  f.delta('start_charging', { value: false, source: 'sys' }, { eventAt: NOW + 1020 });
  f.setNow(NOW + 1001);
  f.delta('current_limit', { value: 10, source: 'mqtt' }, { eventAt: NOW + 1001 });
  f.setNow(NOW + 1021); await new Promise(resolve => setTimeout(resolve, 45));
  assert.equal(f.adapter.snapshot().permissionEvents.length, 0, 'A failed commit publishes no Stop');
  assert.equal(f.adapter.snapshot().fields.start_charging.value, true);
  assert.equal(f.adapter.snapshot().fields.current_limit.value, 16);
  assert.equal(f.adapter.snapshot().controlReady, false);
  failCommit = false; await new Promise(resolve => setTimeout(resolve, 160));
  const snapshot = f.adapter.snapshot(), event = snapshot.permissionEvents[0];
  assert.equal(event.eventAt, NOW + 1020); assert.equal(event.receivedAt, NOW + 1000);
  assert.equal(event.admittedAt, NOW + 1021); assert.equal(event.value, false);
  assert.equal(snapshot.fields.current_limit.value, 10);
  assert.equal(snapshot.fields.current_limit.instructionAt, NOW + 1001);
  assert.equal(snapshot.fields.start_charging.value, false);
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0);
});
test('correlated Shelly readback with small clock skew settles without a second RPC or changed receipt', async t => {
  for (const lead of [1, 2, 400]) await t.test(`${lead} ms`, async t => {
    const f = fixture(t); await f.ready(); f.setNow(NOW + 1000);
    f.setSourceTime('current_limit', f.now() + lead);
    const receivedAt = f.now(), before = f.writes.length;
    let done = false;
    const reading = f.adapter.refresh().then(() => { done = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(done, false); assert.equal(f.adapter.snapshot().controlReady, false);
    const admission = f.adapter.waitForInputAdmission({ deadlineAt: receivedAt + 1000 });
    f.setNow(receivedAt + lead + 1); await new Promise(resolve => setTimeout(resolve, lead + 15)); await reading;
    assert.equal(await admission, true, 'A waiting action observes timer-based admission without another packet or polling cycle');
    const field = f.adapter.snapshot().fields.current_limit;
    assert.equal(field.measuredAt, receivedAt + lead); assert.equal(field.receivedAt, receivedAt);
    assert.equal(field.readback.receivedAt, receivedAt); assert.ok(field.admittedAt >= field.measuredAt);
    assert.equal(f.adapter.snapshot().controlReady, true);
    assert.equal(f.writes.slice(before).filter(row => row.method === 'Shelly.GetComponents' && row.params.keys.includes('number:200')).length, 1);
  });
});
test('future Shelly packets cannot cross a reconnect and excessive skew never becomes deferred authority', async t => {
  const f = fixture(t); await f.ready(); f.setNow(NOW + 1000);
  f.delta('start_charging', { value: false, source: 'sys' }, { eventAt: f.now() + 400, apply: false });
  f.client.emit('offline'); f.setNow(NOW + 1500); await f.ready();
  await new Promise(resolve => setTimeout(resolve, 420));
  assert.equal(f.adapter.snapshot().permissionEvents.length, 0);
  assert.equal(f.adapter.snapshot().fields.start_charging.value, true);
  f.delta('start_charging', { value: false, source: 'sys' }, { eventAt: f.now() + 1001, apply: false });
  assert.equal(f.adapter.snapshot().controlReady, false);
  assert.equal(f.adapter.snapshot().error, 'evse-source-clock-unavailable');
  f.setNow(NOW + 3000); await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.adapter.snapshot().permissionEvents.length, 0);
});
test('each physical negative/positive notification closes its epoch even between polling ticks',async t=>{
  const f=fixture(t);await f.ready();const first=f.adapter.snapshot().session.sessionId;
  f.setNow(NOW+1000);f.notify('work_state','charger_free');f.setNow(NOW+2000);f.notify('work_state','charger_wait');
  assert.notEqual(f.adapter.snapshot().session.sessionId,first);assert.equal(f.adapter.snapshot().session.lastDisconnectedAt,NOW+1000);
});
test('commissioning, authority and subscriptions fence all mutations',async t=>{
  const f=fixture(t,{limiterEnabled:false});await f.ready();
  await assert.rejects(f.adapter.rpc('Number.Set',{owner:'service:0',role:'current_limit',value:10},{mutation:true}));
  assert.equal(f.writes.some(row=>row.method.endsWith('.Set')),false);
  const ready=fixture(t);await ready.ready();ready.setAuthority(false);
  await assert.rejects(ready.adapter.rpc('Number.Set',{owner:'service:0',role:'current_limit',value:10},{mutation:true}));
  await assert.rejects(ready.adapter.rpc('Switch.Set',{id:0,on:false},{mutation:true}));
});
test('fuse pause is an EVSE Boolean action and reply/readback is distinct from physical effect',async t=>{
  const f=fixture(t,{limiterEnabled:true});await f.ready();
  let saved;const controller=createShellyController({adapter:f.adapter,clock:()=>NOW,canControl:()=>true,saveState:value=>saved=structuredClone(value)});
  t.after(()=>controller.close());
  await controller.update({enabled:false,allocation:{property:reading([44,30,32]),easee:reading([12,12,12])}});
  const commands=f.writes.filter(row=>row.method.endsWith('.Set'));
  assert.equal(commands.length,1);assert.equal(commands[0].method,'Boolean.Set');assert.equal(commands[0].params.value,false);assert.equal(commands[0].options.retain,false);
  assert.notEqual(controller.status().executionStage,'physical-effect');assert.equal(saved.association,f.adapter.association);
});

for (const outcome of ['accepted', 'rejected']) test(`a real dispatched Shelly Stop keeps stopped 5 A unknown across ${outcome} reply and source rollback`, async t => {
  const store = new Store(':memory:'), f = fixture(t, { limiterEnabled: true }, store);
  let controller, releaseReply, stopId, qualification = null, failCommit = false;
  const capture = createChargingTeslaCapture({ clock: f.now,
    afterRollback: callback => store.afterRollback(callback),
    saveState: value => store.setState('synthetic-tesla-source', value),
    onObservation: () => {
      const previous = structuredClone(qualification); store.afterRollback(() => { qualification = previous; });
      qualification = updateTeslaCurrentRequest(qualification, capture.snapshot(), {
        now: f.now(), nativeCurrent: f.adapter.normalize().currentA, control: controller.status() });
      store.setState('synthetic-tesla-qualification', qualification);
    } });
  t.after(async () => { releaseReply?.(); await controller?.close(); capture.close(); f.adapter.close(); store.close(); });
  await f.ready();
  controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    saveState: value => store.setState('synthetic-controller', value) });
  capture.setConnected(true);
  const send = (field, value) => store.transaction(() => capture.receive(`teslamate/cars/1/${field}`, String(value), {}));
  send('healthy', true); send('charging_state', 'Charging'); send('charge_current_request_max', 16); send('charge_current_request', 10);
  const original = structuredClone(qualification.limit);
  assert.equal(original.value, 10);
  let reached;
  const stopped = new Promise(resolve => { reached = resolve; });
  const publish = f.client.publish.bind(f.client), emit = f.client.emit.bind(f.client);
  t.mock.method(f.client, 'publish', (topic, payload, options, callback) => {
    const frame = JSON.parse(payload);
    if (frame.method === 'Boolean.Set' && frame.params.value === false) stopId = frame.id;
    return publish(topic, payload, options, callback);
  });
  t.mock.method(f.client, 'emit', (event, ...args) => {
    if (event === 'message' && args[0].endsWith('/rpc')) {
      const frame = JSON.parse(args[1]);
      if (frame.id === stopId && releaseReply === undefined) {
        let released = false;
        releaseReply = () => {
          if (released) return; released = true;
          if (outcome === 'rejected') { delete frame.result; frame.error = { code: -1, message: 'Synthetic Stop rejection' }; }
          emit(event, args[0], Buffer.from(JSON.stringify(frame)), args[2]);
        };
        reached(); return true;
      }
    }
    return emit(event, ...args);
  });
  f.setNow(NOW + 1000);
  const reconcile = controller.update({ enabled: false,
    allocation: { property: reading([44, 30, 32], f.now()), easee: reading([12, 12, 12], f.now()) } });
  await stopped;
  const pending = controller.status().pending;
  assert.equal(pending.role, 'start_charging'); assert.equal(pending.value, false); assert.equal(pending.stage, 'dispatched');
  assert.deepEqual(store.getState('synthetic-controller').pending, pending, 'The actual controller publishes only its saved dispatch');
  send('charging_state', 'Stopped');
  const source = store.getState('synthetic-tesla-source'), saved = store.getState('synthetic-tesla-qualification');
  const exec = store.db.exec.bind(store.db);
  t.mock.method(store.db, 'exec', sql => {
    if (sql === 'COMMIT' && failCommit) throw Object.assign(new Error('Synthetic request admission failure'),
      { code: 'ERR_SQLITE_ERROR', errcode: 10 });
    return exec(sql);
  });
  failCommit = true; assert.throws(() => send('charge_current_request', 5)); failCommit = false;
  assert.deepEqual(store.getState('synthetic-tesla-source'), source);
  assert.deepEqual(store.getState('synthetic-tesla-qualification'), saved);
  assert.deepEqual(qualification, saved, 'Source rejection rolls qualification back with original field clocks');
  f.setNow(NOW + 1500); send('charge_current_request', 5);
  assert.equal(qualification.request.eligible, false); assert.equal(qualification.request.reflected, false);
  assert.deepEqual(qualification.limit, original);
  const request = structuredClone(capture.snapshot().fields.charge_current_request);
  f.setNow(NOW + 2000); releaseReply(); await reconcile;
  if (outcome === 'accepted') assert.ok(controller.status().permissionCommand.acceptedAt > request.receivedAt);
  else assert.equal(controller.status().pending.stage, 'dispatched', 'A negative reply does not manufacture an applied Stop');
  for (const maximum of [5, 16]) { f.setNow(f.now() + 1000); send('charge_current_request_max', maximum); }
  assert.deepEqual(qualification.limit, original); assert.deepEqual(capture.snapshot().fields.charge_current_request, request);
  assert.deepEqual(store.getState('synthetic-tesla-qualification').limit, original);
});
test('telemetry fallback limits current without starting a manual stop',async t=>{
  const f=fixture(t,{limiterEnabled:true});f.fields.start_charging=false;f.fields.work_state='charger_pause';await f.ready();
  const controller=createShellyController({adapter:f.adapter,clock:()=>NOW,canControl:()=>true});t.after(()=>controller.close());
  await controller.update({enabled:false,allocation:{}});
  assert.equal(f.writes.some(row=>row.method==='Boolean.Set'&&row.params.value===true),false);
  assert.equal(controller.status().manual.kind,'stop');assert.equal(controller.status().limiter.currentA,12);
});

test('held phase readback remains usable while stopped and preserves original physical clocks', async t => {
  const f = fixture(t, { limiterEnabled: true });
  f.fields.start_charging = false; f.fields.work_state = 'charger_pause';
  f.fields.phase_info.total_power = 0;
  for (const phase of ['phase_a', 'phase_b', 'phase_c']) {
    f.fields.phase_info[phase].current = 0; f.fields.phase_info[phase].power = 0;
  }
  f.setSourceTime('phase_info', NOW); await f.ready();
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    getAllocation: () => ({ priority: 'charger2', property: reading([3, 3, 3]), easee: reading([0, 0, 0]) }) });
  t.after(() => controller.close());
  for (const at of [NOW, NOW + 20_000, NOW + 3_600_000]) {
    f.setNow(at); const result = await controller.update({ enabled: false });
    assert.equal(result.limiter.currentA, 16); assert.equal(result.limiter.fallback, false);
    assert.equal(f.adapter.liveCurrents().healthy, true);
    assert.equal(f.adapter.snapshot().fields.phase_info.measuredAt, NOW);
    assert.equal(f.adapter.readings().ev2_current_l1.sourceTime, NOW);
    assert.equal(f.adapter.readings().ev2_current_l1.receivedAt, at);
    assert.equal(f.adapter.readings().ev2_current_l1.available, true);
  }
  assert.equal(f.writes.some(row => row.method === 'Boolean.Set' && row.params.value === true), false);
  assert.equal(f.energy.length, 0, 'Held readback produces no synthetic energy samples');
  f.setNow(f.now() + 16_000);
  assert.equal(f.adapter.liveCurrents().healthy, false, 'Missing actual replies still expires confirmation');
  await f.adapter.refresh({ force: true }); assert.equal(f.adapter.liveCurrents().healthy, true);
  f.client.emit('close'); assert.equal(f.adapter.liveCurrents().healthy, false);
});

test('limiter recomputes directly after restart without an allowance baseline', async t => {
  const f = fixture(t, { limiterEnabled: true }); await f.ready(); advanceCommandClock(f);
  let saved = null;
  const attach = () => createShellyController({ adapter: f.adapter, initialState: saved, clock: f.now,
    canControl: () => true, saveState: value => { saved = structuredClone(value); },
    getAllocation: () => ({ priority: 'charger2', property: reading([16, 16, 16]), easee: reading([0, 0, 0]) }) });
  let controller = attach(); t.after(() => controller.close());
  assert.equal((await controller.update({ enabled: false })).limiter.fallback, false);
  await controller.close(); controller = attach();
  const result = await controller.update({ enabled: false });
  assert.equal(result.limiter.currentA, 16); assert.equal(result.limiter.fallback, false);
});

test('identification current restoration uses measured household headroom at 6A', async t => {
  const f = fixture(t, { limiterEnabled: true }); await f.ready(); advanceCommandClock(f);
  let request = null, own = 12;
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    getIdentification: () => request,
    getAllocation: () => ({ priority: 'charger2', property: reading([4 + own, 4 + own, 4 + own], f.now()),
      easee: reading([0, 0, 0], f.now()) }) });
  t.after(() => controller.close());
  await controller.update({ enabled: false });
  request = { id: 'synthetic-current-comparison', connectedAt: f.adapter.snapshot().session.connectedAt,
    phase: 'charging', minimumCurrent: true };
  let result = await controller.update({ enabled: false });
  assert.equal(result.currentTest.phase, 'active'); assert.equal(f.fields.current_limit, 6);
  own = 6; f.setNow(f.now() + 1000); f.fields.phase_info.total_power = 4.14;
  for (const phase of ['phase_a', 'phase_b', 'phase_c']) {
    f.fields.phase_info[phase].current = own; f.fields.phase_info[phase].power = 1.38;
  }
  request = null;
  result = await controller.update({ enabled: false });
  assert.equal(result.currentTest.phase, 'restored'); assert.equal(result.currentTest.restoreCurrentA, 16);
  assert.equal(f.fields.current_limit, 16, 'The temporary 6A test changes no household entitlement');
  assert.equal(result.limiter.fallback, false);
  assert.deepEqual(f.writes.filter(row => row.method === 'Number.Set').map(row => row.params.value), [6, 16]);
});

for (const change of ['none', 'external-current', 'external-same-current', 'external-permission'])
  test(`automatic takeover retains only its own confirmed identification current change: ${change}`, async t => {
    const f = fixture(t, { limiterEnabled: true });
    f.fields.start_charging = false; f.fields.work_state = 'charger_wait'; f.fields.phase_info.total_power = 0;
    await f.ready(); f.setNow(NOW + 1000);
    let reads = 0;
    const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
      getIdentification: async snapshot => {
        if (++reads === 2 && change !== 'none') {
          f.setNow(f.now() + 1000);
          const role = change === 'external-permission' ? 'start_charging' : 'current_limit';
          f.delta(role, { value: role === 'start_charging' ? true : change === 'external-current' ? 8 : 6, source: 'http' });
          await f.adapter.refresh({ force: true });
        }
        return { id: 'own-current-takeover', connectedAt: snapshot.session.connectedAt,
          phase: 'waiting', minimumCurrent: true, mode: 'probe', probeUntil: NOW + 45_000, returnStartAt: NOW + 1800_000 };
      },
      getAllocation: () => ({ priority: 'charger2', property: reading([4, 4, 4], f.now()), easee: reading([0, 0, 0], f.now()) }) });
    t.after(() => controller.close());
    const result = await controller.update({ enabled: true, plan: { periods: [{ startAt: NOW + 1800_000, endAt: null }] } });
    const commands = f.writes.filter(row => row.method.endsWith('.Set')).map(row => [row.method, row.params.value]);
    if (change === 'none') {
      assert.equal(result.reason, 'identification-waiting'); assert.equal(f.fields.start_charging, true);
      assert.deepEqual(commands, [['Number.Set', 6], ['Boolean.Set', true]], 'Own current preparation proceeds directly to the authorized Start');
      assert.equal(result.currentTest.probeDeadlineAt, NOW + 45_000);
    } else {
      assert.equal(result.reason, 'evse-takeover-changed');
      assert.deepEqual(commands, [['Number.Set', 6]], 'A later native choice retains priority over application Start');
    }
  });

for (const change of ['own-echo', 'own-echo-pending', 'external-current', 'external-same-current', 'external-permission'])
  test(`takeover reconciles a late current-preparation notification without adopting another instruction: ${change}`, async t => {
    const f = fixture(t, { limiterEnabled: true });
    f.fields.start_charging = false; f.fields.work_state = 'charger_wait'; f.fields.phase_info.total_power = 0;
    await f.ready(); f.setNow(NOW + 1000);
    let injected = false;
    const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
      saveState: async state => {
        if (injected || state.currentTest?.phase !== 'active') return;
        injected = true;
        // The native setting was read back before this delayed own echo arrived
        // during ownership persistence. External choices must retain priority.
        f.setNow(f.now() + (change.startsWith('own-echo') ? 50 : 1100));
        if (change === 'external-permission') f.delta('start_charging', { value: true, source: 'http' });
        else f.delta('current_limit', { value: change === 'external-current' ? 8 : 6,
          source: change.startsWith('own-echo') ? 'rpc' : 'http' }, { apply: !change.startsWith('own-echo') });
        if (change !== 'own-echo-pending') await f.adapter.refresh({ force: true });
      },
      getIdentification: snapshot => ({ id: 'late-current-preparation', connectedAt: snapshot.session.connectedAt,
        phase: 'waiting', minimumCurrent: true }),
      getAllocation: () => ({ priority: 'charger2', property: reading([4, 4, 4], f.now()),
        easee: reading([0, 0, 0], f.now()) }) });
    t.after(() => controller.close());
    const result = await controller.update({ enabled: true, takeover: controller.status().takeover.token,
      takeoverMode: 'charge-now', chargeNow: { connectedAt: f.adapter.snapshot().session.connectedAt, requestedAt: f.now() } });
    assert.equal(injected, true);
    const commands = f.writes.filter(row => row.method.endsWith('.Set')).map(row => [row.method, row.params.value]);
    if (change.startsWith('own-echo')) {
      assert.equal(result.takeover.state, 'confirmed');
      assert.deepEqual(commands, [['Number.Set', 6], ['Boolean.Set', true]]);
    } else {
      assert.equal(result.takeover.state, 'blocked');
      assert.deepEqual(commands, [['Number.Set', 6]], 'A newer instruction blocks the application Start');
    }
  });

test('first-seen timestamped DUP boundaries are admitted and repeats cannot create another epoch',async t=>{
 const f=fixture(t);await f.ready();f.setNow(NOW+1000);f.notify('work_state','charger_free',{dup:true,messageId:19});
 assert.equal(f.adapter.snapshot().session.connected,false);
 f.setNow(NOW+2000);f.notify('work_state','charger_wait',{dup:true,messageId:20});const session=f.adapter.snapshot().session.sessionId;
 f.notify('work_state','charger_wait',{dup:true,messageId:20});assert.equal(f.adapter.snapshot().session.sessionId,session);
});
test('an uncertain saved dispatch reconciles without replaying a different physical setting',async t=>{
 const f=fixture(t,{limiterEnabled:true});await f.ready();const sessionId=f.adapter.snapshot().session.sessionId;
 const initialState={version:1,association:f.adapter.association,sessionId,phase:'uncertain',pending:{stage:'dispatched',role:'current_limit',value:9,dispatchedAt:NOW,sessionId}};
 const controller=createShellyController({adapter:f.adapter,initialState,clock:()=>NOW,canControl:()=>true});t.after(()=>controller.close());
 await controller.update({enabled:false,allocation:{}});assert.equal(controller.status().phase,'uncertain');
 assert.equal(f.writes.some(row=>row.method.endsWith('.Set')),false);
});
test('unmapped work states and mismatched RPC role types cannot authorize charging',async t=>{
 const f=fixture(t,{limiterEnabled:true});await f.ready();f.setNow(NOW+1000);
 f.fields.work_state='unknown-fault';f.notify('work_state','unknown-fault');
 assert.equal(f.adapter.normalize().connected.available,false);
 await assert.rejects(f.adapter.rpc('Number.Set',{owner:'service:0',role:'start_charging',value:true},{mutation:true}));
 const controller=createShellyController({adapter:f.adapter,clock:()=>NOW+1000,canControl:()=>true});t.after(()=>controller.close());
 await controller.update({enabled:true,plan:{periods:[{startAt:NOW,endAt:null}]}});assert.equal(controller.status().phase,'unavailable');
 assert.equal(f.writes.some(row=>row.method.endsWith('.Set')),false);
});

test('native restrictions block control and external auto balance blocks only current control',async t=>{
 const f=fixture(t,{limiterEnabled:true});await f.ready();
 for (const change of [()=>f.serviceStatus.flags=['charge_limit'],()=>{delete f.serviceStatus.flags;f.service.auto_balance.enable=true;}]) {
   change();f.setNow(NOW+1000);await f.adapter.refresh();
   assert.equal(f.adapter.snapshot().controlReady,!f.serviceStatus.flags);
   assert.equal(f.adapter.snapshot().currentControlReady,false);
   await assert.rejects(f.adapter.rpc('Number.Set',{owner:'service:0',role:'current_limit',value:10},{mutation:true}));
 }
 assert.equal(f.writes.some(row=>row.method==='Service.SetConfig'||row.method.endsWith('.Set')),false);
});
test('supported Shelly numeric control confirms variable setpoints without optional UI metadata', async t => {
  for (const metadata of ['missing-step', 'missing-ui', 'null-meta']) await t.test(metadata, async t => {
    const f = fixture(t, { limiterEnabled: true });
    if (metadata === 'missing-step') delete f.currentComponent.meta.ui.step;
    if (metadata === 'missing-ui') delete f.currentComponent.meta.ui;
    if (metadata === 'null-meta') f.currentComponent.meta = null;
    await f.ready(); advanceCommandClock(f);
    assert.equal(f.adapter.snapshot().currentControlReady, true);
    assert.equal(f.writes.some(row => row.method.endsWith('.Set')), false, 'Discovery does not actuate the charger');
    const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
    t.after(() => controller.close());
    for (const allocationA of [10, 8]) {
      const before = f.now();
      const view = await controller.update({ enabled: false, allocation: { allocationA } });
      const readback = f.adapter.snapshot().fields.current_limit;
      assert.equal(f.fields.current_limit, allocationA);
      assert.equal(readback.value, allocationA);
      assert.ok(readback.measuredAt > before);
      assert.ok(readback.readback.requestedAt >= readback.measuredAt);
      assert.ok(readback.readback.receivedAt >= readback.readback.requestedAt);
      assert.equal(view.pending, null, 'The numeric command has a correlated native readback');
      assert.equal(f.fields.start_charging, true);
      assert.deepEqual(f.adapter.normalize().phaseCurrentA.value, [12, 12, 12],
        'A confirmed setpoint does not manufacture the corresponding physical current');
    }
    assert.deepEqual(f.writes.filter(row => row.method.endsWith('.Set')).map(row => [row.method, row.params.value]),
      [['Number.Set', 10], ['Number.Set', 8]]);
  });
});

test('withdrawing optional UI step preserves supported current writes but contradictory metadata revokes publication', async t => {
  for (const [label, change] of [
    ['different step', f => { f.currentComponent.meta.ui.step = 2; }],
    ['invalid step', f => { f.currentComponent.meta.ui.step = null; }],
    ['different profile', f => { f.adapter.config.profile = 'unsupported-profile'; }],
    ['different component owner', f => { f.currentComponent.owner = 'service:1'; }],
    ['native balancing', f => { f.service.auto_balance.enable = true; }],
  ]) await t.test(label, async t => {
    const f = fixture(t, { limiterEnabled: true }); await f.ready();
    delete f.currentComponent.meta.ui.step; await f.adapter.refresh();
    assert.equal(f.adapter.snapshot().currentControlReady, true);
    await assert.rejects(f.adapter.rpc('Number.Set', { owner: 'service:0', role: 'current_limit', value: 10 }, {
      mutation: true, beforePublish: async () => { change(f); await f.adapter.refresh(); },
    }), { code: 'evse-command-revoked' });
    assert.equal(f.adapter.snapshot().currentControlReady, false);
    assert.equal(f.writes.some(row => row.method.endsWith('.Set')), false);
  });
});
test('explicit automatic takeover clears a later external current choice and uses normal current allocation', async t => {
 const f = fixture(t, { limiterEnabled: true }); await f.ready(); advanceCommandClock(f);
 const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true }); t.after(() => controller.close());
 await controller.update({ enabled: false });
 f.setNow(f.now() + 1000); f.fields.current_limit = 8; f.notify('current_limit', 8);
 await controller.update({ enabled: false });
 assert.equal(controller.status().manualCurrentA, 8);
 f.setNow(f.now() + 30_000); await f.adapter.refresh();
 const result = await controller.update({ enabled: true, takeover: controller.status().takeover.token,
   plan: { periods: [{ startAt: NOW, endAt: null }] }, allocation: {} });
 assert.equal(result.takeover.state, 'confirmed');
 assert.equal(result.manualCurrentA, null); assert.equal(result.limiter.currentA, 12);
 assert.equal(f.fields.current_limit, 10, 'Normal ramping applies after clearing the external choice');
});

test('a source-only postplug current selection retains its event clock and ceiling across restart', async t => {
 const f = fixture(t, { limiterEnabled: true }); f.fields.current_limit = 9;
 f.sources.set('current_limit', 'sys'); await f.ready();
 const session = f.adapter.snapshot().session;
 f.setNow(NOW + 125); f.delta('current_limit', { source: 'rpc' });
 await f.adapter.refresh({ force: true });
 assert.equal(f.adapter.snapshot().fields.current_limit.measuredAt, NOW);
 assert.equal(f.adapter.snapshot().fields.current_limit.instructionAt, NOW + 125);
 let saved, controller;
 const attach = () => createShellyController({ adapter: f.adapter, initialState: saved, clock: f.now,
   canControl: () => true, saveState: value => { saved = structuredClone(value); } });
 controller = attach(); t.after(() => controller.close());
 await controller.update({ enabled: false });
 assert.equal(saved.manualCurrentA, 9, 'A postplug instruction before the first controller poll still wins');
 await controller.close(); f.restartAdapter(); f.setNow(NOW + 1000); await f.ready(); controller = attach();
 await controller.update({ enabled: false });
 assert.equal(saved.manualCurrentA, 9); assert.deepEqual(f.adapter.snapshot().session, session);
 assert.equal(f.writes.some(row => row.method === 'Number.Set'), false);
});

test('a same-value current selection supersedes identification restoration without renewing native time', async t => {
 const f = fixture(t, { limiterEnabled: true }); f.sources.set('current_limit', 'sys'); await f.ready(); advanceCommandClock(f);
 let request = { id: 'current-choice-test', connectedAt: NOW, phase: 'charging', minimumCurrent: true };
 const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
   getIdentification: () => request }); t.after(() => controller.close());
 await controller.update({ enabled: false });
 assert.equal(controller.status().currentTest.phase, 'active'); assert.equal(f.fields.current_limit, 6);
 const nativeAt = f.adapter.snapshot().fields.current_limit.measuredAt;
 f.setNow(f.now() + 125); f.delta('current_limit', { source: 'rpc' });
 await f.adapter.refresh({ force: true }); request = null;
 const result = await controller.update({ enabled: false });
 assert.equal(result.currentTest.phase, 'superseded'); assert.equal(result.manualCurrentA, 6);
 assert.equal(f.adapter.snapshot().fields.current_limit.measuredAt, nativeAt);
 assert.deepEqual(f.writes.filter(row => row.method === 'Number.Set').map(row => row.params.value), [6]);
});

test('replayed full current status after reconnect does not create a current instruction', async t => {
 const f = fixture(t, { limiterEnabled: true }); f.fields.current_limit = 9;
 f.sources.set('current_limit', 'rpc'); await f.ready();
 f.client.emit('offline'); f.client.emit('connect'); f.setNow(NOW + 1000);
 f.delta('current_limit', { value: 9, source: 'rpc', last_update_ts: NOW / 1000 }, { method: 'NotifyFullStatus', apply: false });
 f.client.emit('message', 'test/evse/online', Buffer.from('true'), {}); await f.adapter.refresh({ force: true });
 assert.equal(f.adapter.snapshot().fields.current_limit.instructionAt, undefined);
 const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true }); t.after(() => controller.close());
 advanceCommandClock(f); await controller.update({ enabled: false });
 assert.equal(controller.status().manualCurrentA, null); assert.equal(f.fields.current_limit, 11);
});

test('a source-only current instruction during explicit takeover wins over that takeover', async t => {
 const f = fixture(t, { limiterEnabled: true }); await f.ready(); advanceCommandClock(f);
 let race = false, injected = false;
 const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
   saveState: async state => {
     if (race && !injected && state.manualCurrentA === null) {
       injected = true; f.setNow(f.now() + 125); f.delta('current_limit', { source: 'rpc' });
       await f.adapter.refresh({ force: true });
     }
   } }); t.after(() => controller.close());
 await controller.update({ enabled: false });
 f.setNow(f.now() + 1000); f.fields.current_limit = 8; f.notify('current_limit', 8);
 await controller.update({ enabled: false }); assert.equal(controller.status().manualCurrentA, 8);
 const writesBefore = f.writes.filter(row => row.method === 'Number.Set').length;
 race = true;
 const result = await controller.update({ enabled: true, takeover: controller.status().takeover.token,
   plan: { periods: [{ startAt: NOW, endAt: null }] } });
 assert.equal(injected, true); assert.equal(result.takeover.state, 'blocked');
 await controller.update({ enabled: false });
 assert.equal(controller.status().manualCurrentA, 8); assert.equal(f.fields.current_limit, 8);
 assert.equal(f.writes.filter(row => row.method === 'Number.Set').length, writesBefore);
});
test('a successful current command needs fresh native readback and then observed physical effect',async t=>{
 const f=fixture(t,{limiterEnabled:true});await f.ready();
 const publish=f.client.publish;f.client.publish=(topic,payload,options,cb)=>{
   if(JSON.parse(payload).method==='Number.Set')f.setNow(NOW+1000);
   return publish(topic,payload,options,cb);
 };
 const controller=createShellyController({adapter:f.adapter,clock:f.now,canControl:()=>true});t.after(()=>controller.close());
 await controller.update({enabled:false,allocation:{}});
 assert.equal(controller.status().currentExecutionStage,'physical-effect');
 assert.equal(controller.status().pending,null);
 assert.equal(f.writes.filter(row=>row.method==='Number.Set').length,1);
});
test('a same-second current notification after ACK retains its write while a later native choice wins', async t => {
  const f = fixture(t, { limiterEnabled: true });
  await f.ready(); f.setNow(NOW + 2000);
  f.sources.set('current_limit', 'rpc');
  f.holdReplies((frame, reply) => {
    if (frame.method !== 'Number.Set') return false;
    f.setNow(NOW + 2200); reply(); return true;
  });
  let notified = false;
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    saveState: state => {
      if (!notified && state.pending?.role === 'current_limit' && state.pending.stage === 'accepted') {
        notified = true; f.setNow(NOW + 2400);
        f.delta('current_limit', { value: 12, source: 'rpc' }, { eventAt: NOW + 2300, apply: false });
      }
    } });
  t.after(() => controller.close());
  await controller.update({ enabled: false, allocation: {} });
  assert.equal(f.fields.current_limit, 12);
  assert.equal(controller.status().manualCurrentA, null);
  assert.equal(f.adapter.snapshot().fields.current_limit.measuredAt, NOW + 2000);
  assert.equal(f.adapter.snapshot().fields.current_limit.instructionAt, NOW + 2300);
  f.setNow(NOW + 3500);
  f.delta('current_limit', { value: 12, source: 'rpc', last_update_ts: (NOW + 3000) / 1000 },
    { eventAt: NOW + 3300 });
  await f.adapter.refresh();
  await controller.update({ enabled: false, allocation: {} });
  assert.equal(controller.status().manualCurrentA, 12,
    'A same-value choice with a new native value clock still becomes a session ceiling');
});
test('restart reconciles a same-second current notification after ACK without replay or a false ceiling', async t => {
  const f = fixture(t, { limiterEnabled: true });
  await f.ready(); f.setNow(NOW + 2000); f.sources.set('current_limit', 'rpc');
  f.holdReplies((frame, reply) => {
    if (frame.method !== 'Number.Set') return false;
    f.setNow(NOW + 2200); reply(); return true;
  });
  let saved, controller;
  const options = { adapter: f.adapter, clock: f.now, canControl: () => true,
    saveState: state => {
      saved = structuredClone(state);
      if (state.pending?.role === 'current_limit' && state.pending.stage === 'accepted') {
        f.setNow(NOW + 2400);
        f.delta('current_limit', { value: 12, source: 'rpc' }, { eventAt: NOW + 2300, apply: false });
        controller.invalidate();
      }
    } };
  controller = createShellyController(options); t.after(() => controller.close());
  await controller.update({ enabled: false, allocation: {} });
  assert.equal(saved.pending.stage, 'accepted');
  await controller.close();
  controller = createShellyController({ ...options, initialState: saved, saveState: () => {} });
  const result = await controller.update({ enabled: false, allocation: {} });
  assert.equal(result.pending, null); assert.equal(result.manualCurrentA, null);
  assert.equal(f.writes.filter(row => row.method === 'Number.Set').length, 1);
  assert.equal(f.adapter.snapshot().fields.current_limit.measuredAt, NOW + 2000);
  assert.equal(f.adapter.snapshot().fields.current_limit.instructionAt, NOW + 2300);
});
test('an enabled native schedule owns start and stop while current limiting stays available',async t=>{
 const f=fixture(t,{limiterEnabled:true});f.fields.current_limit=12;f.schedules.jobs=[nativeChargingJob()];await f.ready();
 const controller=createShellyController({adapter:f.adapter,clock:f.now,canControl:()=>true});t.after(()=>controller.close());
 await controller.update({enabled:false,plan:{periods:[{startAt:NOW+3600000,endAt:null}]},allocation:{}});
 assert.equal(controller.status().reason,'native-schedule');assert.equal(f.writes.some(row=>row.method==='Boolean.Set'),false);
 f.schedules.jobs=[];await controller.update({enabled:true,plan:{periods:[{startAt:NOW+3600000,endAt:null}]},allocation:{}});
 assert.equal(controller.status().manual.kind,'charge-now');
 assert.equal(f.writes.some(row=>row.method==='Boolean.Set'),false);
 f.setNow(NOW+1000);
 const result=await controller.update({enabled:true,takeover:controller.status().takeover.token,plan:{periods:[{startAt:NOW+3600000,endAt:null}]},allocation:{}});
 assert.equal(result.takeover.state,'confirmed');
 assert.equal(f.writes.filter(row=>row.method==='Boolean.Set'&&row.params.value===false).length,1);
});
test('failed physical persistence restores DUP admission and retries the exact boundary',async t=>{
 const f=fixture(t);await f.ready();f.setNow(NOW+1000);f.setFail(true);f.notify('work_state','charger_free',{dup:true,messageId:71});
 assert.equal(f.adapter.snapshot().session.connected,true);f.setFail(false);f.notify('work_state','charger_free',{dup:true,messageId:71});
 assert.equal(f.adapter.snapshot().session.connected,false);
});
test('a retained physical state can be confirmed live at the same original source clock',async t=>{
 const f=fixture(t);await f.ready();f.setNow(NOW+1000);f.notify('work_state','charger_pause',{retain:true});
 assert.equal(f.adapter.normalize().connected.available,false);
 f.fields.work_state='charger_pause';await f.adapter.refresh();
 assert.equal(f.adapter.normalize().connected.value,true);assert.equal(f.adapter.normalize().connected.measuredAt,NOW+1000);
});
test('a direct work-state query resolves whole-second transitions without changing their source time', async t => {
  const f = fixture(t); await f.ready();
  f.setNow(NOW + 1000); f.notify('work_state', 'charger_pause');
  const session = f.adapter.snapshot().session;
  f.notify('work_state', 'charger_end');
  assert.equal(f.adapter.snapshot().error, 'conflicting-evse-reading');
  assert.equal(f.adapter.snapshot().fields.work_state.value, 'charger_pause');
  const publish = f.client.publish;
  const value = 'charger_end';
  f.client.publish = (topic, payload, options, callback) => {
    const frame = JSON.parse(payload);
    if (frame.method !== 'Shelly.GetComponents' || !frame.params.keys.includes('enum:202')) return publish(topic, payload, options, callback);
    callback?.();
    queueMicrotask(() => f.client.emit('message', `${frame.src}/rpc`, Buffer.from(JSON.stringify({
      id: frame.id, src: 'synthetic-evse', dst: frame.src,
      result: f.componentReply(frame, { work_state: { value, last_update_ts: (NOW + 1000) / 1000, source: 'sys' } }),
    })), {}));
  };
  f.setNow(NOW + 2000); await f.adapter.refresh();
  const actual = f.adapter.snapshot();
  assert.equal(actual.error, null); assert.equal(actual.controlReady, true);
  assert.equal(actual.fields.work_state.value, 'charger_end');
  assert.equal(actual.fields.work_state.measuredAt, NOW + 1000);
  assert.equal(actual.fields.work_state.receivedAt, NOW + 2000);
  assert.deepEqual(actual.session, session, 'Connected state changes retain the physical session');
  assert.equal(actual.charging, false);
  assert.equal(f.writes.some(row => row.method.endsWith('.Set')), false);
});
test('work-state collision recovery rejects old, fractional and in-flight evidence', async t => {
  for (const mode of ['older-clock', 'fractional-clock', 'in-flight', 'invalid-value', 'disconnect', 'unknown-state']) await t.test(mode, async t => {
    const f = fixture(t); await f.ready();
    const originalAt = NOW + (mode === 'fractional-clock' ? 1100 : 1000);
    f.setNow(originalAt); f.notify('work_state', 'charger_pause');
    const publish = f.client.publish;
    let reply, published;
    const requested = new Promise(resolve => { published = resolve; });
    f.client.publish = (topic, payload, options, callback) => {
      const frame = JSON.parse(payload);
      if (frame.method !== 'Shelly.GetComponents' || !frame.params.keys.includes('enum:202')) return publish(topic, payload, options, callback);
      callback?.();
      const send = () => f.client.emit('message', `${frame.src}/rpc`, Buffer.from(JSON.stringify({
        id: frame.id, src: 'synthetic-evse', dst: frame.src,
        result: f.componentReply(frame, { work_state: { value: mode === 'invalid-value' ? false : mode === 'disconnect' ? 'charger_free'
          : mode === 'unknown-state' ? 'unknown-fault' : 'charger_end',
          last_update_ts: (mode === 'older-clock' ? NOW : originalAt) / 1000 } }),
      })), {});
      if (mode === 'in-flight') { reply = send; published(); } else queueMicrotask(send);
    };
    f.setNow(NOW + 2000); const refreshing = f.adapter.refresh();
    if (mode === 'in-flight') {
      await requested;
      assert.equal(typeof reply, 'function');
      f.client.emit('message', 'test/evse/events/rpc', Buffer.from(JSON.stringify({
        src: 'synthetic-evse', method: 'NotifyStatus',
        params: { 'enum:202': { value: 'charger_end', last_update_ts: originalAt / 1000 } },
      })), {});
      reply();
    }
    await refreshing;
    assert.equal(f.adapter.snapshot().controlReady, false);
    assert.equal(f.adapter.snapshot().fields.work_state.value, 'charger_pause');
    assert.equal(f.adapter.snapshot().fields.work_state.measuredAt, originalAt);
    assert.equal(f.writes.some(row => row.method.endsWith('.Set')), false);
  });
});
test('work-state tie recovery does not authorize tied permission, current or power changes', async t => {
  const roleTypesForTest = { start_charging: 'boolean', current_limit: 'number', phase_info: 'object' }, roleIdForTest = { start_charging: 201, current_limit: 200, phase_info: 203 };
  for (const role of ['start_charging', 'current_limit', 'phase_info']) await t.test(role, async t => {
    const f = fixture(t); await f.ready();
    const before = f.adapter.snapshot().fields[role];
    const value = role === 'start_charging' ? false : role === 'current_limit' ? 6 : {
      ...f.fields.phase_info, total_power: 0, ...Object.fromEntries(['phase_a', 'phase_b', 'phase_c']
        .map(phase => [phase, { voltage: 230, current: 0, power: 0 }])),
    };
    const publish = f.client.publish;
    f.client.publish = (topic, payload, options, callback) => {
      const frame = JSON.parse(payload);
      if (frame.method !== 'Shelly.GetComponents' || !frame.params.keys.includes(`${roleTypesForTest[role]}:${roleIdForTest[role]}`))
        return publish(topic, payload, options, callback);
      callback?.(); queueMicrotask(() => f.client.emit('message', `${frame.src}/rpc`, Buffer.from(JSON.stringify({
        id: frame.id, src: 'synthetic-evse', dst: frame.src,
        result: f.componentReply(frame, { [role]: { value, last_update_ts: NOW / 1000 } }),
      })), {}));
    };
    f.setNow(NOW + 2000); await f.adapter.refresh();
    assert.equal(f.adapter.snapshot().controlReady, false);
    assert.equal(f.adapter.snapshot().error, 'conflicting-evse-reading');
    assert.deepEqual(f.adapter.snapshot().fields[role], before);
  });
});
test('a newer allocation revokes an older queued current intent before publication',async t=>{
 const f=fixture(t,{limiterEnabled:true});await f.ready();let release,proposed;
 const held=new Promise(resolve=>release=resolve),seen=new Promise(resolve=>proposed=resolve);let first=true;
 const controller=createShellyController({adapter:f.adapter,clock:f.now,canControl:()=>true,saveState:async state=>{
  if(first&&state.pending?.stage==='proposed'){first=false;proposed();await held;}
 }});t.after(()=>controller.close());
 const one=controller.update({enabled:false,allocation:{}});await seen;
 const two=controller.update({enabled:false,allocation:{vehicleCurrentA:6}});release();await Promise.all([one,two]);
 assert.deepEqual(f.writes.filter(row=>row.method==='Number.Set').map(row=>row.params.value),[6]);
});
test('absolute command expiry after durable intent persistence prevents an unsent publication',async t=>{
 const f=fixture(t,{limiterEnabled:true});await f.ready();
 const controller=createShellyController({adapter:f.adapter,clock:f.now,canControl:()=>true,saveState:async state=>{
  if(state.pending?.stage==='proposed')f.setNow(NOW+11000);
 }});t.after(()=>controller.close());await controller.update({enabled:false,allocation:{}});
 assert.equal(f.writes.some(row=>row.method.endsWith('.Set')),false);assert.equal(controller.status().pending,null);
 assert.equal(f.health.status().history.windows.day.commandsNotSent,1);
});

for (const stage of ['proposed', 'accepted']) test(`Shelly command accounting distinguishes ${stage} intent save failure from dispatch`, async t => {
  const f = fixture(t, { limiterEnabled: true }); await f.ready(); let armed = true;
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    saveState: async state => {
      if (armed && state.pending?.stage === stage) {
        armed = false;
        throw Object.assign(new Error('Synthetic private command save failure'), { errcode: 10 });
      }
    } });
  t.after(() => controller.close());
  await controller.update({ enabled: false, allocation: {} });
  assert.equal(armed, false);
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, stage === 'proposed' ? 0 : 1);
  assert.equal(f.health.status().history.windows.day.commandsNotSent, stage === 'proposed' ? 1 : 0);
});

test('Shelly before-publication save failure counts mutations once and excludes read requests', async t => {
  const f = fixture(t); await f.ready();
  const beforePublish = () => { throw Object.assign(new Error('Synthetic private save failure'), { errcode: 13 }); };
  await assert.rejects(f.adapter.rpc('Boolean.GetStatus', { owner: 'service:0', role: 'start_charging' }, { beforePublish }));
  assert.equal(f.health.status().history.windows.day.commandsNotSent, 0);
  await assert.rejects(f.adapter.rpc('Boolean.Set', { owner: 'service:0', role: 'start_charging', value: false },
    { mutation: true, guard: () => true, beforePublish }));
  assert.equal(f.health.status().history.windows.day.commandsNotSent, 1);
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 0);
});

test('Charge Now releases a Shelly economic pause for this session and automatic handover restores the price plan', async t => {
  const f = fixture(t); await f.ready();
  const publish = f.client.publish;
  f.client.publish = (topic, payload, options, callback) => {
    if (JSON.parse(payload).method.endsWith('.Set')) f.setNow(f.now() + 1000);
    return publish(topic, payload, options, callback);
  };
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true }); t.after(() => controller.close());
  const future = { periods: [{ startAt: NOW + 3600000, endAt: null }] };
  await controller.update({ enabled: true, plan: future, allocation: {} });
  assert.equal(f.fields.start_charging, false); assert.equal(controller.status().ownedPause, true);
  const connectedAt = f.adapter.snapshot().session.connectedAt;
  f.setNow(NOW + f.adapter.config.dwellMs + 1000);
  await controller.update({ enabled: false, plan: future, chargeNow: { connectedAt }, allocation: {} });
  assert.equal(f.fields.start_charging, true); assert.equal(controller.status().ownedPause, false);
  assert.equal(controller.status().reason, 'charge-now');
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set' && row.params.value === true).length, 1);
  await controller.update({ enabled: true, plan: future, chargeNow: null, replan: true, allocation: {} });
  assert.equal(f.fields.start_charging, false); assert.equal(controller.status().reason, 'economic-wait');
});

test('Shelly resumes positive subminimum vehicle demand without an invalid pilot command or weakened stop', async t => {
  for (const limiterEnabled of [false, true]) await t.test(`limiter ${limiterEnabled ? 'on' : 'off'}`, async t => {
    const f = fixture(t, { limiterEnabled }); await f.ready(); advanceCommandClock(f);
    const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
    t.after(() => controller.close());
    const future = { periods: [{ startAt: NOW + 3600_000, endAt: null }] };
    await controller.update({ enabled: true, plan: future, allocation: { vehicleCurrentA: 5 } });
    assert.equal(f.fields.start_charging, false, 'The economic delay remains effective');
    const connectedAt = f.adapter.snapshot().session.connectedAt;
    f.setNow(f.now() + f.adapter.config.dwellMs + 1000);
    const request = { enabled: true, plan: future, chargeNow: { connectedAt }, allocation: { vehicleCurrentA: 5 } };
    await controller.update(request);
    assert.equal(f.fields.start_charging, true, 'Positive vehicle demand can resume through a valid pilot');
    assert.equal(f.fields.current_limit, limiterEnabled ? 6 : 16,
      'Optional limiting uses the valid minimum; basic scheduling preserves the native current setting');
    assert.equal(f.writes.some(row => row.method === 'Number.Set' && row.params.value < 6), false);
    await controller.update({ ...request, allocation: { vehicleCurrentA: 0 } });
    assert.equal(f.fields.start_charging, false, 'Charge now cannot override a known zero vehicle restriction');
    f.setNow(f.now() + f.adapter.config.dwellMs + 1000);
    await controller.update(request);
    assert.equal(f.fields.start_charging, true);
    await controller.update({ ...request, allocation: { vehicleCurrentA: 5, allocationA: 5 } });
    assert.equal(f.fields.start_charging, false, 'A shared electrical allocation below 6 A still stops');
  });
});

test('Shelly Charge Now preserves a native stop, native schedule and vehicle start boundary', async t => {
  for (const mode of ['stop', 'schedule', 'vehicle-start']) {
    const f = fixture(t); f.fields.current_limit = 12;
    if (mode === 'stop') { f.fields.start_charging = false; f.fields.work_state = 'charger_pause'; }
    if (mode === 'schedule') f.schedules.jobs = [nativeChargingJob()];
    await f.ready();
    const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true }); t.after(() => controller.close());
    await controller.update({ enabled: false, chargeNow: { connectedAt: f.adapter.snapshot().session.connectedAt },
      allocation: mode === 'vehicle-start' ? { notBefore: NOW + 3600000 } : {} });
    assert.equal(controller.status().reason, mode === 'stop' ? 'manual-stop' : mode === 'schedule' ? 'native-schedule' : 'vehicle-not-before');
    assert.equal(f.writes.some(row => row.method === 'Boolean.Set'), false, `${mode} cannot be overridden by Charge Now`);
    assert.equal(f.writes.some(row => row.method === 'Service.SetConfig'), false);
  }
});

test('Shelly Charge Now still pauses for the property fuse limit and rejects a previous connection’s override', async t => {
  const f = fixture(t, { limiterEnabled: true }); await f.ready();
  const publish = f.client.publish;
  f.client.publish = (topic, payload, options, callback) => {
    if (JSON.parse(payload).method.endsWith('.Set')) f.setNow(f.now() + 1000);
    return publish(topic, payload, options, callback);
  };
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true }); t.after(() => controller.close());
  const connectedAt = f.adapter.snapshot().session.connectedAt;
  await controller.update({ enabled: false, chargeNow: { connectedAt }, allocation: { property: reading([44, 30, 32]), easee: reading([12, 12, 12]) } });
  assert.equal(controller.status().limiter.currentA, 0); assert.equal(f.fields.start_charging, false);
  f.setNow(f.now() + 1000); f.notify('work_state', 'charger_free');
  f.setNow(f.now() + f.adapter.config.dwellMs + 1000); f.notify('work_state', 'charger_wait');
  f.fields.work_state = 'charger_wait'; f.fields.start_charging = true;
  assert.notEqual(f.adapter.snapshot().session.connectedAt, connectedAt);
  await controller.update({ enabled: true, chargeNow: { connectedAt }, plan: { periods: [{ startAt: f.now() + 3600000, endAt: null }] }, allocation: {} });
  assert.equal(controller.status().reason, 'economic-wait'); assert.equal(f.fields.start_charging, false);
});

function advanceCommandClock(f) {
  const publish = f.client.publish;
  f.client.publish = (topic, payload, options, callback) => {
    if (JSON.parse(payload).method.endsWith('.Set')) f.setNow(f.now() + 1000);
    return publish(topic, payload, options, callback);
  };
}

test('basic Shelly scheduling preserves native current and balancing and restores only its own pause', async t => {
  const f = fixture(t); f.service.auto_balance.enable = true; await f.ready(); advanceCommandClock(f);
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
  t.after(() => controller.close());
  const future = { periods: [{ startAt: NOW + 3600_000, endAt: null }] };
  let view = await controller.update({ enabled: true, plan: future, allocation: {} });
  assert.equal(f.fields.start_charging, false); assert.equal(view.ownedPause, true);
  assert.equal(view.pending, null); assert.equal(f.fields.current_limit, 16);
  f.setNow(f.now() + f.adapter.config.dwellMs);
  view = await controller.update({ enabled: false, allocation: {} });
  assert.equal(f.fields.start_charging, true); assert.equal(view.ownedPause, false);
  assert.deepEqual(f.writes.filter(row => row.method.endsWith('.Set')).map(row => [row.method, row.params.value]),
    [['Boolean.Set', false], ['Boolean.Set', true]]);
  assert.equal(f.service.auto_balance.enable, true);
});

test('native Shelly manual choices survive automatic toggles and restart until explicit takeover', async t => {
  const f = fixture(t); await f.ready(); advanceCommandClock(f);
  let saved, controller;
  const restart = async () => {
    await controller?.close();
    controller = createShellyController({ adapter: f.adapter, initialState: saved, clock: f.now,
      canControl: () => true, saveState: value => { saved = structuredClone(value); } });
  };
  t.after(() => controller?.close()); await restart();
  const future = { periods: [{ startAt: NOW + 3600_000, endAt: null }] };
  await controller.update({ enabled: true, plan: future });
  assert.equal(f.fields.start_charging, false);
  f.setNow(f.now() + 1000); f.notify('start_charging', false);
  let view = await controller.update({ enabled: true, plan: { periods: [{ startAt: NOW, endAt: null }] } });
  assert.equal(view.manual.kind, 'stop'); assert.equal(view.ownedPause, false);
  await controller.update({ enabled: false }); await restart();
  view = await controller.update({ enabled: true, plan: { periods: [{ startAt: NOW, endAt: null }] } });
  assert.equal(view.manual.kind, 'stop'); assert.equal(f.fields.start_charging, false);
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 1);
  f.setNow(f.now() + 1000); f.fields.start_charging = true;
  view = await controller.update({ enabled: true, plan: future });
  assert.equal(view.manual.kind, 'enable'); assert.equal(f.fields.start_charging, true);
  await controller.update({ enabled: false }); await restart();
  view = await controller.update({ enabled: true, plan: future });
  assert.equal(view.manual.kind, 'enable'); assert.equal(f.fields.start_charging, true);
  view = await controller.update({ enabled: true, takeover: controller.status().takeover.token, plan: future });
  assert.equal(view.takeover.state, 'confirmed');
  assert.equal(view.manual, null); assert.equal(f.fields.start_charging, false);
});

test('native Shelly Start cancels an economic pause and yields scheduling for the physical connection', async t => {
  const f = fixture(t); await f.ready(); advanceCommandClock(f);
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
  t.after(() => controller.close());
  const future = { periods: [{ startAt: NOW + 3600_000, endAt: null }] };
  await controller.update({ enabled: true, plan: future });
  f.setNow(f.now() + 1000); f.fields.start_charging = true;
  let view = await controller.update({ enabled: true, plan: future });
  assert.equal(view.manual.kind, 'enable'); assert.equal(view.ownedPause, false);
  f.setNow(f.now() + 1000); f.fields.phase_info.total_power = 0; f.fields.work_state = 'charger_pause';
  view = await controller.update({ enabled: true, plan: future });
  assert.equal(view.manual.kind, 'enable', 'A native pause or zero power does not erase app priority');
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 1);
});

test('removing a native Shelly schedule releases only the controller pause and preserves app priority', async t => {
  const f = fixture(t); await f.ready(); advanceCommandClock(f);
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
  t.after(() => controller.close());
  const future = { periods: [{ startAt: NOW + 3600_000, endAt: null }] };
  await controller.update({ enabled: true, plan: future });
  f.schedules.jobs = [nativeChargingJob()];
  await controller.update({ enabled: true, plan: future });
  assert.equal(f.fields.start_charging, false);
  f.setNow(f.now() + f.adapter.config.dwellMs); f.schedules.jobs = [];
  const view = await controller.update({ enabled: true, plan: future });
  assert.equal(view.manual.kind, 'charge-now'); assert.equal(view.ownedPause, false);
  assert.equal(f.fields.start_charging, true);
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 2);
});

test('a Shelly Stop discovered during takeover read supersedes the earlier native Start', async t => {
  const f = fixture(t); await f.ready(); advanceCommandClock(f);
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
  t.after(() => controller.close());
  const future = { periods: [{ startAt: NOW + 3600_000, endAt: null }] };
  await controller.update({ enabled: false });
  f.setNow(f.now() + 1000); f.notify('start_charging', true);
  await controller.update({ enabled: true, plan: future });
  assert.equal(controller.status().manual.kind, 'enable');
  const refresh = f.adapter.refresh;
  f.adapter.refresh = async () => {
    f.adapter.refresh = refresh;
    f.setNow(f.now() + 1000); f.fields.start_charging = false;
    return refresh();
  };
  const refused = await controller.update({ enabled: true, takeover: controller.status().takeover.token, plan: future });
  assert.equal(refused.takeover.state, 'blocked');
  assert.equal(refused.takeover.reason, 'evse-takeover-changed');
  const view = await controller.update({ enabled: true, plan: future });
  assert.equal(view.manual.kind, 'stop'); assert.equal(f.fields.start_charging, false);
  assert.equal(f.writes.some(row => row.method.endsWith('.Set')), false);
});

const nativeChargingJob = (id = 1, value = true) => ({ id, enable: true, timespec: '0 0 22 * * *',
  calls: [{ method: 'Boolean.Set', params: { owner: 'service:0', role: 'start_charging', value } }] });

test('retired Shelly resume inputs reject before state or physical mutation', async t => {
  const f = fixture(t); await f.ready(); let saves = 0;
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    saveState: () => { saves++; } }); t.after(() => controller.close());
  const reads = f.writes.length;
  for (const resume of [true, false, null])
    assert.throws(() => controller.update({ enabled: true, resume }), /unsupported-shelly-control-input/);
  assert.equal(saves, 0); assert.equal(f.writes.length, reads);
});

test('a real accepted idle-current write withholds takeover until native readback finishes', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-takeover-current-admission-'));
  const store = new Store(join(directory, 'fixture.sqlite'));
  await store.startWriter();
  const f = fixture(t, { limiterEnabled: true }, store);
  f.fields.start_charging = false; f.fields.work_state = 'charger_end';
  f.fields.phase_info.total_power = 0;
  for (const phase of ['phase_a', 'phase_b', 'phase_c']) {
    f.fields.phase_info[phase].current = 0; f.fields.phase_info[phase].power = 0;
  }
  f.sources.set('start_charging', 'rpc'); await f.ready(); advanceCommandClock(f);
  let entered, release, flight, held = false;
  const accepted = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    saveState: async state => {
      await store.runWrite(() => store.setState('synthetic-takeover-owner', state));
      if (!held && state.pending?.role === 'current_limit' && state.pending.stage === 'accepted') {
        held = true; entered(); await gate;
      }
    } });
  t.after(async () => { release(); await flight?.catch(() => {}); await controller.close();
    await store.close(); rmSync(directory, { recursive: true, force: true }); });
  const earlierToken = controller.status().takeover.token;
  try {
    flight = controller.update({ enabled: false }); await accepted;
    const view = controller.status();
    assert.equal(view.snapshot.controlReady, true, 'Fresh committed observations remain available');
    assert.equal(view.manual.kind, 'stop');
    assert.equal(store.getState('synthetic-takeover-owner').pending.stage, 'accepted');
    assert.equal(view.pending.role, 'current_limit');
    assert.equal(view.takeover.available, false,
      'Do not advertise the old current token while our accepted native setting still needs readback');
    assert.equal(view.takeover.token, null);
  } finally { release(); await flight; }
  const complete = controller.status();
  assert.equal(complete.pending, null); assert.equal(complete.manual.kind, 'stop');
  assert.equal(complete.takeover.available, true);
  assert.notEqual(complete.takeover.token, earlierToken);
  assert.deepEqual(f.writes.filter(row => row.method.endsWith('.Set')).map(row => [row.method, row.params.value]),
    [['Number.Set', 12]], 'Readback completion never replaces the native Stop with Start');
});

test('explicit Shelly takeover supersedes a native Stop but follows the current economic window', async t => {
  for (const mode of ['charge', 'wait', 'no-plan']) {
    const f = fixture(t); f.fields.start_charging = false; f.fields.work_state = 'charger_pause'; await f.ready();
    const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
    t.after(() => controller.close());
    await controller.update({ enabled: false });
    assert.equal(controller.status().manual.kind, 'stop');
    f.setNow(NOW + 1000);
    const { token } = controller.status().takeover;
    const plan = mode === 'no-plan' ? null : { periods: [{ startAt: NOW + (mode === 'wait' ? 3600_000 : 0), endAt: null }] };
    const result = await controller.update({ enabled: true, takeover: token, plan });
    assert.equal(result.takeover.state, 'confirmed', mode);
    assert.equal(result.takeover.attemptToken, token);
    assert.equal(result.manual, null);
    assert.equal(f.fields.start_charging, mode === 'charge');
    assert.equal(f.writes.some(row => row.method === 'Number.Set'), false);
    if (mode !== 'charge') assert.equal(f.writes.some(row => row.method === 'Boolean.Set'), false);
  }
});

test('an adopted Shelly stop never regains manual priority after controller restart or a new connection', async t => {
  const f = fixture(t); f.fields.start_charging = false; f.fields.work_state = 'charger_pause'; await f.ready();
  let saved;
  const options = { adapter: f.adapter, clock: f.now, canControl: () => true, saveState: value => { saved = structuredClone(value); } };
  let controller = createShellyController(options); t.after(() => controller.close());
  const future = { periods: [{ startAt: NOW + 3600_000, endAt: null }] };
  await controller.update({ enabled: true, plan: future });
  await controller.update({ enabled: true, takeover: controller.status().takeover.token, plan: future });
  assert.equal(controller.status().manual, null);
  await controller.close(); controller = createShellyController({ ...options, initialState: saved });
  await controller.update({ enabled: true, plan: future });
  assert.equal(controller.status().manual, null);
  f.setNow(NOW + 1000); f.fields.work_state = 'charger_free';
  await controller.update({ enabled: true, plan: future });
  f.setNow(NOW + 2000); f.fields.work_state = 'charger_pause';
  await controller.update({ enabled: true, plan: future });
  assert.equal(controller.status().manual, null);
  assert.equal(controller.status().ownedPause, true);
  assert.equal(f.fields.start_charging, false);
  f.setNow(NOW + 3600_000); await controller.update({ enabled: true, plan: future });
  assert.equal(f.fields.start_charging, true);
  f.setNow(f.now() + 1000); f.fields.start_charging = false;
  const external = await controller.update({ enabled: true, plan: future });
  assert.equal(external.manual.kind, 'stop');
  assert.equal(external.automaticPermission, null);
  assert.equal(f.fields.start_charging, false, 'a genuinely later external Stop wins again');
});

test('Shelly takeover disables only verified charging jobs permanently and confirms every native write', async t => {
  const f = fixture(t); f.fields.start_charging = false; f.fields.work_state = 'charger_pause';
  const first = nativeChargingJob(1), second = nativeChargingJob(2, false);
  second.calls[0].params = { id: 201, value: false };
  const unrelated = { id: 3, enable: true, timespec: '0 0 12 * * *', calls: [{ method: 'Switch.Set', params: { id: 0, on: true } }] };
  const maintenance = { id: 4, enable: true, timespec: '0 0 0 * * 0,1,2,3,4,5,6',
    calls: [{ method: 'Shelly.Update', params: { stage: 'beta' } }] };
  const opaque = { id: 5, enable: true, timespec: '0 0 1 * * *', calls: [{ method: 'Script.Start', params: { id: 1 } }] };
  f.schedules.jobs = [first, unrelated, second, maintenance, opaque]; await f.ready();
  let saved;
  const options = { adapter: f.adapter, clock: f.now, canControl: () => true, saveState: value => { saved = structuredClone(value); } };
  let controller = createShellyController(options); t.after(() => controller.close());
  const future = { periods: [{ startAt: NOW + 3600_000, endAt: null }] };
  await controller.update({ enabled: false, plan: future });
  const result = await controller.update({ enabled: true, takeover: controller.status().takeover.token, plan: future });
  assert.equal(result.takeover.state, 'confirmed'); assert.equal(result.manual, null);
  assert.equal(f.fields.start_charging, false, 'handover does not pulse charging during an expensive period');
  assert.deepEqual(f.schedules.jobs, [{ ...first, enable: false }, unrelated, { ...second, enable: false }, maintenance, opaque]);
  const mutations = f.writes.filter(row => row.method === 'Schedule.Update');
  assert.deepEqual(mutations.map(row => row.params), [{ id: 1, enable: false }, { id: 2, enable: false }]);
  assert.ok(mutations.every(row => row.options.retain === false && row.options.qos === 0));
  assert.equal(f.adapter.snapshot().nativeScheduleActive, false, 'unrelated jobs cannot own charging');
  await controller.close(); controller = createShellyController({ ...options, initialState: saved });
  await controller.update({ enabled: true, plan: future });
  assert.equal(controller.status().manual, null);
  assert.equal(f.writes.filter(row => row.method === 'Schedule.Update').length, 2, 'no replay or restoration on restart');
  f.schedules.jobs[0].enable = true; f.schedules.rev++;
  const external = await controller.update({ enabled: true, plan: future });
  assert.equal(external.manual.kind, 'schedule');
  assert.equal(f.writes.filter(row => row.method === 'Schedule.Update').length, 2, 'new external schedule takes precedence');
});

test('automatic and explicit Shelly takeover confirm a stop before removing schedules during a planned wait', async t => {
  for (const automatic of [true, false]) {
    const f = fixture(t); f.schedules.jobs = [nativeChargingJob()]; await f.ready();
    let saved;
    const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
      saveState: value => { saved = structuredClone(value); } });
    t.after(() => controller.close());
    const future = { periods: [{ startAt: NOW + 3600_000, endAt: null }] };
    if (!automatic) await controller.update({ enabled: false, plan: future });
    f.setNow(NOW + 1000);
    const publish = f.client.publish;
    f.client.publish = (topic, payload, options, callback) => {
      const frame = JSON.parse(payload);
      if (frame.method === 'Boolean.Set') {
        assert.equal(frame.params.value, false);
        assert.equal(saved.pending.stage, 'dispatched', 'The protective stop is durable before publication');
      }
      if (frame.method === 'Schedule.Update') {
        assert.equal(f.fields.start_charging, false, 'Schedule removal never exposes a true start permission');
        assert.equal(f.adapter.snapshot().fields.start_charging.value, false, 'A separate native read confirms the stop first');
        assert.equal(saved.pending, null);
        assert.equal(saved.ownedPause, true);
      }
      return publish(topic, payload, options, callback);
    };
    const result = await controller.update({ enabled: true, plan: future,
      ...(!automatic ? { takeover: controller.status().takeover.token } : {}) });
    assert.equal(result.takeover.state, 'confirmed');
    assert.equal(result.manual, null);
    assert.equal(f.fields.start_charging, false);
    assert.deepEqual(f.writes.filter(row => ['Boolean.Set', 'Schedule.Update'].includes(row.method)).map(row => row.method),
      ['Boolean.Set', 'Schedule.Update']);
    assert.equal(result.automaticPermission.value, false);
  }
});

test('an unconfirmed protective Shelly stop leaves native schedules intact and cannot replay on restart', async t => {
  for (const mode of ['rejected', 'lost-reply']) {
    const f = fixture(t); f.schedules.jobs = [nativeChargingJob()]; await f.ready(); f.setNow(NOW + 1000);
    let saved;
    const options = { adapter: f.adapter, clock: f.now, canControl: () => true,
      saveState: value => { saved = structuredClone(value); } };
    let controller = createShellyController(options); t.after(() => controller.close());
    const publish = f.client.publish;
    f.client.publish = (topic, payload, options, callback) => {
      const frame = JSON.parse(payload);
      if (frame.method !== 'Boolean.Set') return publish(topic, payload, options, callback);
      f.writes.push({ ...frame, topic, options });
      if (mode === 'lost-reply') {
        f.fields.start_charging = false; f.notify('start_charging', false);
        callback?.(Error('synthetic lost reply'));
      } else {
        callback?.(); queueMicrotask(() => f.client.emit('message', `${frame.src}/rpc`, Buffer.from(JSON.stringify({
          id: frame.id, src: 'synthetic-evse', dst: frame.src, error: { code: -1 } })), {}));
      }
    };
    const future = { periods: [{ startAt: NOW + 3600_000, endAt: null }] };
    const result = await controller.update({ enabled: true, plan: future });
    assert.equal(result.takeover.state, 'blocked');
    assert.equal(f.schedules.jobs[0].enable, true);
    assert.equal(saved.pending.role, 'start_charging');
    assert.equal(saved.pending.value, false);
    await controller.close(); controller = createShellyController({ ...options, initialState: saved });
    await controller.update({ enabled: true, plan: future });
    assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 1);
    assert.equal(f.writes.filter(row => row.method === 'Schedule.Update').length, 0);
    if (mode === 'lost-reply') assert.equal(f.fields.start_charging, false);
  }
});

test('lost schedule-removal confirmation after a new automatic Shelly stop preserves that stop across restart', async t => {
  const f = fixture(t); f.schedules.jobs = [nativeChargingJob()]; await f.ready(); f.setNow(NOW + 1000);
  let saved;
  const options = { adapter: f.adapter, clock: f.now, canControl: () => true,
    saveState: value => { saved = structuredClone(value); } };
  let controller = createShellyController(options); t.after(() => controller.close());
  const publish = f.client.publish;
  f.client.publish = (topic, payload, options, callback) => {
    const frame = JSON.parse(payload);
    if (frame.method !== 'Schedule.Update') return publish(topic, payload, options, callback);
    f.writes.push({ ...frame, topic, options });
    assert.equal(f.fields.start_charging, false);
    f.schedules.jobs[0].enable = false; f.schedules.rev++;
    callback?.(Error('synthetic lost schedule response'));
  };
  const future = { periods: [{ startAt: NOW + 3600_000, endAt: null }] };
  const failed = await controller.update({ enabled: true, plan: future });
  assert.equal(failed.takeover.state, 'blocked');
  assert.equal(saved.scheduleTakeoverPending, true);
  await controller.close(); controller = createShellyController({ ...options, initialState: saved });
  f.setNow(NOW + 3600_000);
  const restored = await controller.update({ enabled: true, plan: future });
  assert.equal(restored.manual.kind, 'takeover-unconfirmed');
  assert.equal(f.fields.start_charging, false, 'Unconfirmed schedule removal cannot become an automatic release');
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 1);
  assert.equal(f.writes.filter(row => row.method === 'Schedule.Update').length, 1);
});

test('maintenance and unrecognized Shelly jobs cannot acquire charging priority or block automatic control', async t => {
  for (const [name, job] of [
    ['firmware update', { calls: [{ method: 'Shelly.Update', params: { stage: 'beta' } }] }],
    ['opaque script', { calls: [{ method: 'Script.Start', params: { id: 1 } }] }],
    ['unrecognized method', { calls: [{ method: 'Synthetic.Unknown', params: {} }] }],
    ['unrecognized method with role', { calls: [{ method: 'Synthetic.Unknown', params: { owner: 'service:0', role: 'start_charging' } }] }],
    ['permission read', { calls: [{ method: 'Boolean.GetStatus', params: { id: 201 } }] }],
    ['unrelated component', { calls: [{ method: 'Switch.Set', params: { id: 201, on: false } }] }],
    ['other service', { calls: [{ method: 'Boolean.Set', params: { owner: 'service:1', role: 'start_charging', value: false } }] }],
    ['missing calls', {}], ['empty calls', { calls: [] }], ['malformed calls', { calls: [null, {}, { method: 'Boolean.Set', params: null }] }],
  ]) await t.test(name, async t => {
    const f = fixture(t); f.fields.start_charging = false; f.fields.work_state = 'charger_pause';
    f.schedules.jobs = [{ id: 1, enable: true, timespec: '0 0 0 * * *', ...job }];
    const originalJobs = structuredClone(f.schedules.jobs); await f.ready();
    assert.equal(f.adapter.snapshot().nativeScheduleActive, false);
    assert.equal(f.adapter.snapshot().nativeScheduleFingerprint, null);
    assert.equal(f.adapter.snapshot().nativeScheduleTakeoverSupported, true);
    let saved;
    const options = { adapter: f.adapter, clock: f.now, canControl: () => true,
      saveState: value => { saved = structuredClone(value); } };
    let controller = createShellyController(options); t.after(() => controller.close());
    const future = { periods: [{ startAt: NOW + 3600_000, endAt: null }] };
    let view = await controller.update({ enabled: true, plan: future });
    assert.equal(view.manual, null); assert.equal(view.takeoverRequired, false);
    assert.equal(view.ownedPause, true); assert.equal(f.fields.start_charging, false);
    f.schedules.jobs[0].timespec = '0 0 2 * * *'; f.schedules.rev++;
    const changedJobs = structuredClone(f.schedules.jobs);
    await controller.update({ enabled: true, plan: future });
    assert.equal(controller.status().manual, null, 'Unrelated job edits do not manufacture an external charging instruction');
    await controller.close(); controller = createShellyController({ ...options, initialState: saved });
    await controller.update({ enabled: true, plan: future });
    f.setNow(NOW + 3600_000);
    view = await controller.update({ enabled: true, plan: future });
    assert.equal(view.manual, null); assert.equal(f.fields.start_charging, true, 'The normal scheduled Start remains available');
    assert.equal(view.pending, null, 'The scheduled Start has native readback');
    assert.deepEqual(f.schedules.jobs, changedJobs);
    assert.equal(f.schedules.jobs[0].enable, originalJobs[0].enable);
    assert.equal(f.writes.some(row => row.method === 'Schedule.Update'), false);
  });
});

test('mixed or unsupported native Shelly jobs refuse takeover without changing unrelated instructions', async t => {
  for (const job of [
    { ...nativeChargingJob(), timespec: null },
    { ...nativeChargingJob(), calls: [...nativeChargingJob().calls, { method: 'Switch.Set', params: { id: 0, on: false } }] },
    { ...nativeChargingJob(), calls: [...nativeChargingJob().calls, { method: 'Script.Start', params: { id: 1 } }] },
    { ...nativeChargingJob(), calls: [...nativeChargingJob().calls, { method: 'Shelly.Update', params: { stage: 'beta' } }] },
    { ...nativeChargingJob(), calls: [...nativeChargingJob().calls, null] },
    { ...nativeChargingJob(), calls: [{ method: 'Boolean.Toggle', params: { id: 201 } }] },
    { ...nativeChargingJob(), calls: [{ method: 'Boolean.Set', params: { id: 201, value: true, toggle_after: 60 } }] },
  ]) {
    const f = fixture(t); f.schedules.jobs = [job]; await f.ready();
    const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true }); t.after(() => controller.close());
    await controller.update({ enabled: true });
    assert.equal(controller.status().takeover.available, false);
    assert.equal(controller.status().takeover.reason, 'evse-native-schedule-unsupported');
    const result = await controller.update({ enabled: true, takeover: 'invalid', plan: { periods: [{ startAt: NOW, endAt: null }] } });
    assert.equal(result.takeover.state, 'blocked');
    assert.equal(f.writes.some(row => row.method === 'Schedule.Update' || row.method.endsWith('.Set')), false);
  }
});

test('Shelly takeover fences a new native instruction discovered by refresh and a later instruction while planning', async t => {
  for (const during of ['refresh', 'plan']) {
    const f = fixture(t); f.fields.start_charging = false; f.fields.work_state = 'charger_pause'; await f.ready();
    let changeDuringPlan = false;
    const plan = { periods: [{ startAt: NOW, endAt: null }] };
    const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
      getPlan: async () => { if (changeDuringPlan) { f.setNow(f.now() + 1000); f.notify('start_charging', false); } return plan; } });
    t.after(() => controller.close()); await controller.update({ enabled: false });
    const { token } = controller.status().takeover;
    if (during === 'refresh') {
      const refresh = f.adapter.refresh;
      f.adapter.refresh = async () => { f.adapter.refresh = refresh; f.setNow(f.now() + 1000); f.notify('start_charging', false); return refresh(); };
    } else changeDuringPlan = true;
    const result = await controller.update({ enabled: true, takeover: token });
    assert.equal(result.takeover.state, 'blocked');
    assert.equal(result.takeover.reason, 'evse-takeover-changed');
    assert.equal(result.takeover.attemptToken, token);
    assert.equal(f.fields.start_charging, false);
    assert.equal(f.writes.some(row => row.method.endsWith('.Set')), false);
  }
});

test('a newer queued update cannot leave Shelly takeover pending or retain an obsolete result', async t => {
  const f = fixture(t); f.fields.start_charging = false; f.fields.work_state = 'charger_pause'; await f.ready();
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true }); t.after(() => controller.close());
  await controller.update({ enabled: false });
  const takeover = controller.update({ enabled: true, takeover: controller.status().takeover.token });
  const newer = controller.update({ enabled: false });
  const cancelled = await takeover;
  assert.notEqual(cancelled.takeover.state, 'pending');
  await newer;
  assert.equal(controller.status().takeover.state, undefined);
  assert.equal(f.writes.some(row => row.method.endsWith('.Set') || row.method === 'Schedule.Update'), false);
  await controller.update({ enabled: true, takeover: controller.status().takeover.token });
  assert.equal(controller.status().takeover.state, 'confirmed');
  await controller.update({ enabled: true });
  assert.equal(controller.status().takeover.state, undefined, 'later status describes current control rather than the old successful click');
});

for (const revoke of [false, true])
test(`Shelly delayed Stop acknowledgement preserves readback and intent fencing: revoke=${revoke}`, async t => {
  const f = fixture(t); await f.ready();
  f.setNow(NOW + 1000);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let elapsed = 0, acknowledge, published, saved, acknowledged = false;
  const readbacks = [];
  t.mock.method(performance, 'now', () => elapsed);
  const sent = new Promise(resolve => { published = resolve; });
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    saveState: value => { saved = structuredClone(value); } });
  t.after(() => controller.close());
  const plan = { periods: [{ startAt: NOW + 3600_000, endAt: null }] };
  f.holdReplies((frame, reply) => {
    if (acknowledged && !revoke && frame.method === 'Shelly.GetComponents') {
      readbacks.push(reply); return true;
    }
    if (frame.method !== 'Boolean.Set') return false;
    acknowledge = reply; published(); return true;
  });
  const update = controller.update({ enabled: true, plan });
  await sent;
  elapsed = 7700; f.setNow(NOW + 1000 + elapsed); t.mock.timers.tick(7700);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saved.pending.stage, 'dispatched', 'No acknowledgement is invented while waiting');
  if (revoke) controller.invalidate();
  acknowledged = true; acknowledge();
  if (!revoke) {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(readbacks.length, 2);
    assert.equal(saved.pending.stage, 'accepted', 'Acknowledgement alone cannot confirm Stop');
    elapsed = 15400; f.setNow(NOW + 1000 + elapsed); t.mock.timers.tick(7700);
    for (const reply of readbacks) reply();
  }
  await update;
  assert.equal(f.adapter.snapshot().lastRpcTimeout, null);
  if (revoke) {
    assert.equal(saved.pending.stage, 'accepted', 'A revoked intent still retains the received acknowledgement');
    assert.equal(saved.pending.acceptedAt, NOW + 8700);
    f.holdReplies(null);
    await controller.update({ enabled: true, plan });
  }
  assert.equal(controller.status().pending, null);
  assert.equal(controller.status().manual, null);
  assert.equal(controller.status().ownedPause, true);
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 1, 'Readback never replays Stop');
});

test('Shelly preserves an accepted stop when replanning revokes the in-flight intent', async t => {
  const f = fixture(t); await f.ready();
  f.setNow(NOW + 1000);
  let saved;
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    saveState: value => { saved = structuredClone(value); } });
  t.after(() => controller.close());
  const rpc = f.adapter.rpc;
  f.adapter.rpc = async (...args) => {
    const result = await rpc(...args);
    if (args[0] === 'Boolean.Set') controller.invalidate();
    return result;
  };
  const plan = { periods: [{ startAt: NOW + 3600_000, endAt: null }] };
  await controller.update({ enabled: true, plan });
  assert.equal(saved.pending.stage, 'accepted', 'The native reply remains evidence after intent revocation');
  assert.equal(saved.pending.acceptedAt, NOW + 1000);
  f.adapter.rpc = rpc;
  f.setNow(NOW + 2000);
  const result = await controller.update({ enabled: true, plan });
  assert.equal(result.pending, null);
  assert.equal(result.manual, null, 'Our acknowledged and read-back stop is not a manual stop');
  assert.equal(result.ownedPause, true);
  assert.equal(result.reason, 'economic-wait');
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 1, 'Do not replay the stop');
});

for (const outcome of ['temporary admission gap', 'authority lost'])
test(`explicit Shelly takeover retains acknowledged Stop readback through ${outcome}`, async t => {
  const f = fixture(t, { limiterEnabled: false }); f.sources.set('start_charging', 'rpc'); await f.ready();
  let admitted = true, authority = true, acknowledged = false, postAckRefreshes = 0, saved;
  const controller = createShellyController({ adapter: f.adapter, clock: f.now,
    canControl: () => admitted && authority, hasAuthority: () => authority,
    saveState: value => { saved = structuredClone(value); } });
  t.after(() => controller.close());
  await controller.update({ enabled: false });
  const rpc = f.adapter.rpc, refresh = f.adapter.refresh;
  f.adapter.rpc = async (...args) => {
    const result = await rpc(...args);
    if (args[0] === 'Boolean.Set' && args[1].value === false) {
      acknowledged = true; admitted = false;
      if (outcome === 'authority lost') authority = false;
    }
    return result;
  };
  f.adapter.refresh = async options => {
    if (!acknowledged) return refresh(options);
    postAckRefreshes++;
    assert.equal(admitted, false, 'Read-only confirmation begins while publication admission is closed');
    const result = await refresh(options);
    admitted = true;
    return result;
  };
  f.setNow(NOW + 1000);
  const result = await controller.update({ enabled: true, takeover: controller.status().takeover.token,
    plan: { id: 'synthetic-admission-gap', deadlineAt: NOW + 7200_000,
      periods: [{ startAt: NOW + 3600_000, endAt: null }] } });
  assert.equal(acknowledged, true);
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 1, 'Never replay the native Stop');
  assert.equal(f.writes.some(row => row.method === 'Number.Set'), false);
  if (outcome === 'temporary admission gap') {
    assert.equal(postAckRefreshes, 1);
    assert.equal(saved.pending, null, 'Temporary admission does not erase independently confirmed command evidence');
    assert.equal(saved.permissionCommand.value, false);
    assert.equal(result.takeover.state, 'confirmed');
    assert.equal(result.manual, null);
    assert.equal(result.ownedPause, true);
  } else {
    assert.equal(postAckRefreshes, 0, 'Actual authority loss still stops the revoked takeover');
    assert.equal(saved.pending.stage, 'accepted');
    assert.equal(result.takeover.state, 'blocked');
  }
});

test('a Shelly takeover admission gap before publication still prevents its Stop', async t => {
  const f = fixture(t, { limiterEnabled: false }); await f.ready();
  let admitted = true, rejectedProposal = false;
  const controller = createShellyController({ adapter: f.adapter, clock: f.now,
    canControl: () => admitted, hasAuthority: () => true,
    saveState: value => {
      if (value.pending?.role === 'start_charging' && value.pending.stage === 'proposed') {
        rejectedProposal = true; admitted = false;
      }
    } });
  t.after(() => controller.close());
  await controller.update({ enabled: false }); f.setNow(NOW + 1000);
  const result = await controller.update({ enabled: true, takeover: controller.status().takeover.token,
    plan: { id: 'synthetic-unadmitted-stop', deadlineAt: NOW + 7200_000,
      periods: [{ startAt: NOW + 3600_000, endAt: null }] } });
  assert.equal(rejectedProposal, true);
  assert.equal(f.writes.some(row => row.method === 'Boolean.Set' || row.method === 'Number.Set'), false);
  assert.equal(f.fields.start_charging, true);
  assert.equal(result.pending, null);
  assert.equal(result.takeover.state, 'blocked');
});

test('Shelly post-write verification drains an older poll before requesting fresh correlated readback', async t => {
  for (const mode of ['current', 'stop', 'start']) await t.test(mode, async t => {
    const f = fixture(t, { limiterEnabled: false }); await f.ready();
    const request = mode === 'current' ? { id: 'concurrent-minimum-readback', connectedAt: NOW,
      phase: 'charging', minimumCurrent: true } : null;
    const controller = createShellyController({ adapter: f.adapter, clock: f.now,
      canControl: () => true, getIdentification: () => request });
    t.after(() => controller.close());
    const waiting = { periods: [{ startAt: NOW + 3600_000, endAt: null }] };
    if (mode === 'start') { f.setNow(NOW + 1000); await controller.update({ enabled: true, plan: waiting }); }
    const writeAt = NOW + (mode === 'start' ? 62_737 : 2737), sourceAt = Math.floor(writeAt / 1000) * 1000;
    f.setNow(writeAt);
    const role = mode === 'current' ? 'current_limit' : 'start_charging';
    const method = mode === 'current' ? 'Number.Set' : 'Boolean.Set';
    const before = f.writes.filter(row => row.method === method).length;
    const rpc = f.adapter.rpc, publish = f.client.publish;
    const reads = [];
    let acceptedAt, releaseRead, enteredRead, paused = false;
    const entered = new Promise(resolve => { enteredRead = resolve; });
    f.client.publish = (topic, payload, options, callback) => {
      const frame = JSON.parse(payload);
      if (frame.method === 'Shelly.GetComponents' && frame.params.keys.includes(role === 'current_limit' ? 'number:200' : 'boolean:201')) {
        reads.push(f.now());
        if (paused && !releaseRead) {
          releaseRead = () => publish(topic, payload, options, callback);
          enteredRead(); return;
        }
      }
      publish(topic, payload, options, callback);
    };
    f.adapter.rpc = async (...args) => {
      const result = await rpc(...args);
      if (args[0] === method) {
        f.setSourceTime(role, sourceAt);
        paused = true;
        void f.adapter.refresh();
        await entered;
        f.setNow(f.now() + 33); acceptedAt = f.now();
        setImmediate(() => { paused = false; f.setNow(f.now() + 400); releaseRead(); });
      }
      return result;
    };
    const result = await controller.update({ enabled: mode !== 'current',
      plan: mode === 'start' ? { periods: [{ startAt: f.now(), endAt: null }] } : waiting });
    assert.equal(f.writes.filter(row => row.method === method).length - before, 1, 'Never repeat the accepted write');
    assert.ok(reads.some(at => at < acceptedAt) && reads.some(at => at >= acceptedAt),
      'The earlier in-flight read is followed by a new post-acknowledgement query');
    assert.equal(f.adapter.snapshot().fields[role].measuredAt, sourceAt, 'Keep the native whole-second clock');
    if (mode === 'current') assert.equal(result.currentTest.phase, 'active');
    else { assert.equal(result.pending, null); assert.equal(result.manual, null); }
  });
});

test('ordinary current recovery uses ordered native readings without shifting clocks or replaying a write', async t => {
  for (const mode of ['confirmed', 'restart', 'missing-ack', 'unchanged-clock', 'uncorrelated', 'pre-ack-read',
    'missing-baseline', 'unchanged-value', 'newer-current', 'newer-same-current', 'restart-newer-current', 'restart-newer-same-current'])
    await t.test(mode, async t => {
      const f = fixture(t, { limiterEnabled: true, dwellMs: 0, rampA: 16 });
      await f.ready(); f.setNow(NOW + 2029);
      let saved;
      const options = { adapter: f.adapter, clock: f.now, canControl: () => true,
        saveState: value => { saved = structuredClone(value); } };
      let controller = createShellyController(options); t.after(() => controller.close());
      const rpc = f.adapter.rpc;
      f.adapter.rpc = async (...args) => {
        const result = await rpc(...args);
        if (args[0] === 'Number.Set') {
          f.setSourceTime('current_limit', NOW + (mode === 'unchanged-clock' ? 0 : 1000));
          if (mode !== 'unchanged-clock') f.delta('current_limit', { value: args[1].value, source: 'rpc' },
            { eventAt: NOW + 1900, apply: false });
          f.setNow(f.now() + 205);
          if (mode === 'missing-ack') throw Object.assign(Error('lost reply'), { code: 'evse-rpc-timeout' });
          if (mode.startsWith('restart') || ['missing-baseline', 'unchanged-value'].includes(mode)) controller.invalidate();
        }
        return result;
      };
      if (['uncorrelated', 'pre-ack-read'].includes(mode)) {
        const snapshot = f.adapter.snapshot;
        f.adapter.snapshot = () => {
          const value = snapshot();
          if (mode === 'uncorrelated') delete value.fields.current_limit.readback;
          else if (value.fields.current_limit.readback) value.fields.current_limit.readback.requestedAt = NOW;
          return value;
        };
      }
      const input = () => ({ enabled: false, allocation: {
        property: reading([25, 25, 25], f.now()), easee: reading([0, 0, 0], f.now()) } });
      let result = await controller.update(input());
      if (mode.startsWith('restart') || ['missing-baseline', 'unchanged-value'].includes(mode)) {
        assert.equal(saved.pending.stage, 'accepted');
        if (mode === 'missing-baseline') delete saved.lastCurrentAtSource;
        if (mode === 'unchanged-value') saved.lastCurrent = saved.pending.value;
        await controller.close(); controller = createShellyController({ ...options, initialState: saved });
        f.setNow(NOW + 5000);
        if (mode.startsWith('restart-newer')) {
          f.delta('current_limit', { value: mode === 'restart-newer-current' ? 8 : 12, source: 'rpc' });
          await f.adapter.refresh();
        }
        result = await controller.update(input());
      }
      if (['missing-ack', 'unchanged-clock', 'uncorrelated', 'pre-ack-read', 'missing-baseline', 'unchanged-value'].includes(mode)) {
        assert.ok(result.pending);
        assert.equal(result.reason, mode === 'missing-ack' ? 'evse-rpc-timeout' : 'evse-command-unconfirmed');
        f.setNow(NOW + 65_000); result = await controller.update(input());
        assert.ok(result.pending, 'Timeout alone never confirms the command');
        assert.equal(result.limiter.loadCurrentA, 12, 'Capacity remains a separate fresh calculation');
      } else if (mode.startsWith('restart-newer')) {
        assert.equal(result.pending, null);
        assert.equal(result.manualCurrentA, mode === 'restart-newer-current' ? 8 : 12,
          'A newer external instruction wins over the pending write after restart');
      } else {
        assert.equal(result.pending, null);
        assert.equal(result.manualCurrentA ?? null, null, 'A verified application write is not an external ceiling');
        assert.equal(result.lastCurrentAtSource, NOW + 1000, 'Keep the actual native clock');
        assert.equal(result.lastCurrentInstructionAt, NOW + 1900, 'Keep the original notification clock too');
        if (mode.startsWith('newer-')) {
          f.setNow(NOW + 5000);
          f.delta('current_limit', { value: mode === 'newer-current' ? 8 : 12, source: 'rpc' });
          await f.adapter.refresh();
          result = await controller.update(input());
          assert.equal(result.manualCurrentA, mode === 'newer-current' ? 8 : 12, 'A later native instruction retains priority');
        }
      }
      assert.equal(f.writes.filter(row => row.method === 'Number.Set').length, 1, 'Never repeat the original command');
      assert.equal(f.writes.some(row => row.method === 'Boolean.Set'), false, 'Current recovery does not grant Start permission');
    });
});

test('Shelly confirms whole-second setting clocks only with post-acknowledgement correlated readback', async t => {
  for (const mode of ['rounded', 'takeover', 'older-second', 'uncorrelated', 'restart', 'newer-stop']) await t.test(mode, async t => {
    const f = fixture(t);
    if (mode === 'takeover') f.schedules.jobs = [nativeChargingJob()];
    await f.ready(); f.setNow(NOW + 2029);
    let saved;
    const options = { adapter: f.adapter, clock: f.now, canControl: () => true,
      saveState: value => { saved = structuredClone(value); } };
    let controller = createShellyController(options); t.after(() => controller.close());
    const rpc = f.adapter.rpc;
    f.adapter.rpc = async (...args) => {
      const result = await rpc(...args);
      if (args[0] === 'Boolean.Set') {
        f.setSourceTime('start_charging', Math.floor(f.now() / 1000) * 1000 - (mode === 'older-second' ? 1000 : 0));
        f.setNow(f.now() + 205);
        if (mode === 'restart' || mode === 'newer-stop') controller.invalidate();
      }
      return result;
    };
    if (mode === 'uncorrelated') {
      const snapshot = f.adapter.snapshot;
      f.adapter.snapshot = () => {
        const value = snapshot(); delete value.fields.start_charging.readback; return value;
      };
    }
    const plan = { periods: [{ startAt: NOW + 3600_000, endAt: null }] };
    let result = await controller.update({ enabled: true, plan,
      ...(mode === 'takeover' ? { takeover: controller.status().takeover.token } : {}) });
    if (mode === 'restart' || mode === 'newer-stop') {
      assert.equal(saved.pending.stage, 'accepted');
      await controller.close(); controller = createShellyController({ ...options, initialState: saved });
      f.setNow(NOW + 3000);
      if (mode === 'newer-stop') f.notify('start_charging', false);
      result = await controller.update({ enabled: true, plan });
    }
    if (['rounded', 'takeover', 'restart'].includes(mode)) {
      assert.equal(result.pending, null);
      assert.equal(result.manual, null);
      assert.equal(result.reason, 'economic-wait');
      assert.equal(result.lastStartAt, NOW + 2000, 'Keep the original source clock');
      if (mode === 'takeover') {
        assert.equal(result.takeover.state, 'confirmed');
        assert.equal(f.schedules.jobs[0].enable, false);
      }
    } else {
      assert.equal(result.reason, 'evse-command-unconfirmed');
      assert.ok(result.pending, 'Old or uncorrelated observations cannot confirm the command');
      if (mode === 'newer-stop') assert.equal(result.manual.kind, 'stop');
    }
    assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 1);
    if (mode === 'rounded') {
      f.setNow(NOW + 3600_029);
      const started = await controller.update({ enabled: true, plan: { periods: [{ startAt: f.now(), endAt: null }] } });
      assert.equal(f.fields.start_charging, true);
      assert.equal(started.pending, null);
      assert.equal(started.lastStartAt, NOW + 3600_000);
      assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 2);
    }
  });
});

test('Shelly takeover reports rejected or unconfirmed schedule removal and never starts charging', async t => {
  for (const mode of ['rejected', 'unchanged', 'new-schedule']) {
    const f = fixture(t); f.fields.start_charging = false; f.fields.work_state = 'charger_pause'; f.schedules.jobs = [nativeChargingJob()];
    await f.ready();
    const publish = f.client.publish;
    f.client.publish = (topic, payload, options, callback) => {
      const frame = JSON.parse(payload);
      if (frame.method !== 'Schedule.Update') return publish(topic, payload, options, callback);
      f.writes.push({ ...frame, topic, options });
      if (mode === 'new-schedule') { f.schedules.jobs[0].enable = false; f.schedules.jobs.push(nativeChargingJob(2)); f.schedules.rev += 2; }
      callback?.();
      queueMicrotask(() => f.client.emit('message', `${frame.src}/rpc`, Buffer.from(JSON.stringify({ id: frame.id,
        src: 'synthetic-evse', dst: frame.src, ...(mode === 'rejected' ? { error: { code: -1 } } : { result: { rev: 2 } }) })), {}));
    };
    const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true }); t.after(() => controller.close());
    await controller.update({ enabled: false });
    const result = await controller.update({ enabled: true, takeover: controller.status().takeover.token,
      plan: { periods: [{ startAt: NOW, endAt: null }] } });
    assert.equal(result.takeover.state, 'blocked');
    assert.equal(result.takeover.reason, mode === 'rejected' ? 'evse-rpc-rejected' : 'evse-native-schedule-unconfirmed');
    assert.equal(f.fields.start_charging, false);
    assert.equal(f.writes.some(row => row.method === 'Boolean.Set'), false);
    await controller.update({ enabled: true });
    assert.equal(f.writes.filter(row => row.method === 'Schedule.Update').length, 1, 'ordinary polling never retries a takeover');
  }
});

test('an unconfirmed Shelly timer removal never becomes native Charge now after restart', async t => {
  const f = fixture(t); await f.ready(); f.setNow(NOW + 1000);
  let saved;
  const options = { adapter: f.adapter, clock: f.now, canControl: () => true, saveState: value => { saved = structuredClone(value); } };
  let controller = createShellyController(options); t.after(() => controller.close());
  const plan = { periods: [{ startAt: NOW + 3600_000, endAt: null }] };
  await controller.update({ enabled: true, plan });
  assert.equal(f.fields.start_charging, false); assert.equal(controller.status().ownedPause, true);
  f.schedules.jobs = [nativeChargingJob()]; f.schedules.rev++;
  await controller.update({ enabled: true, plan });
  assert.equal(controller.status().manual.kind, 'schedule');
  const publish = f.client.publish, beforeSchedules = structuredClone(f.schedules);
  let wrongReadback = false;
  f.client.publish = (topic, payload, options, callback) => {
    const frame = JSON.parse(payload);
    if (frame.method === 'Schedule.Update') wrongReadback = true;
    else if (frame.method === 'Schedule.List' && wrongReadback) {
      wrongReadback = false; callback?.();
      queueMicrotask(() => f.client.emit('message', `${frame.src}/rpc`, Buffer.from(JSON.stringify({ id: frame.id,
        src: 'synthetic-evse', dst: frame.src, result: beforeSchedules })), {}));
      return;
    }
    return publish(topic, payload, options, callback);
  };
  const result = await controller.update({ enabled: true, takeover: controller.status().takeover.token, plan });
  assert.equal(result.takeover.state, 'blocked');
  assert.equal(f.schedules.jobs[0].enable, false, 'the native change happened despite unusable confirmation');
  await controller.close(); controller = createShellyController({ ...options, initialState: saved });
  f.setNow(f.now() + f.adapter.config.dwellMs);
  await controller.update({ enabled: true, plan });
  assert.equal(controller.status().manual.kind, 'takeover-unconfirmed');
  assert.equal(controller.status().reason, 'evse-native-schedule-unconfirmed');
  assert.equal(f.fields.start_charging, false);
  assert.equal(f.writes.filter(row => row.method === 'Schedule.Update').length, 1);
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set' && row.params.value).length, 0);
  const retry = await controller.update({ enabled: true, takeover: controller.status().takeover.token, plan });
  assert.equal(retry.takeover.state, 'confirmed'); assert.equal(retry.manual, null);
  assert.equal(f.fields.start_charging, false);
});

test('Shelly takeover cannot relax a native current ceiling, vehicle restriction or native fault', async t => {
  for (const mode of ['current', 'vehicle', 'fault', 'authority']) {
    const f = fixture(t); f.fields.start_charging = false; f.fields.work_state = 'charger_pause'; f.fields.current_limit = 8; await f.ready();
    let allowed = true;
    const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => allowed }); t.after(() => controller.close());
    await controller.update({ enabled: true }); f.setNow(NOW + 1000); const { token } = controller.status().takeover;
    if (mode === 'fault') f.serviceStatus.errors = ['overtemperature'];
    if (mode === 'authority') { allowed = false; f.setAuthority(false); }
    const result = await controller.update({ enabled: true, takeover: token, plan: { periods: [{ startAt: NOW, endAt: null }] },
      allocation: mode === 'vehicle' ? { notBefore: NOW + 3600_000 } : {} });
    assert.equal(result.takeover.state, ['fault', 'authority'].includes(mode) ? 'blocked' : 'confirmed');
    assert.equal(f.fields.current_limit, 8);
    assert.equal(f.writes.some(row => row.method === 'Number.Set' || row.method === 'Service.SetConfig'), false);
    assert.equal(f.fields.start_charging, mode === 'current');
  }
});

test('native Shelly current reduction during persisted automatic intent revokes an older increase', async t => {
  const f = fixture(t, { limiterEnabled: true }); await f.ready(); advanceCommandClock(f);
  let edited = false;
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    saveState: state => {
      if (!edited && state.pending?.role === 'current_limit' && state.pending.stage === 'proposed') {
        edited = true; f.setNow(f.now() + 1000); f.fields.current_limit = 8; f.notify('current_limit', 8);
      }
    } });
  t.after(() => controller.close());
  await controller.update({ enabled: false });
  assert.equal(f.writes.some(row => row.method === 'Number.Set'), false);
  const view = await controller.update({ enabled: true, plan: { periods: [{ startAt: NOW, endAt: null }] } });
  assert.equal(view.manualCurrentA, 8); assert.equal(f.fields.current_limit, 8);
  assert.equal(f.writes.some(row => row.method === 'Number.Set'), false);
});

test('an enabled Shelly limiter with unavailable current capability withholds scheduling commands', async t => {
  const f = fixture(t, { limiterEnabled: true }); f.service.auto_balance.enable = true; await f.ready();
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
  t.after(() => controller.close());
  const view = await controller.update({ enabled: true, plan: { periods: [{ startAt: NOW + 3600_000, endAt: null }] } });
  assert.equal(view.phase, 'unavailable'); assert.equal(view.reason, 'evse-current-control-unavailable');
  assert.equal(f.writes.some(row => row.method.endsWith('.Set')), false);
});

test('a definitely unsent Shelly command recovers after authority returns without sticky dispatch uncertainty', async t => {
  const f = fixture(t); await f.ready(); advanceCommandClock(f);
  let revoked = false;
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    saveState: state => {
      if (!revoked && state.pending?.stage === 'dispatched') { revoked = true; f.setAuthority(false); }
    } });
  t.after(() => controller.close());
  const input = { enabled: true, plan: { periods: [{ startAt: NOW + 3600_000, endAt: null }] } };
  let view = await controller.update(input);
  assert.equal(view.pending.stage, 'proposed');
  assert.equal(f.writes.some(row => row.method.endsWith('.Set')), false);
  f.setAuthority(true);
  view = await controller.update(input);
  assert.equal(view.pending, null); assert.equal(view.ownedPause, true);
  assert.equal(f.fields.start_charging, false);
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 1);
});

test('a new automatic Shelly session replaces charging schedules and a later pause survives restart', async t => {
  const f = fixture(t); f.fields.start_charging = false; f.fields.work_state = 'charger_pause';
  f.schedules.jobs = [nativeChargingJob()]; await f.ready();
  let saved;
  const options = { adapter: f.adapter, clock: f.now, canControl: () => true, saveState: value => { saved = structuredClone(value); } };
  let controller = createShellyController(options); t.after(() => controller.close());
  const future = { periods: [{ startAt: NOW + 3600_000, endAt: null }] };
  const first = await controller.update({ enabled: true, plan: future });
  assert.equal(first.manual, null); assert.equal(f.schedules.jobs[0].enable, false);
  assert.equal(f.fields.start_charging, false);
  assert.equal(f.writes.filter(row => row.method === 'Schedule.Update').length, 1);
  f.setNow(NOW + 3600_000); await controller.update({ enabled: true, plan: future });
  assert.equal(f.fields.start_charging, true);
  f.setNow(f.now() + 1000); f.fields.start_charging = false;
  const stopped = await controller.update({ enabled: true, plan: future });
  assert.equal(stopped.manual.kind, 'stop');
  await controller.close(); controller = createShellyController({ ...options, initialState: saved });
  const restarted = await controller.update({ enabled: true, plan: future });
  assert.equal(restarted.manual.kind, 'stop'); assert.equal(f.fields.start_charging, false);
  f.setNow(f.now() + 1000); f.fields.work_state = 'charger_free'; await controller.update({ enabled: true, plan: future });
  f.setNow(f.now() + 1000); f.fields.work_state = 'charger_pause';
  f.schedules.jobs[0].enable = true; f.schedules.rev++;
  const replugged = await controller.update({ enabled: true, plan: future });
  assert.equal(replugged.manual, null); assert.equal(f.schedules.jobs[0].enable, false);
  assert.equal(f.fields.start_charging, true);
});


test('partial permission notifications preserve event and native clocks plus omitted source', async t => {
  const f = fixture(t, { limiterEnabled: false });
  f.sources.set('start_charging', 'rpc'); await f.ready();
  const original = structuredClone(f.adapter.snapshot().fields.start_charging);
  f.setNow(NOW + 125); f.delta('start_charging', { value: false, source: 'sys' });
  f.setNow(NOW + 250); f.delta('start_charging', { value: true });
  const observed = f.adapter.snapshot();
  assert.equal(observed.fields.start_charging.measuredAt, original.measuredAt, 'A notification cannot invent last_update_ts');
  assert.equal(observed.controlReady, false, 'Await correlated native readback before another command');
  assert.deepEqual(observed.permissionEvents.map(event => [event.value, event.commandSource, event.eventAt, event.valueUpdatedAt]),
    [[false, 'sys', NOW + 125, null], [true, 'sys', NOW + 250, null]]);
  await f.adapter.refresh({ force: true });
  assert.equal(f.adapter.snapshot().fields.start_charging.measuredAt, NOW, 'Keep the device whole-second clock');
  assert.equal(f.adapter.snapshot().fields.start_charging.commandSource, 'sys');
  assert.equal(f.adapter.snapshot().controlReady, true);
});

test('source-only and full-status deltas never refresh held values or phase measurements', async t => {
  const f = fixture(t); f.sources.set('start_charging', 'rpc'); await f.ready();
  const before = f.adapter.snapshot().fields;
  f.setNow(NOW + 1000); f.delta('start_charging', { source: 'sys' });
  f.delta('phase_info', { source: 'sys' });
  f.setNow(NOW + 1100); f.delta('phase_info', { value: { total_power: 0 } }, { apply: false });
  assert.equal(f.adapter.snapshot().fields.start_charging.measuredAt, before.start_charging.measuredAt);
  assert.equal(f.adapter.snapshot().fields.phase_info.measuredAt, before.phase_info.measuredAt);
  assert.equal(f.adapter.readings().ev2_active_power.available, false, 'An incomplete object does not retain usable phase evidence');
  assert.equal(f.adapter.snapshot().permissionEvents.length, 1);
  f.setNow(NOW + 2000); f.delta('start_charging', { value: true, source: 'sys' }, { method: 'NotifyFullStatus' });
  assert.equal(f.adapter.snapshot().permissionEvents.length, 1, 'A held full status is not another instruction');
  f.setNow(NOW + 3000); f.delta('start_charging', { source: null });
  assert.equal(f.adapter.snapshot().permissionEvents.at(-1).commandSource, null, 'Explicit null removes origin');
});

test('an external RPC false-to-true notification pair between reconciles keeps native authority across restart', async t => {
  const f = fixture(t, { limiterEnabled: false }); f.sources.set('start_charging', 'rpc'); await f.ready();
  let saved;
  const attach = () => createShellyController({ adapter: f.adapter, initialState: saved, clock: f.now,
    saveState: value => { saved = structuredClone(value); }, canControl: () => true });
  let controller = attach(); t.after(() => controller.close());
  const plan = { id: 'notification-plan', startAt: NOW, deadlineAt: NOW + 3600_000,
    periods: [{ startAt: NOW, endAt: null }], feasible: true };
  await controller.update({ enabled: true, plan });
  f.setNow(NOW + 125); f.delta('start_charging', { value: false, source: 'rpc' });
  f.setNow(NOW + 250); f.delta('start_charging', { value: true });
  await controller.close(); controller = attach();
  const result = await controller.update({ enabled: true, plan });
  assert.equal(result.manual?.kind, 'enable');
  assert.equal(result.manual.origin, 'external-command');
  assert.equal(result.manual.detectedAt, NOW + 250);
  assert.equal(result.ownedPause, false);
  assert.equal(f.adapter.snapshot().permissionEvents.length, 0, 'Remove events only after the controller saves its cursor');
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 0);
});

for (const boundary of ['retained', 'old', 'future'])
test(`a ${boundary} permission delta cannot establish an instruction`, async t => {
  const f = fixture(t); await f.ready();
  f.setNow(NOW + 1000);
  f.delta('start_charging', { value: false, source: 'sys' }, { apply: false,
    retained: boundary === 'retained', eventAt: boundary === 'old' ? NOW - 1000 : boundary === 'future' ? NOW + 2000 : f.now() });
  assert.equal(f.adapter.snapshot().permissionEvents?.length ?? 0, 0);
  assert.equal(f.adapter.snapshot().fields.start_charging.value, true);
});


test('partial physical disconnect and reconnect preserve both boundaries between polls', async t => {
  const f = fixture(t); await f.ready();
  const old = f.adapter.snapshot().session;
  f.setNow(NOW + 125); f.delta('work_state', { value: 'charger_free' });
  assert.equal(f.adapter.snapshot().session.connected, false);
  assert.equal(f.adapter.snapshot().session.lastDisconnectedAt, NOW + 125);
  f.setNow(NOW + 250); f.delta('work_state', { value: 'charger_charging' });
  const current = f.adapter.snapshot();
  assert.notEqual(current.session.sessionId, old.sessionId);
  assert.equal(current.session.connectedAt, NOW + 250);
  assert.equal(current.session.lastDisconnectedAt, NOW + 125);
  assert.equal(current.session.boundaryClock, 'notification-event');
  assert.equal(current.fields.work_state.measuredAt, NOW, 'The native field clock was not replaced by notification time');
  assert.equal(current.controlReady, false);
  await f.adapter.refresh({ force: true });
  assert.equal(f.adapter.snapshot().session.sessionId, current.session.sessionId);
  f.client.emit('offline'); f.client.emit('connect');
  f.client.emit('message', 'test/evse/online', Buffer.from('true'), {}); await f.adapter.refresh();
  f.delta('work_state', { value: 'charger_free' }, { eventAt: NOW + 125, apply: false });
  assert.equal(f.adapter.snapshot().session.sessionId, current.session.sessionId, 'An old event cannot create a new disconnect after reconnect');
});

test('permission queue overflow fences control without discarding unconsumed events', async t => {
  const f = fixture(t); await f.ready();
  for (let i = 1; i <= 65; i++) {
    f.setNow(NOW + i); f.delta('start_charging', { value: i % 2 === 0, source: 'sys' });
  }
  assert.equal(f.adapter.snapshot().permissionEvents.length, 64);
  assert.equal(f.adapter.snapshot().permissionOverflow, true);
  await f.adapter.refresh({ force: true });
  assert.equal(f.adapter.snapshot().controlReady, false);
  assert.equal(f.adapter.snapshot().error, 'evse-permission-event-overflow');
  await assert.rejects(f.adapter.rpc('Boolean.Set', { owner: 'service:0', role: 'start_charging', value: true }, { mutation: true }), /evse-control-unavailable/);
});

test('permission changes on an unplugged charger cannot block control of the next connection', async t => {
  const f = fixture(t, { limiterEnabled: false }); f.fields.work_state = 'charger_free'; f.fields.start_charging = false;
  await f.ready();
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
  t.after(() => controller.close());
  for (let i = 1; i <= 70; i++) {
    f.setNow(NOW + i * 1000); f.delta('start_charging', { value: i % 2 === 1, source: 'sys' });
    if (i % 35 === 0) await controller.update({ enabled: true });
  }
  assert.equal(f.adapter.snapshot().permissionEvents.length, 0, 'An ended connection has no instruction left to order');
  // Even a full record from one long gap ends with that gap.
  for (let i = 71; i <= 140; i++) {
    f.setNow(NOW + i * 1000); f.delta('start_charging', { value: i % 2 === 1, source: 'sys' });
  }
  assert.equal(f.adapter.snapshot().permissionOverflow, true);
  await controller.update({ enabled: true });
  assert.equal(f.adapter.snapshot().permissionOverflow, false);
  f.setNow(NOW + 141000); f.delta('work_state', { value: 'charger_insert' }); await f.adapter.refresh({ force: true });
  const { connectedAt } = f.adapter.snapshot().session;
  const result = await controller.update({ enabled: false, chargeNow: { connectedAt, requestedAt: NOW + 141000 } });
  assert.equal(result.error ?? null, null); assert.equal(f.fields.start_charging, true);
});

test('notifications lost while discovery fails end with a new subscription instead of blocking the charger', async t => {
  const f = fixture(t, { limiterEnabled: false }), publish = f.client.publish;
  let failing = true;
  f.client.publish = (topic, payload, options, cb) => {
    const frame = JSON.parse(payload);
    if (!failing || frame.method !== 'Service.GetConfig') return publish(topic, payload, options, cb);
    cb?.(); queueMicrotask(() => f.client.emit('message', `${frame.src}/rpc`,
      Buffer.from(JSON.stringify({ id: frame.id, src: 'synthetic-evse', dst: frame.src, error: { code: -109, message: 'synthetic' } })), {}));
  };
  await f.ready();
  assert.equal(f.adapter.snapshot().controlReady, false);
  for (let i = 1; i <= 140; i++) { f.setNow(NOW + i * 1000); f.delta('phase_info', { value: f.fields.phase_info }); }
  assert.equal(f.adapter.snapshot().error, 'evse-event-overflow');
  failing = false;
  await f.adapter.refresh({ force: true });
  f.client.emit('message', 'test/evse/online', Buffer.from('true'), { retain: true });
  await f.adapter.refresh({ force: true });
  assert.equal(f.adapter.snapshot().error, null);
  assert.equal(f.adapter.snapshot().controlReady, true);
});

test('failed controller cursor persistence cannot consume native permission events or issue a command', async t => {
  const f = fixture(t, { limiterEnabled: false }); await f.ready();
  let failing = false, saved;
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    saveState: value => { if (failing) throw Error('synthetic-cursor-failure'); saved = structuredClone(value); } });
  t.after(() => controller.close());
  await controller.update({ enabled: false });
  f.setNow(NOW + 1000); f.delta('start_charging', { value: false, source: 'rpc' });
  failing = true;
  await assert.rejects(controller.update({ enabled: false }), /synthetic-cursor-failure/);
  assert.equal(f.adapter.snapshot().permissionEvents.length, 1);
  assert.equal(saved.permissionEventCursor, undefined);
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 0);
});


for (const source of ['sys', 'rpc'])
test(`a partial same-value ${source} origin preserves the correct native instruction semantics`, async t => {
  const f = fixture(t, { limiterEnabled: false }); f.fields.start_charging = false;
  f.sources.set('start_charging', source === 'sys' ? 'rpc' : 'sys'); await f.ready();
  const state = { version: 1, association: f.adapter.association, sessionId: f.adapter.snapshot().session.sessionId,
    phase: 'waiting', manual: null, ownedPause: true, pending: null, lastStart: false, lastStartAt: NOW };
  const controller = createShellyController({ adapter: f.adapter, initialState: state, clock: f.now, canControl: () => true });
  t.after(() => controller.close());
  f.setNow(NOW + 125); f.delta('start_charging', { source });
  const result = await controller.update({ enabled: false });
  assert.equal(result.manual?.kind ?? null, source === 'sys' ? null : 'stop');
  if (source === 'rpc') {
    assert.equal(result.manual.detectedAt, NOW + 125);
    assert.equal(result.manual.origin, 'external-command');
    assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 0);
  }
});

test('an unknown live baseline cannot turn a full-status replay into a new instruction or connection', async t => {
  const f = fixture(t); f.sources.set('start_charging', 'rpc'); await f.ready();
  const before = f.adapter.snapshot();
  f.client.emit('offline'); f.client.emit('connect');
  f.setNow(NOW + 1000);
  f.delta('start_charging', { value: true, source: 'rpc' }, { method: 'NotifyFullStatus', apply: false });
  f.delta('work_state', { value: 'charger_charging' }, { method: 'NotifyFullStatus', apply: false });
  f.setNow(NOW + 1001); f.delta('start_charging', { source: 'rpc' }, { apply: false });
  f.client.emit('message', 'test/evse/online', Buffer.from('true'), {}); await f.adapter.refresh({ force: true });
  assert.equal(f.adapter.snapshot().permissionEvents.length, 0);
  assert.equal(f.adapter.snapshot().session.sessionId, before.session.sessionId);
});

test('a delayed pre-notification read cannot overwrite a changed permission with the same native second', async t => {
  const f = fixture(t); await f.ready();
  const publish = f.client.publish; let held;
  f.client.publish = (topic, payload, options, done) => {
    const frame = JSON.parse(payload);
    if (!held && frame.method === 'Boolean.GetStatus') { held = frame; done?.(); return; }
    publish(topic, payload, options, done);
  };
  f.setNow(NOW + 100);
  const reading = f.adapter.rpc('Boolean.GetStatus', { owner: 'service:0', role: 'start_charging' }, { statusReadback: true });
  await new Promise(resolve => setImmediate(resolve));
  f.setNow(NOW + 250); f.delta('start_charging', { value: false, source: 'rpc' });
  f.client.emit('message', `${held.src}/rpc`, Buffer.from(JSON.stringify({ id: held.id, src: 'synthetic-evse', dst: held.src,
    result: { value: true, source: 'rpc', last_update_ts: NOW / 1000 } })), {});
  await reading;
  assert.equal(f.adapter.snapshot().controlReady, false, 'A query requested before the event cannot settle it');
  f.client.publish = publish; await f.adapter.refresh({ force: true });
  assert.equal(f.adapter.snapshot().fields.start_charging.value, false);
  assert.equal(f.adapter.snapshot().fields.start_charging.measuredAt, NOW);
  assert.equal(f.adapter.snapshot().controlReady, true);
});

for (const scenario of ['confirmed Stop', 'confirmed Start', 'missing ACK', 'different boot', 'later Stop', 'opposite value'])
test(`late coarse RPC provenance after completion: ${scenario}`, async t => {
  const f = fixture(t, { limiterEnabled: false }), ownValue = scenario === 'confirmed Start';
  f.fields.start_charging = !ownValue; await f.ready();
  const session = f.adapter.snapshot().session;
  let saved;
  const saveState = value => { saved = structuredClone(value); };
  let c = createShellyController({ adapter: f.adapter, initialState: { version: 1, association: f.adapter.association,
    sessionId: session.sessionId, phase: 'released', manual: null, ownedPause: false, pending: null,
    lastStart: !ownValue, lastStartAt: NOW }, saveState, clock: f.now, canControl: () => true });
  t.after(() => c.close());
  const publish = f.client.publish;
  f.client.publish = (topic, payload, options, done) => {
    const frame = JSON.parse(payload); publish(topic, payload, options, done);
    if (frame.method === 'Boolean.Set') f.setSourceTime('start_charging', NOW + 1000);
  };
  f.setNow(NOW + 1321);
  const input = { enabled: true, plan: { id: 'late-confirmed-stop', deadlineAt: NOW + 7200000,
    periods: [{ startAt: ownValue ? NOW : NOW + 3600000, endAt: null }] } };
  await c.update(input);
  assert.equal(c.status().pending, null); assert.equal(c.status().manual, null);
  assert.equal(c.status().permissionCommand.value, ownValue);
  if (scenario === 'missing ACK' || scenario === 'different boot') {
    await c.close();
    if (scenario === 'missing ACK') delete saved.permissionCommand;
    else saved.permissionCommand.bootEpoch = '12345678-1234-1234-1234-123456789abc';
    c = createShellyController({ adapter: f.adapter, initialState: saved, saveState, clock: f.now, canControl: () => true });
  }
  f.setNow(NOW + 2121);
  const value = scenario === 'opposite value' ? !ownValue : ownValue, eventAt = NOW + (scenario === 'later Stop' ? 2000 : 1000);
  f.sources.set('start_charging', 'rpc'); f.fields.start_charging = value; f.setSourceTime('start_charging', eventAt);
  f.delta('start_charging', { value, source: 'rpc' }, { eventAt, apply: false });
  await f.adapter.refresh({ force: true }); await c.update(input);
  if (scenario === 'confirmed Stop' || scenario === 'confirmed Start') {
    assert.equal(c.status().manual, null, 'late provenance uses the retained ACK and fresh post-event readback');
    assert.equal(c.status().ownedPause, !ownValue);
  } else assert.equal(c.status().manual?.kind, value ? 'enable' : 'stop', 'unmatched evidence retains independent priority');
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 1);
});
for (const scenario of ['own Start', 'own Stop', 'external Stop', 'rejected recovery'])
test(`post-ACK confirmation waits for a query after the late notification: ${scenario}`, async t => {
  const f = fixture(t, { limiterEnabled: false });
  f.fields.start_charging = scenario === 'own Stop';
  f.sources.set('start_charging', 'rpc'); await f.ready();
  let saved;
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    saveState: value => { saved = structuredClone(value); } }); t.after(() => controller.close());
  await controller.update({ enabled: false });
  const publish = f.client.publish; let sent = false, reads = 0, fenced = false;
  f.setNow(NOW + 1321);
  f.client.publish = (topic, payload, options, done) => {
    const frame = JSON.parse(payload);
    if (frame.method === 'Boolean.Set') {
      sent = true; publish(topic, payload, options, done);
      f.setSourceTime('start_charging', NOW + 1000);
      f.setNow(NOW + 1347); return;
    }
    if (sent && frame.method === 'Shelly.GetComponents' && frame.params.keys.includes('boolean:201')) {
      reads++;
      if (reads === 1) {
        f.writes.push({ ...frame, topic, options }); done?.();
        queueMicrotask(() => {
          const ownValue = scenario !== 'own Stop';
          f.setNow(NOW + 2121);
          f.delta('start_charging', { value: ownValue }, { eventAt: NOW + 1340, apply: false });
          if (scenario === 'external Stop') {
            f.setNow(NOW + 2200); f.delta('start_charging', { value: false, source: 'rpc' });
          }
          f.setNow(NOW + 2299);
          f.client.emit('message', `${frame.src}/rpc`, Buffer.from(JSON.stringify({ id: frame.id,
            src: 'synthetic-evse', dst: frame.src,
            result: f.componentReply(frame, { start_charging: { value: ownValue, source: 'rpc', last_update_ts: (NOW + 1000) / 1000 } }) })), {});
          fenced = !f.adapter.snapshot().controlReady;
          assert.equal(f.adapter.snapshot().fields.start_charging.value, !ownValue,
            'The pre-event query must not confirm even our own accepted command');
        });
        return;
      }
      if (scenario === 'rejected recovery') {
        f.writes.push({ ...frame, topic, options }); done?.();
        queueMicrotask(() => f.client.emit('message', `${frame.src}/rpc`, Buffer.from(JSON.stringify({ id: frame.id,
          src: 'synthetic-evse', dst: frame.src, error: { code: -1, message: 'synthetic read failure' } })), {}));
        return;
      }
    }
    publish(topic, payload, options, done);
  };
  const result = await controller.update({ enabled: true, takeover: controller.status().takeover.token,
    plan: { id: 'late-notification', deadlineAt: NOW + 7200_000,
      periods: [{ startAt: scenario === 'own Stop' ? NOW + 3600_000 : NOW, endAt: null }] } });
  assert.equal(fenced, true);
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 1, 'Never replay the mutation');
  if (scenario === 'external Stop') {
    assert.equal(result.manual?.kind, 'stop'); assert.equal(f.fields.start_charging, false);
  } else if (scenario === 'rejected recovery') {
    assert.equal(saved.pending?.stage, 'accepted'); assert.equal(result.reason, 'evse-command-unconfirmed');
    assert.equal(f.adapter.snapshot().controlReady, false);
  } else {
    assert.equal(saved.pending, null, 'The already accepted command is confirmed by a later correlated query');
    assert.equal(result.manual, null); assert.equal(result.takeover.state, 'confirmed');
    assert.equal(f.adapter.snapshot().controlReady, true);
    assert.equal(f.adapter.snapshot().fields.start_charging.measuredAt, NOW + 1000);
    assert.ok(f.adapter.snapshot().fields.start_charging.readback.requestedAt >= NOW + 2121);
  }
  assert.ok(reads >= 2 && reads <= 4, 'Recovery has a bounded number of read-only queries');
});

test('a witnessed false-to-true pair revokes a prepared automatic takeover even when native scalars are unchanged', async t => {
  const f = fixture(t, { limiterEnabled: false }); f.sources.set('start_charging', 'sys'); await f.ready();
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true }); t.after(() => controller.close());
  await controller.update({ enabled: false });
  const token = controller.status().takeover.token;
  f.setNow(NOW + 125); f.delta('start_charging', { value: false });
  f.setNow(NOW + 250); f.delta('start_charging', { value: true });
  await f.adapter.refresh({ force: true });
  assert.notEqual(controller.status().takeover.token, token);
  const result = await controller.update({ enabled: true, takeover: token });
  assert.equal(result.takeover.state, 'blocked');
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 0);
});

for (const transition of ['connected work', 'disconnect', 'replug'])
test(`confirmed permission remains distinct from pending ${transition} readback`, async t => {
  const f = fixture(t, { limiterEnabled: false }); f.fields.start_charging = false;
  f.sources.set('start_charging', 'rpc'); await f.ready();
  let saved;
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    saveState: value => { saved = structuredClone(value); } }); t.after(() => controller.close());
  await controller.update({ enabled: false });
  const refresh = f.adapter.refresh; let events = 0; const readiness = [];
  f.adapter.refresh = async options => {
    await refresh(options);
    if (!f.writes.some(row => row.method === 'Boolean.Set') || events >= 2) return;
    f.setNow(f.now() + 1);
    if (transition === 'connected work') f.delta('work_state', { value: events ? 'charger_charging' : 'charger_wait' });
    else {
      f.delta('work_state', { value: 'charger_free' });
      if (transition === 'replug') { f.setNow(f.now() + 1); f.delta('work_state', { value: 'charger_charging' }); }
    }
    readiness.push(f.adapter.snapshot().controlReady);
    events++;
  };
  f.setNow(NOW + 1000);
  const result = await controller.update({ enabled: true, takeover: controller.status().takeover.token,
    plan: { id: 'synthetic-work-overlap', deadlineAt: NOW + 7200_000, periods: [{ startAt: NOW, endAt: null }] } });
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 1);
  assert.equal(f.adapter.snapshot().fields.start_charging.value, true, 'Permission has a correlated native readback');
  if (transition === 'connected work') {
    assert.equal(saved.pending, null, 'An unrelated connected-state query cannot erase permission confirmation');
    assert.equal(result.takeover.state, 'confirmed');
    assert.equal(result.manual, null);
    assert.ok(readiness.length > 0 && readiness.every(value => value === false),
      'Pending work readback still fences subsequent mutation until the queued query settles');
  } else {
    assert.equal(result.takeover.state, 'blocked');
    assert.equal(saved.pending?.stage, 'accepted', 'A changed physical session cannot confirm the old scoped command');
  }
});

for (const outcome of ['connected work', 'external Stop', 'external current', 'source-only current', 'native schedule', 'fault'])
test(`automatic takeover waits for final work readback: ${outcome}`, async t => {
  const f = fixture(t, { limiterEnabled: false }); f.fields.start_charging = false;
  f.sources.set('start_charging', 'rpc'); await f.ready();
  let saved;
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    saveState: value => { saved = structuredClone(value); } }); t.after(() => controller.close());
  await controller.update({ enabled: false });
  const refresh = f.adapter.refresh, publish = f.client.publish;
  let injected = false, hold = false, release, resolved = false;
  f.client.publish = (topic, payload, options, done) => {
    const frame = JSON.parse(payload);
    if (hold && frame.method === 'Shelly.GetComponents' && frame.params.keys.includes('enum:202')) {
      release = () => { hold = false; publish(topic, payload, options, done); }; return;
    }
    publish(topic, payload, options, done);
  };
  f.adapter.refresh = async options => {
    await refresh(options);
    if (injected || !f.writes.some(row => row.method === 'Boolean.Set')) return;
    injected = true; hold = true; f.setNow(f.now() + 1);
    f.delta('work_state', { value: 'charger_wait' });
  };
  f.setNow(NOW + 1000);
  const action = controller.update({ enabled: true, takeover: controller.status().takeover.token,
    plan: { id: 'held-final-work-read', deadlineAt: NOW + 7200_000,
      periods: [{ startAt: NOW, endAt: null }] } }).then(value => { resolved = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  const currentBefore = f.adapter.snapshot().fields.current_limit;
  try {
    assert.equal(saved.pending, null, 'The acknowledged permission already has its own correlated readback');
    assert.equal(f.adapter.snapshot().controlReady, false, 'The held work read still blocks all new writes');
    assert.equal(resolved, false, 'The explicit action must wait for its bounded final readiness query');
    assert.equal(typeof release, 'function');
    f.setNow(f.now() + 1);
    if (outcome === 'external Stop') f.delta('start_charging', { value: false, source: 'rpc' });
    if (outcome === 'external current') f.delta('current_limit', { value: 10, source: 'rpc' });
    if (outcome === 'source-only current') f.delta('current_limit', { source: 'rpc' });
    if (outcome === 'native schedule') { f.schedules.jobs.push(nativeChargingJob()); f.schedules.rev++; }
    if (outcome === 'fault') f.delta('work_state', { value: 'synthetic_fault' });
  } finally { release?.(); }
  const result = await action;
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 1, 'Readback recovery never repeats Start');
  assert.equal(saved.pending, null, 'Later evidence does not rewrite the confirmed command as uncertain');
  if (outcome === 'connected work') {
    assert.equal(result.takeover.state, 'confirmed'); assert.equal(result.manual, null);
    assert.equal(f.adapter.snapshot().controlReady, true);
  } else {
    assert.equal(result.takeover.state, 'blocked');
    if (outcome === 'external Stop') assert.equal(result.manual?.kind, 'stop');
    if (outcome === 'external current') assert.equal(f.fields.current_limit, 10);
    if (outcome === 'source-only current') {
      const currentAfter = f.adapter.snapshot().fields.current_limit;
      assert.equal(currentAfter.value, currentBefore.value);
      assert.equal(currentAfter.measuredAt, currentBefore.measuredAt,
        'A newer native instruction still revokes takeover when the current value and native clock are unchanged');
      assert.equal(currentAfter.commandSource, 'rpc');
    }
  }
});


test('an explicit null source survives a matching readback which omits origin', async t => {
  const f = fixture(t); f.sources.set('start_charging', 'rpc'); await f.ready();
  f.setNow(NOW + 1000); f.delta('start_charging', { source: null }); f.sources.delete('start_charging');
  await f.adapter.refresh({ force: true });
  assert.equal(f.adapter.snapshot().fields.start_charging.commandSource, null);
  assert.equal(f.adapter.snapshot().fields.start_charging.measuredAt, NOW);
  await f.adapter.refresh({ force: true });
  assert.equal(f.adapter.snapshot().fields.start_charging.commandSource, null);
});

for (const value of [null, { total_power: 0 }])
test(`a ${value === null ? 'removed' : 'partial'} phase value becomes unavailable until a complete new native sample`, async t => {
  const f = fixture(t); await f.ready();
  const old = structuredClone(f.adapter.snapshot().fields.phase_info);
  f.setNow(NOW + 1000); f.delta('phase_info', { value }, { apply: false });
  assert.equal(f.adapter.readings().ev2_active_power.available, false);
  assert.equal(f.adapter.normalize().phaseCurrentA.available, false);
  assert.equal(f.adapter.liveCurrents().healthy, false);
  assert.equal(f.adapter.snapshot().fields.phase_info.measuredAt, old.measuredAt);
  await f.adapter.refresh({ force: true });
  assert.equal(f.adapter.readings().ev2_active_power.available, true);
  assert.equal(f.adapter.snapshot().fields.phase_info.measuredAt, NOW + 1000);
});

test('complete held phase readback restores load evidence after invalidation without new physical proof', async t => {
  const f = fixture(t); f.setSourceTime('phase_info', NOW); await f.ready();
  f.setNow(NOW + 1000); f.delta('phase_info', { value: null }, { apply: false });
  assert.equal(f.adapter.liveCurrents().healthy, false);
  await f.adapter.refresh({ force: true });
  assert.equal(f.adapter.liveCurrents().healthy, true);
  assert.equal(f.adapter.readings().ev2_current_l1.available, true);
  const field = f.adapter.snapshot().fields.phase_info;
  assert.equal(field.measuredAt, NOW);
  assert.equal(field.invalidatedAt, NOW + 1000, 'A held reply does not erase the physical observation gap');
  assert.equal(field.readback.receivedAt, NOW + 1000);
});

for (const role of ['work_state', 'current_limit'])
test(`an unresolved same-second ${role} delta survives adapter restart before readback`, async t => {
  const f = fixture(t); f.fields[role] = role === 'work_state' ? 'charger_free' : 6; await f.ready();
  f.setNow(NOW + 250); f.delta(role, { value: role === 'work_state' ? 'charger_charging' : 16 });
  const before = f.adapter.snapshot();
  assert.equal(before.fields[role].measuredAt, NOW);
  f.restartAdapter(); await f.ready();
  const result = f.adapter.snapshot();
  assert.equal(result.fields[role].value, role === 'work_state' ? 'charger_charging' : 16);
  assert.equal(result.controlReady, true);
  assert.equal(result.notificationRevision, before.notificationRevision, 'Restart retains the instruction fence');
  if (role === 'work_state') assert.equal(result.session.sessionId, before.session.sessionId);
});


test('source-only unknown value and removed scalar recover from fresh readback without a new value clock', async t => {
  const f = fixture(t); await f.ready();
  f.client.emit('offline'); f.client.emit('connect'); f.setNow(NOW + 1000);
  f.delta('start_charging', { source: 'sys' });
  f.client.emit('message', 'test/evse/online', Buffer.from('true'), {});
  await f.adapter.refresh({ force: true });
  assert.equal(f.adapter.snapshot().controlReady, true);
  assert.equal(f.adapter.snapshot().fields.start_charging.measuredAt, NOW);
  assert.equal(f.adapter.snapshot().permissionEvents.length, 1);
  assert.equal(f.adapter.snapshot().permissionEvents[0].value, null, 'An unknown baseline supplies no borrowed permission value');
  f.setNow(NOW + 2000); f.delta('start_charging', { value: null }, { apply: false });
  assert.equal(f.adapter.snapshot().controlReady, false);
  await f.adapter.refresh({ force: true });
  assert.equal(f.adapter.snapshot().controlReady, true);
  assert.equal(f.adapter.snapshot().fields.start_charging.measuredAt, NOW);
  assert.equal(f.adapter.snapshot().fields.start_charging.value, true);
});

test('invalidated physical zero cannot confirm an owned pause or restore the higher pilot from a held native cache', async t => {
  const f = fixture(t, { limiterEnabled: false });
  f.fields.current_limit = 6; f.fields.start_charging = false; f.fields.work_state = 'charger_pause';
  f.fields.phase_info.total_power = 0;
  for (const phase of ['phase_a', 'phase_b', 'phase_c']) { f.fields.phase_info[phase].current = 0; f.fields.phase_info[phase].power = 0; }
  await f.ready();
  const scope = f.adapter.snapshot().session;
  const initial = { version: 1, association: f.adapter.association, sessionId: scope.sessionId,
    phase: 'waiting', reason: 'economic-wait', manual: null, ownedPause: true, pending: null, lastStart: false, lastStartAt: NOW,
    execution: { planId: 'synthetic-pause', deadlineAt: NOW + 7200_000, finalStartAt: NOW + 3600_000,
      periods: [{ startAt: NOW + 3600_000, endAt: null }] } };
  const observer = createShellyController({ adapter: f.adapter, initialState: initial, clock: f.now }); t.after(() => observer.close());
  assert.equal(observer.status().pauseConfirmed, true);
  f.setNow(NOW + 1000); f.delta('phase_info', { value: null }, { apply: false });
  assert.equal(observer.status().pauseConfirmed, false, 'A removed meter is unknown, including through direct snapshot consumers');
  f.setSourceTime('phase_info', NOW);
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    initialState: { ...initial, manual: { kind: 'stop', detectedAt: NOW }, currentTest: {
      id: 'synthetic-notification-test', connectedAt: scope.connectedAt, sessionId: scope.sessionId, phase: 'active',
      startedAt: NOW, expiresAt: NOW + 90_000, confirmedAt: NOW, originalCurrentA: 16, appliedCurrentA: 6,
      permissionAt: NOW, restoreCurrentA: null, pending: null } } }); t.after(() => controller.close());
  await controller.update({ enabled: false });
  assert.equal(f.fields.current_limit, 6);
  assert.equal(f.writes.filter(row => row.method === 'Number.Set').length, 0);
  assert.equal(f.adapter.readings().ev2_active_power.available, true, 'A correlated reply confirms current load state');
  assert.equal(observer.status().pauseConfirmed, false, 'That held reply does not restore missing physical proof');
  f.setNow(NOW + 2000); f.setSourceTime('phase_info', NOW + 2000); await controller.update({ enabled: false });
  assert.equal(f.fields.current_limit, 16, 'A new complete physical zero satisfies restoration');
});


test('coarse native value clocks cannot collapse a witnessed disconnect and reconnect', async t => {
  const f = fixture(t); await f.ready();
  const original = f.adapter.snapshot().session.sessionId;
  f.setNow(NOW + 125); f.delta('work_state', { value: 'charger_free', last_update_ts: NOW / 1000 });
  f.setNow(NOW + 250); f.delta('work_state', { value: 'charger_charging', last_update_ts: NOW / 1000 });
  await f.adapter.refresh({ force: true });
  const result = f.adapter.snapshot();
  assert.equal(result.controlReady, true);
  assert.equal(result.session.connected, true);
  assert.notEqual(result.session.sessionId, original);
  assert.equal(result.session.connectedAt, NOW + 250);
  assert.equal(result.session.lastDisconnectedAt, NOW + 125);
  assert.equal(result.session.valueUpdatedAt, NOW);
  assert.equal(result.fields.work_state.measuredAt, NOW);
});

test('a source instruction without a known value remains unresolved after current readback instead of acquiring ownership', async t => {
  const f = fixture(t, { limiterEnabled: false }); await f.ready();
  const sessionId = f.adapter.snapshot().session.sessionId;
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    initialState: { version: 1, association: f.adapter.association, sessionId, phase: 'off', manual: null,
      pending: null, ownedPause: false, lastStart: true, lastStartAt: NOW } }); t.after(() => controller.close());
  f.client.emit('offline'); f.client.emit('connect'); f.setNow(NOW + 1000);
  f.delta('start_charging', { source: 'rpc' });
  f.client.emit('message', 'test/evse/online', Buffer.from('true'), {}); await f.adapter.refresh({ force: true });
  const result = await controller.update({ enabled: false });
  assert.equal(result.manual.kind, 'instruction-unconfirmed');
  assert.equal(result.reason, 'evse-command-unconfirmed');
  assert.equal(result.ownsInstruction, false);
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 0);
});

test('confirmed idle uses one stable fallback setting while headroom keeps changing, including after restart', async t => {
  const f = fixture(t, { limiterEnabled: true });
  f.fields.start_charging = false; f.fields.work_state = 'charger_pause';
  f.fields.phase_info.total_power = 0;
  for (const key of ['phase_a', 'phase_b', 'phase_c']) Object.assign(f.fields.phase_info[key], { current: 0, power: 0 });
  await f.ready(); advanceCommandClock(f);
  let saved;
  const create = initialState => createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    initialState, saveState: value => { saved = structuredClone(value); } });
  let controller = create(); t.after(() => controller.close());
  const update = async allowanceA => {
    f.setNow(f.now() + 5000);
    return controller.update({ enabled: false, allocation: {
      property: reading([25 - allowanceA, 25 - allowanceA, 25 - allowanceA], f.now()), easee: reading([0, 0, 0], f.now()) } });
  };
  for (const allowance of [16, 6, 14, 0, 8]) {
    const status = await update(allowance);
    assert.equal(status.limiter.loadCurrentA, allowance);
    assert.equal(status.limiter.settingMode, 'idle-fallback');
    assert.equal(status.limiter.settingCurrentA, 12);
    assert.equal(f.fields.current_limit, 12);
    assert.equal(f.fields.start_charging, false);
  }
  assert.deepEqual(f.writes.filter(row => row.method.endsWith('.Set')).map(row => [row.method, row.params.value]), [['Number.Set', 12]]);
  controller.close(); controller = create(saved);
  await update(16);
  assert.equal(f.writes.filter(row => row.method.endsWith('.Set')).length, 1);
  f.fields.current_limit = 8; f.setNow(f.now() + 1000); f.notify('current_limit', 8);
  await update(16);
  assert.equal(controller.status().manualCurrentA, 8); assert.equal(f.fields.current_limit, 8);
  assert.equal(controller.status().limiter.settingCurrentA, 8, 'A later external current ceiling remains binding while idle');
});

test('a balancing stop keeps its zero-capacity restriction while idle and confirms a lower allocation before resuming', async t => {
  const f = fixture(t, { limiterEnabled: true }); await f.ready(); advanceCommandClock(f);
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
  t.after(() => controller.close());
  const update = allocationA => controller.update({ enabled: false, allocation: { allocationA } });
  await update(0);
  assert.equal(f.fields.start_charging, false);
  f.fields.work_state = 'charger_pause'; f.fields.phase_info.total_power = 0;
  for (const key of ['phase_a', 'phase_b', 'phase_c']) Object.assign(f.fields.phase_info[key], { current: 0, power: 0 });
  f.setNow(f.now() + 5000); await update(0);
  assert.equal(f.fields.current_limit, 12); assert.equal(controller.status().limiter.pausedByLimiter, true);
  const before = f.writes.length;
  f.setNow(f.now() + 5000); await update(8);
  assert.equal(f.writes.slice(before).some(row => row.method.endsWith('.Set')), false,
    'Headroom returning before the restart dwell does not bounce the idle pilot');
  f.setNow(f.now() + 5000); await update(0);
  assert.equal(f.writes.slice(before).some(row => row.method.endsWith('.Set')), false);
  f.setNow(f.now() + 40_000); await update(8);
  assert.deepEqual(f.writes.slice(before).filter(row => row.method.endsWith('.Set')).map(row => [row.method, row.params.value]),
    [['Number.Set', 8], ['Boolean.Set', true]], 'The live ceiling is read back before Start');
});

test('enabled zero draw retains live allocation instead of selecting idle fallback', async t => {
  const f = fixture(t, { limiterEnabled: true });
  f.fields.work_state = 'charger_wait'; f.fields.phase_info.total_power = 0;
  for (const key of ['phase_a', 'phase_b', 'phase_c']) Object.assign(f.fields.phase_info[key], { current: 0, power: 0 });
  await f.ready(); advanceCommandClock(f);
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
  t.after(() => controller.close());
  await controller.update({ enabled: false, allocation: { allocationA: 8 } });
  assert.equal(f.fields.current_limit, 8);
  assert.equal(controller.status().limiter.settingMode, 'allocated');
  assert.equal(f.fields.start_charging, true);
});

test('current adjustment physical confirmation does not erase accepted permission and schedule', async t => {
  const f = fixture(t, { limiterEnabled: true }); await f.ready(); advanceCommandClock(f);
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
  t.after(() => controller.close());
  const plan = { id: 'current-adjustment-plan', deadlineAt: NOW + 7200_000,
    periods: [{ startAt: NOW, endAt: NOW + 1800_000 }, { startAt: NOW + 3600_000, endAt: null }] };
  await controller.update({ enabled: true, plan, allocation: { allocationA: 12 } });
  assert.equal(controller.status().confirmed, true);
  assert.equal(controller.status().scheduleConfirmed, true);
  const physicalAt = f.adapter.snapshot().fields.phase_info.measuredAt;
  f.setSourceTime('phase_info', physicalAt);
  f.setNow(f.now() + 1000);
  await controller.update({ enabled: true, plan, allocation: { allocationA: 10 } });
  assert.equal(controller.status().currentExecutionStage, 'read-back');
  assert.equal(controller.status().confirmed, true);
  assert.equal(controller.status().scheduleConfirmed, true);
  f.client.emit('offline');
  assert.equal(controller.status().confirmed, false, 'Lost contact still invalidates live confirmation');
});

for (const role of ['current_limit', 'start_charging', 'work_state', 'phase_info'])
  test(`a pending ${role} notification withdraws only its own pause evidence`, async t => {
    const f = fixture(t); f.fields.work_state = 'charger_wait'; f.fields.phase_info.total_power = 0;
    for (const key of ['phase_a', 'phase_b', 'phase_c']) Object.assign(f.fields.phase_info[key], { current: 0, power: 0 });
    await f.ready(); f.setNow(NOW + 1000);
    const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
    t.after(() => controller.close());
    const plan = { id: 'pause', deadlineAt: NOW + 7200_000, periods: [{ startAt: NOW + 1800_000, endAt: null }] };
    await controller.update({ enabled: true, plan });
    assert.equal(controller.status().pauseConfirmed, true);
    const originalPermission = structuredClone(controller.status().snapshot.fields.start_charging);
    f.setNow(NOW + 2000);
    const value = role === 'current_limit' ? 12 : role === 'start_charging' ? true : role === 'work_state'
      ? 'charger_charging' : { ...structuredClone(f.fields.phase_info), total_power: 1.38 };
    f.delta(role, { value });
    if (role === 'phase_info') await f.adapter.refresh({ force: true });
    const state = controller.status();
    if (role === 'current_limit') {
      assert.equal(state.snapshot.controlReady, false); assert.equal(state.confirmed, true);
      assert.equal(state.scheduleConfirmed, true); assert.equal(state.ownsInstruction, true); assert.equal(state.pauseConfirmed, true);
      assert.deepEqual(state.snapshot.fields.start_charging, originalPermission, 'Unrelated receipt renews no permission/source clock');
      f.setNow(NOW + 120_000); assert.equal(controller.status().pauseConfirmed, false, 'Original evidence still expires');
    } else assert.equal(state.pauseConfirmed, false, 'Contrary permission, connection or physical data withdraws pause proof');
  });

test('an unresolved current-only write preserves the confirmed schedule and pause without granting another command', async t => {
  const f = fixture(t, { limiterEnabled: true });
  f.fields.start_charging = false; f.fields.work_state = 'charger_pause';
  f.fields.phase_info.total_power = 0;
  for (const key of ['phase_a', 'phase_b', 'phase_c']) Object.assign(f.fields.phase_info[key], { current: 0, power: 0 });
  await f.ready(); advanceCommandClock(f);
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
  t.after(() => controller.close());
  const plan = { id: 'pending-idle-current', deadlineAt: NOW + 7200_000,
    periods: [{ startAt: NOW - 3600_000, endAt: NOW - 1800_000 }, { startAt: NOW + 3600_000, endAt: null }] };
  await controller.update({ enabled: true, plan, allocation: {} });
  assert.equal(controller.status().pauseConfirmed, true);
  const publish = f.client.publish;
  f.client.publish = (topic, payload, options, callback) => {
    if (JSON.parse(payload).method === 'Number.Set') { callback?.(new Error('synthetic publish failure')); return; }
    return publish(topic, payload, options, callback);
  };
  f.setNow(f.now() + 1000);
  const view = await controller.update({ enabled: true, plan, allocation: { vehicleCurrentA: 8 } });
  assert.equal(view.phase, 'uncertain'); assert.equal(view.pending.role, 'current_limit');
  assert.equal(view.confirmed, true); assert.equal(view.scheduleConfirmed, true);
  assert.equal(view.pauseConfirmed, true); assert.equal(view.ownsInstruction, true);
  assert.equal(view.currentAdjustment.pending, true);
  assert.equal(view.currentAdjustment.reason, 'evse-publish-unconfirmed');
  assert.equal(f.fields.start_charging, false);
});

test('Pause eligibility survives bounded source-clock admission without allowing an early native Stop', async t => {
  const f = fixture(t); await f.ready(); f.setNow(NOW + 1000);
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    saveState() {}, getPlan: () => null });
  t.after(() => controller.close());
  f.setSourceTime('current_limit', f.now() + 25);
  const reading = f.adapter.rpc('Number.GetStatus', { owner: 'service:0', role: 'current_limit' }, { statusReadback: true });
  let stop;
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.adapter.snapshot().commandBlockReason, 'evse-source-time-pending');
    assert.equal(f.adapter.snapshot().observationReady, true);
    assert.equal(controller.status().sessionPause.available, true);
    const before = f.writes.length;
    stop = f.adapter.rpc('Boolean.Set', { owner: 'service:0', role: 'start_charging', value: false },
      { mutation: true, guard: () => true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.writes.slice(before).some(frame => frame.method === 'Boolean.Set'), false);
    f.setNow(f.now() + 25);
    await reading; await stop;
    assert.equal(f.fields.start_charging, false);
    f.client.emit('offline');
    assert.equal(controller.status().sessionPause.available, false, 'Actual transport loss still withdraws eligibility');
  } finally {
    f.setNow(f.now() + 1000);
    await Promise.allSettled([reading, stop].filter(Boolean));
  }
});

test('session Pause stops immediately without a plan and survives OFF, restart and device SYS Enable', async t => {
  const f = fixture(t); await f.ready(); advanceCommandClock(f);
  let saved;
  const options = { adapter: f.adapter, clock: f.now, canControl: () => true,
    saveState: value => { saved = structuredClone(value); }, getPlan: () => { throw Error('Pause must not request prices'); },
    getIdentification: () => ({ id: 'blocked-probe', connectedAt: f.adapter.snapshot().session.connectedAt, phase: 'charging' }) };
  let controller = createShellyController(options); t.after(() => controller.close());
  const request = { connectedAt: f.adapter.snapshot().session.connectedAt, requestedAt: f.now() };
  let result = await controller.update({ enabled: true, sessionPause: request });
  assert.equal(f.fields.start_charging, false); assert.equal(result.sessionPause.active, true);
  assert.equal(result.sessionPause.confirmed, false, 'An accepted permission is not a physically confirmed Stop');
  assert.equal(result.externalStopAt, null, 'An owned Pause is not an external Stop');
  f.fields.work_state = 'charger_pause'; f.fields.phase_info.total_power = 0;
  for (const key of ['phase_a', 'phase_b', 'phase_c']) Object.assign(f.fields.phase_info[key], { current: 0, power: 0 });
  f.setNow(f.now() + 1000);
  result = await controller.update({ enabled: false, sessionPause: request });
  assert.equal(result.sessionPause.confirmed, true); assert.equal(result.identification, null);
  await controller.close(); controller = createShellyController({ ...options, initialState: saved });
  f.setNow(f.now() + 1000); f.sources.set('start_charging', 'sys'); f.fields.start_charging = true;
  result = await controller.update({ enabled: false, sessionPause: request });
  assert.equal(f.fields.start_charging, false, 'A device SYS transition cannot release the user Pause');
  assert.equal(result.sessionPause.active, true); assert.equal(result.sessionPause.supersededAt, undefined);
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set' && row.params.value === true).length, 0);
});

test('a later external Shelly Resume ends session Pause without losing its original source clock', async t => {
  const f = fixture(t); await f.ready(); advanceCommandClock(f);
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
  t.after(() => controller.close());
  const request = { connectedAt: f.adapter.snapshot().session.connectedAt, requestedAt: f.now() };
  await controller.update({ enabled: false, sessionPause: request });
  f.setNow(f.now() + 2000); f.sources.set('start_charging', 'rpc'); f.fields.start_charging = true;
  const result = await controller.update({ enabled: false, sessionPause: request });
  assert.equal(result.sessionPause.active, false); assert.equal(result.sessionPause.supersededAt, f.now());
  assert.equal(f.fields.start_charging, true);
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 1, 'The user Resume is not opposed or replayed');
});

test('Shelly Charge now takes over external Stop with Automatic OFF and preserves the session current ceiling', async t => {
  const f = fixture(t, { limiterEnabled: true }); await f.ready(); advanceCommandClock(f);
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
  t.after(() => controller.close());
  await controller.update({ enabled: false });
  f.setNow(f.now() + 1000); f.fields.start_charging = false; f.sources.set('start_charging', 'rpc');
  f.fields.current_limit = 8; f.sources.set('current_limit', 'rpc');
  let result = await controller.update({ enabled: false });
  assert.equal(result.manualCurrentA, 8); assert.equal(result.externalStopAt, f.now());
  const token = result.takeover.token;
  result = await controller.update({ enabled: false, chargeNow: { connectedAt: result.session.connectedAt },
    takeover: token, takeoverMode: 'charge-now' });
  assert.equal(result.takeover.state, 'confirmed'); assert.equal(f.fields.start_charging, true);
  assert.equal(result.manualCurrentA, 8); assert.equal(f.fields.current_limit, 8);
  assert.equal(result.enabled, false);
});

test('confirmed Shelly unplug ends session Pause and the new connection receives no old pause', async t => {
  const f = fixture(t); await f.ready(); advanceCommandClock(f);
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true });
  t.after(() => controller.close());
  const request = { connectedAt: f.adapter.snapshot().session.connectedAt, requestedAt: f.now() };
  await controller.update({ enabled: false, sessionPause: request });
  f.setNow(f.now() + 1000); f.fields.work_state = 'charger_free';
  let result = await controller.update({ enabled: false, sessionPause: request });
  assert.equal(result.sessionPause.active, false);
  f.setNow(f.now() + 1000); f.fields.work_state = 'charger_wait';
  result = await controller.update({ enabled: false, sessionPause: request });
  assert.equal(result.sessionPause.active, false); assert.equal(result.sessionPause.requestedAt, undefined);
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set' && row.params.value === true).length, 0);
});

test('Shelly takeoverRequired covers native baseline instructions and excludes owned Pause and current-only ceilings', async t => {
  const native = fixture(t); native.schedules.jobs = [nativeChargingJob()]; await native.ready();
  const observed = createShellyController({ adapter: native.adapter, clock: native.now }); t.after(() => observed.close());
  assert.equal(observed.status().takeoverRequired, true, 'A native schedule is visible before manual-change classification');
  const f = fixture(t); await f.ready(); advanceCommandClock(f);
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true }); t.after(() => controller.close());
  let view = await controller.update({ enabled: false });
  assert.equal(view.takeoverRequired, false);
  f.setNow(f.now() + 1000); f.fields.current_limit = 8; f.sources.set('current_limit', 'rpc');
  view = await controller.update({ enabled: false });
  assert.equal(view.takeoverRequired, false);
  const request = { connectedAt: view.session.connectedAt, requestedAt: f.now() };
  view = await controller.update({ enabled: false, sessionPause: request });
  assert.equal(view.ownedPause, true); assert.equal(view.takeoverRequired, false);
  f.setNow(f.now() + 1000); f.delta('start_charging', { value: false, source: 'rpc' });
  view = await controller.update({ enabled: false, sessionPause: request });
  assert.equal(view.takeoverRequired, true, 'A later distinct native Stop is not the controller-owned Pause');
});

test('session Pause on an externally stopped Shelly reports coherent physical confirmation without claiming its native Stop', async t => {
  const f = fixture(t); f.fields.start_charging = false; f.sources.set('start_charging', 'rpc');
  f.fields.work_state = 'charger_pause'; f.fields.phase_info.total_power = 0;
  for (const key of ['phase_a', 'phase_b', 'phase_c']) Object.assign(f.fields.phase_info[key], { current: 0, power: 0 });
  await f.ready(); advanceCommandClock(f);
  const controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true }); t.after(() => controller.close());
  await controller.update({ enabled: false });
  f.setNow(f.now() + 1000);
  const view = await controller.update({ enabled: false, sessionPause: {
    connectedAt: f.adapter.snapshot().session.connectedAt, requestedAt: f.now() } });
  assert.equal(view.sessionPause.confirmed, true); assert.equal(view.sessionPause.reason, null);
  assert.equal(view.manual.kind, 'stop'); assert.equal(view.ownsInstruction, false);
  assert.equal(f.writes.filter(row => row.method === 'Boolean.Set').length, 0);
});

// Unanswered commands: checked from a reading after the wait, then planned again.
async function unanswered(t, { want, clocked = true, limiterEnabled = false, role = 'start_charging' }) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t, { limiterEnabled });
  if (clocked) f.setBootAt(NOW - 100_000);
  f.sources.set('start_charging', 'rpc'); f.sources.set('current_limit', 'rpc');
  if (role === 'start_charging') f.fields.start_charging = !want;
  const draw = charging => {
    f.fields.work_state = charging ? 'charger_charging' : 'charger_insert'; f.fields.phase_info.total_power = charging ? 8.28 : 0;
    for (const phase of ['phase_a', 'phase_b', 'phase_c']) Object.assign(f.fields.phase_info[phase], { current: charging ? 12 : 0, power: charging ? 2.76 : 0 });
  };
  draw(f.fields.start_charging); await f.ready();
  const session = f.adapter.snapshot().session, initial = f.fields.start_charging, method = role === 'current_limit' ? 'Number.Set' : 'Boolean.Set';
  let lose = 'request', silent = false, controller, saved = { version: 1, association: f.adapter.association, sessionId: session.sessionId, phase: 'waiting',
    manual: null, ownedPause: !initial, pending: null, lastStart: initial, lastStartAt: NOW, automaticPermission: { value: initial, measuredAt: NOW } };
  const publish = f.client.publish, sent = [], late = [];
  f.client.publish = (topic, payload, options, callback) => {
    const frame = JSON.parse(payload), current = lose;
    if (frame.method !== method) return publish(topic, payload, options, callback);
    sent.push({ value: frame.params.value, at: f.now() });
    if (current === 'request') { callback?.(); return undefined; }
    if (current === 'reply') f.holdReplies((held, reply) => held.id === frame.id && (late.push(reply), true));
    try { return publish(topic, payload, options, callback); }
    finally { if (role === 'start_charging') draw(f.fields.start_charging); f.holdReplies(null); }
  };
  const input = { enabled: true, plan: { id: 'unanswered', deadlineAt: NOW + 24 * 3600_000,
    periods: [{ startAt: want ? NOW : NOW + 20 * 3600_000, endAt: null }] } };
  const start = () => { controller = createShellyController({ adapter: f.adapter, clock: f.now, canControl: () => true,
    getIdentification: () => h.request, initialState: saved, saveState: value => { saved = structuredClone(value); } }); };
  t.after(() => controller.close());
  const h = { request: null, f, session, input, sent, late, draw, get saved() { return saved; }, get status() { return controller.status(); },
    lose(value) { lose = value; }, silence(value) { silent = value; },
    checks: () => f.events.filter(row => row.type === 'shelly-command-checked').map(row => row.payload.checkOutcome),
    async pass(extra = {}) {
      const before = sent.length, updating = controller.update({ ...input, ...extra });
      for (let index = 0; index < 60; index++) await new Promise(resolve => setImmediate(resolve));
      for (let index = 0; silent && index < 12; index++) {
        t.mock.timers.tick(10_000); for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
      }
      if (sent.length > before && lose) { t.mock.timers.tick(10_000); f.setNow(f.now() + 10_000); }
      await updating.catch(() => {}); await new Promise(resolve => setImmediate(resolve));
      return controller.status();
    },
    async minutes(count, extra) { let status; for (let index = 0; index < count; index++) { f.setNow(f.now() + 60_000); status = await h.pass(extra); } return status; },
    async restart() {
      await controller.close(); f.restartAdapter(); validateShellyOwnershipState(saved, f.adapter.association);
      await f.ready(); start();
    } };
  start(); f.setNow(NOW + 2000);
  return h;
}

for (const clocked of [true, false]) for (const want of [true, false])
test(`a lost ${want ? 'Start' : 'Stop'} request is checked after five minutes and planned again${clocked ? '' : ' without a charger clock'}`, async t => {
  const h = await unanswered(t, { want, clocked }); let status = await h.pass();
  assert.equal(status.pending.stage, 'dispatched'); assert.equal(h.sent.length, 1); h.lose(null);
  status = await h.minutes(4);
  assert.equal(h.sent.length, 1, 'nothing is sent during the wait'); assert.equal(status.reason, 'evse-command-unconfirmed');
  status = await h.minutes(3);
  assert.deepEqual(h.sent.map(row => row.value), [want, want]); assert.equal(h.f.fields.start_charging, want);
  assert.equal(status.pending, null); assert.equal(status.manual, null);
  assert.deepEqual(h.checks(), ['not-applied']);
  await h.minutes(60); assert.equal(h.sent.length, 2);
});

test('a lost request is planned again from current conditions, not resent', async t => {
  const h = await unanswered(t, { want: true }); await h.pass(); h.lose(null);
  h.input.plan = { ...h.input.plan, id: 'later', periods: [{ startAt: NOW + 3 * 3600_000, endAt: null }] };
  const status = await h.minutes(30);
  assert.equal(h.sent.length, 1); assert.equal(status.pending, null); assert.equal(h.f.fields.start_charging, false);
  assert.deepEqual(h.checks(), ['not-applied']);
});

for (const clocked of [true, false])
test(`a Stop whose reply was lost stays our own and charging resumes on plan${clocked ? '' : ' without a charger clock'}`, async t => {
  const h = await unanswered(t, { want: false, clocked }); h.lose('reply'); let status = await h.pass(); h.lose(null);
  // The charger reports the change it made; that notification is not a person.
  h.f.delta('start_charging', { value: false, source: 'rpc' }, { eventAt: NOW + 2000 });
  status = await h.minutes(3);
  assert.equal(status.manual, null, 'our own Stop is never a manual stop'); assert.equal(status.pending.value, false);
  status = await h.minutes(4);
  assert.equal(status.pending, null); assert.equal(status.manual, null); assert.equal(status.ownedPause, true);
  assert.equal(h.sent.length, 1); assert.deepEqual(h.checks(), ['applied']);
  h.input.plan = { ...h.input.plan, periods: [{ startAt: h.f.now(), endAt: null }] };
  await h.minutes(10); assert.deepEqual(h.sent.map(row => row.value), [false, true]); assert.equal(h.f.fields.start_charging, true);
});

test('a Start whose reply was lost stays under automatic control', async t => {
  const h = await unanswered(t, { want: true }); h.lose('reply'); await h.pass(); h.lose(null);
  let status = await h.minutes(8);
  assert.equal(status.manual, null); assert.equal(status.pending, null); assert.equal(h.sent.length, 1);
  h.input.plan = { ...h.input.plan, periods: [{ startAt: NOW + 10 * 3600_000, endAt: null }] };
  status = await h.minutes(3);
  assert.deepEqual(h.sent.map(row => row.value), [true, false]); assert.equal(status.manual, null);
});

test('a charger silent for hours gets nothing until it answers again', async t => {
  const h = await unanswered(t, { want: true }); const publish = h.f.client.publish; await h.pass(); h.lose(null);
  h.f.client.emit('message', 'test/evse/online', Buffer.from('false'), { retain: true });
  h.f.client.publish = (topic, payload, options, callback) => { callback?.(); }; h.silence(true);
  for (let hour = 0; hour < 6; hour++) { h.f.setNow(h.f.now() + 3600_000); await h.pass(); }
  assert.equal(h.sent.length, 1); assert.equal(h.saved.pending.stage, 'dispatched');
  h.f.client.publish = publish; h.silence(false); h.f.client.emit('message', 'test/evse/online', Buffer.from('true'), { retain: true });
  const status = await h.minutes(3);
  assert.equal(h.sent.length, 2); assert.equal(h.f.fields.start_charging, true); assert.equal(status.pending, null);
});

test('a late reply after the decision changes nothing', async t => {
  const h = await unanswered(t, { want: false }); h.lose('reply'); await h.pass(); h.lose(null);
  const before = await h.minutes(8); h.late.forEach(reply => reply()); const status = await h.minutes(5);
  assert.equal(h.sent.length, 1); assert.equal(status.manual, null); assert.equal(status.ownedPause, true);
  assert.equal(status.phase, before.phase); assert.deepEqual(h.checks(), ['applied']);
});

for (const reply of ['request', 'reply'])
test(`a person's Stop during the wait keeps its priority after a lost ${reply}`, async t => {
  const h = await unanswered(t, { want: reply === 'request' ? true : false }); h.lose(reply); await h.pass(); h.lose(null);
  await h.minutes(1);
  h.f.delta('start_charging', { value: true, source: 'rpc' }); await h.minutes(1);
  h.f.delta('start_charging', { value: false, source: 'rpc' }); h.draw(false);
  h.input.plan = { ...h.input.plan, periods: [{ startAt: NOW, endAt: null }] };
  const status = await h.minutes(60);
  assert.equal(h.sent.length, 1); assert.equal(status.manual.kind, 'stop'); assert.equal(status.manual.origin, 'external-command');
  assert.equal(h.f.fields.start_charging, false);
});

test('the wait and its decision survive an application restart', async t => {
  const h = await unanswered(t, { want: false }); h.lose('reply'); await h.pass(); h.lose(null);
  await h.minutes(2); await h.restart(); let status = await h.minutes(1);
  assert.equal(status.manual, null); assert.equal(status.pending.stage, 'dispatched');
  status = await h.minutes(5);
  assert.equal(status.pending, null); assert.equal(status.manual, null); assert.equal(status.ownedPause, true); assert.equal(h.sent.length, 1);
});

test('repeated losses are retried at growing intervals without an end', async t => {
  const h = await unanswered(t, { want: true }); await h.pass(); await h.minutes(200);
  const gaps = h.sent.slice(1).map((row, index) => Math.round((row.at - h.sent[index].at) / 60_000));
  assert.ok(gaps.length >= 6, JSON.stringify(gaps)); assert.ok(gaps[0] >= 5 && gaps[0] <= 7); assert.ok(gaps[1] >= 10 && gaps[1] <= 12);
  assert.ok(gaps.slice(2).every(gap => gap >= 30 && gap <= 32), JSON.stringify(gaps));
  h.lose(null); const status = await h.minutes(35);
  assert.equal(status.pending, null); assert.equal(h.f.fields.start_charging, true);
  assert.equal(h.checks().length, gaps.length + 1, 'one event for each check');
});

test('Charge now works again after a lost Start', async t => {
  const h = await unanswered(t, { want: true }); await h.pass(); h.lose(null);
  h.input.plan = { ...h.input.plan, periods: [{ startAt: NOW + 10 * 3600_000, endAt: null }] };
  await h.minutes(8, { chargeNow: { connectedAt: h.session.connectedAt, requestedAt: h.f.now() } });
  assert.equal(h.sent.length, 2); assert.equal(h.f.fields.start_charging, true);
});

test('unplugging during the wait ends the unanswered command', async t => {
  const h = await unanswered(t, { want: true }); await h.pass(); h.lose(null);
  h.f.fields.work_state = 'charger_free'; const status = await h.minutes(30);
  assert.equal(h.sent.length, 1); assert.equal(status.pending, null); assert.deepEqual(h.checks(), []);
});

test('a refused Stop is an answer and keeps its own rules', async t => {
  const h = await unanswered(t, { want: false }); const publish = h.f.client.publish; let refusals = 0;
  h.f.client.publish = (topic, payload, options, callback) => {
    const frame = JSON.parse(payload); if (frame.method !== 'Boolean.Set') return publish(topic, payload, options, callback);
    refusals++; callback?.();
    queueMicrotask(() => h.f.client.emit('message', `${frame.src}/rpc`, Buffer.from(JSON.stringify({ id: frame.id, src: 'synthetic-evse',
      dst: frame.src, error: { code: -103, message: 'refused' } })), {}));
    return undefined;
  };
  await h.pass(); await h.minutes(60); assert.equal(refusals, 1); assert.deepEqual(h.checks(), []);
});

for (const lost of ['request', 'reply'])
test(`a current limit with a lost ${lost} is settled without a native ceiling`, async t => {
  const h = await unanswered(t, { want: true, limiterEnabled: true, role: 'current_limit' });
  h.f.fields.current_limit = 16; h.lose(lost);
  h.input.allocation = { property: null, easee: null };
  await h.pass(); assert.equal(h.sent.length, 1, 'the fallback limit was sent'); const target = h.sent[0].value; h.lose(null);
  const status = await h.minutes(12);
  assert.equal(h.sent.length, lost === 'request' ? 2 : 1); assert.equal(h.f.fields.current_limit, target);
  assert.equal(status.pending, null); assert.equal(status.manualCurrentA ?? null, null);
  assert.equal(h.checks()[0], lost === 'request' ? 'not-applied' : 'applied');
});

test('a lost identification current does not keep the car from charging', async t => {
  const h = await unanswered(t, { want: false, role: 'current_limit' });
  h.input.plan = { ...h.input.plan, periods: [{ startAt: NOW, endAt: null }] };
  h.request = { id: 'lost-comparison', connectedAt: h.session.connectedAt, phase: 'charging', minimumCurrent: true };
  let status = await h.pass(); assert.equal(status.currentTest.phase, 'uncertain'); h.request = null; h.lose(null);
  status = await h.minutes(4); assert.equal(status.currentTest.phase, 'uncertain');
  status = await h.minutes(3); assert.equal(status.currentTest.phase, 'restored'); assert.equal(status.phase, 'released');
  assert.equal(h.sent.length, 1, 'the comparison is over and is not repeated'); assert.deepEqual(h.checks(), ['not-applied']);
});

for (const lost of ['request', 'reply'])
test(`the current setting is restored after a comparison despite a lost ${lost}`, async t => {
  const h = await unanswered(t, { want: false, role: 'current_limit' }); h.lose(null);
  h.input.plan = { ...h.input.plan, periods: [{ startAt: NOW, endAt: null }] };
  h.request = { id: 'comparison', connectedAt: h.session.connectedAt, phase: 'charging', minimumCurrent: true };
  let status = await h.pass(); assert.equal(status.currentTest.phase, 'active'); assert.equal(h.f.fields.current_limit, 6);
  h.request = null; h.lose(lost); await h.minutes(1); assert.equal(h.sent.length, 2); h.lose(null);
  status = await h.minutes(8); assert.equal(status.currentTest.phase, 'restored'); assert.equal(h.f.fields.current_limit, 16);
  assert.equal(h.sent.length, lost === 'request' ? 3 : 2); assert.equal(status.manualCurrentA ?? null, null);
});

for (const lost of ['request', 'reply'])
test(`an identification pause with a lost ${lost} ends in charging, not in a manual stop`, async t => {
  const h = await unanswered(t, { want: false });
  h.input.plan = { ...h.input.plan, periods: [{ startAt: NOW, endAt: null }] };
  h.request = { id: 'lost-pause', connectedAt: h.session.connectedAt, phase: 'pausing', pauseUntil: h.f.now() + 90_000 };
  h.lose(lost); let status = await h.pass(); assert.equal(status.pending.owned.purpose, 'identification'); h.request = null; h.lose(null);
  status = await h.minutes(12);
  assert.equal(status.pending, null); assert.equal(status.manual, null); assert.equal(status.owned, null);
  assert.equal(h.f.fields.start_charging, true); assert.equal(h.sent.length, lost === 'request' ? 1 : 2);
});

test('a charger restart during the wait does not leave the car without a plan', async t => {
  const h = await unanswered(t, { want: true }); await h.pass(); h.lose(null);
  h.f.setBootAt(h.f.now() + 20_000); h.f.setNow(h.f.now() + 30_000);
  for (const role of ['work_state', 'start_charging', 'current_limit']) { h.f.setSourceTime(role, NOW); h.f.sources.set(role, 'sys'); }
  const status = await h.minutes(8);
  assert.equal(h.f.adapter.snapshot().reboot.incident.phase, 'ready'); assert.equal(status.pending, null);
  assert.equal(h.sent.length, 2); assert.equal(h.f.fields.start_charging, true); assert.deepEqual(h.checks(), ['restarted']);
});

test('unanswered commands are attributed only inside their own reply deadline', () => {
  const pending = { role: 'start_charging', value: false, stage: 'dispatched', dispatchedAt: NOW + 500, expiresAt: NOW + 10_000 };
  const field = (at, extra) => ({ value: false, measuredAt: at, receivedAt: NOW + 60_000, commandSource: 'rpc', ...extra });
  assert.equal(shellyUnansweredEcho(field(NOW), pending), true, 'whole-second charger clocks');
  assert.equal(shellyUnansweredEcho(field(NOW - 1000), pending), false);
  assert.equal(shellyUnansweredEcho(field(NOW + 20_000), pending), false, 'later than the reply deadline');
  assert.equal(shellyUnansweredEcho(field(NOW + 1000, { commandSource: 'sys' }), pending), false);
  assert.equal(shellyUnansweredEcho(field(NOW + 1000, { value: true }), pending), false);
  assert.deepEqual([0, 1, 2, 9].map(shellyCommandCheckDelay), [5, 10, 30, 30].map(value => value * 60_000));
});

for (const firstReadSent of [false, true]) test(`a charger reported offline ${firstReadSent ? 'after' : 'before'} the first read is not read until it reports online again`, async t => {
  const f = fixture(t), online = value => f.client.emit('message', 'test/evse/online', Buffer.from(String(value)), { retain: true });
  // The broker's retained offline report follows the subscription, so it can
  // arrive before or after the first read has been sent.
  f.holdReplies(() => true);
  f.client.emit('connect'); if (firstReadSent) await new Promise(resolve => setImmediate(resolve));
  online(false); await f.adapter.refresh();
  const sent = firstReadSent ? ['Sys.GetStatus'] : [];
  assert.deepEqual(f.writes.map(row => row.method), sent, 'Discovery is not sent to a charger that is offline');
  await f.adapter.refresh(); await f.adapter.refresh({ force: true });
  assert.equal(f.writes.length, sent.length, 'Later polls stay quiet');
  assert.deepEqual(f.events.filter(row => row.type === 'shelly-rpc-timeout'), []);
  assert.equal(f.adapter.snapshot().online, false);
  f.holdReplies(null); online(true); await f.adapter.refresh();
  assert.equal(f.adapter.snapshot().online, true); assert.equal(f.adapter.snapshot().controlReady, true, 'The next poll restores control');
  // An offline report during ordinary operation, then a new broker connection.
  online(false); const count = f.writes.length; await f.adapter.refresh();
  assert.equal(f.writes.length, count);
  f.client.emit('offline'); await f.ready();
  assert.equal(f.adapter.snapshot().controlReady, true, 'A new connection starts without the earlier offline report');
});
