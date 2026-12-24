import test from 'node:test';
import assert from 'node:assert/strict';
import { HeatingPlanning } from '../src/app/heating-planning.js';
import { chooseCycle } from '../src/control/planner.js';
import { heatingExplorerFixture } from './helpers/heating-explorer-fixture.js';
import { continuationInput } from '../src/control/heating-continuation.js';

function rig(t) {
  const requests = [];
  const engine = { suspended: false, allowed: true,
    automation: { features: { home: { enabled: true, revision: 1 } } },
    automationTarget: () => 'a'.repeat(64), canControl() { return this.allowed; },
    automationEnabled() { return this.automation.features.home.enabled; } };
  const service = { request(input) {
    return new Promise((resolve, reject) => requests.push({ input, resolve, reject }));
  }, async close() { for (const request of requests) request.resolve(null); } };
  const planner = new HeatingPlanning(engine, service);
  t.after(() => planner.close());
  const input = heatingExplorerFixture();
  return { engine, planner, input, requests, async complete(result = chooseCycle(input), index = requests.length - 1) {
    requests[index].resolve(result);
    await planner.pending?.promise;
  } };
}

for (const changedField of ['indoorC', 'reserveC', 'slabC']) test(`continuation completion cannot cancel through missing feeds or changed ${changedField}`, async t => {
  const r = rig(t), plan = chooseCycle(r.input).plan;
  const args = continuationInput(r.input, plan);
  if (changedField === 'slabC') {
    args.model = { ...args.model, floor: { ...args.model.floor, enabled: true } };
    args.initialState.slabC = 21;
  }
  assert.equal(r.planner.continue(args, plan.schedule, 'accepted-owner'), null);
  r.requests[0].resolve({ continuation: { schedule: plan.schedule, end: true,
    continuedCostCents: 10, stoppedCostCents: 5 } });
  await r.planner.continuation.promise;
  assert.equal(r.planner.continue({ ...args, freshComparison: false }, plan.schedule, 'accepted-owner'), null);
  const changed = { ...args, now: args.now + 60_000,
    initialState: { ...args.initialState, [changedField]: args.initialState[changedField] + 1 } };
  assert.equal(r.planner.continue(changed, plan.schedule, 'accepted-owner'), null);
  assert.equal(r.requests.length, 2, 'Changed state requests a fresh comparison instead of applying an old exit');
  assert.deepEqual(plan.schedule, r.requests[0].input.continuation.schedule);
});

test('a continuation result cannot cancel with an obsolete funded trial allowance', async t => {
  const r = rig(t), plan = chooseCycle(r.input).plan;
  const args = { ...continuationInput(r.input, plan), trial: true, approvedExtraCostCents: 2 };
  r.planner.continue(args, plan.schedule, 'accepted-owner');
  r.requests[0].resolve({ continuation: { schedule: plan.schedule, end: true,
    continuedCostCents: 10, stoppedCostCents: 5 } });
  await r.planner.continuation.promise;
  assert.equal(r.planner.continue({ ...args, approvedExtraCostCents: 8 }, plan.schedule, 'accepted-owner'), null);
});

for (const delay of [30_000, 120_000])
test(`a delayed preheat stop preserves its executed prefix and original deadline (${delay}ms)`, async t => {
  const r = rig(t), plan = chooseCycle(r.input).plan;
  const start = r.input.now;
  const schedule = { ...plan.schedule, preheatStart: start, preheatEnd: start + 60_000,
    reductionStart: start + 15 * 60_000 };
  const original = structuredClone(schedule);
  const args = continuationInput(r.input, { ...plan, schedule });
  assert.equal(r.planner.continue(args, schedule, 'accepted-owner'), null);
  r.requests[0].resolve({ continuation: { schedule: { ...schedule, preheatEnd: start }, end: false,
    continuedCostCents: 10, stoppedCostCents: 11 } });
  await r.planner.continuation.promise;
  const result = r.planner.continue({ ...args, now: start + delay }, schedule, 'accepted-owner');
  assert.equal(result.schedule.preheatEnd, Math.min(start + delay, original.preheatEnd));
  assert.deepEqual(schedule, original, 'original accepted timing remains intact');
  assert.equal(result.schedule.reductionStart, original.reductionStart);
  assert.equal(result.schedule.reductionEnd, original.reductionEnd);
});

test('background search returns Normal immediately and revalidates its plan with current measurements', async t => {
  const r = rig(t);
  let updates = 0;
  r.engine.requestUpdate = () => { updates++; };
  assert.equal(r.planner.choose(r.input).phase, 'normal');
  assert.equal(r.requests.length, 1);
  const result = chooseCycle(r.input);
  assert.ok(result.plan, 'Synthetic independent price spike admits a reduction');
  await r.complete(result);
  assert.equal(updates, 1, 'A completed search requests guarded adoption without waiting for the minute timer');
  const updated = structuredClone(r.input);
  updated.now += 30_000;
  updated.observations.indoor.value = 21.1;
  updated.observations.indoor.observedAt = updated.now;
  const adopted = r.planner.choose(updated);
  assert.ok(adopted.plan);
  assert.equal(adopted.plan.generatedAt, updated.now);
  assert.equal(adopted.plan.initialState.indoorC, 21.1);
  assert.equal(adopted.phase, 'reduction');
});

for (const change of ['stale indoor', 'missing prices', 'native permission', 'trial budget']) {
  test(`worker result cannot bypass current ${change}`, async t => {
    const r = rig(t);
    r.planner.choose(r.input);
    const result = chooseCycle(r.input);
    if (change === 'trial budget') result.plan.trial = true;
    await r.complete(result);
    const current = structuredClone(r.input);
    if (change === 'stale indoor') current.observations.indoor.stale = true;
    if (change === 'missing prices') current.prices = [];
    if (change === 'native permission') current.equipment.externalChangeRevision = 1;
    if (change === 'trial budget') current.trialBudgetRemainingCents = 0;
    assert.equal(r.planner.choose(current).plan, null);
  });
}

for (const change of ['pause', 'authority', 'configuration', 'model', 'sensor correction', 'fireplace correction', 'expiry']) {
  test(`completed Home search is fenced after ${change}`, async t => {
    const r = rig(t);
    r.planner.choose(r.input);
    await r.complete();
    const current = structuredClone(r.input);
    if (change === 'pause') r.engine.automation.features.home.enabled = false;
    if (change === 'authority') r.engine.allowed = false;
    if (change === 'configuration') current.config.maxReductionHours = 1;
    if (change === 'model') current.checkpoint.model.parameters.lossPerHour *= 2;
    if (change === 'sensor correction') current.checkpoint.sensorRevision = 1;
    if (change === 'fireplace correction') current.checkpoint.fireplaceRevision = 1;
    if (change === 'expiry') current.now += 120_001;
    assert.equal(r.planner.choose(current).plan, null);
  });
}

test('intervening manual control, closure and superseded requests cannot resurrect search results', async t => {
  const r = rig(t);
  r.planner.choose(r.input);
  const original = r.planner.pending.promise;
  r.planner.invalidate();
  r.planner.choose(r.input);
  r.requests[0].resolve(chooseCycle(r.input));
  await original;
  assert.equal(r.planner.completed, null);
  assert.equal(r.requests.length, 2);
  await r.planner.close();
  assert.equal(r.planner.choose(r.input).plan, null);
});

test('worker failure keeps Normal and cannot trigger an immediate retry loop', async t => {
  const r = rig(t);
  r.planner.choose(r.input);
  r.requests[0].reject(new Error('Synthetic worker failure'));
  await r.planner.pending.promise;
  assert.deepEqual(r.planner.choose(r.input).reasons, ['heating-planning-unavailable']);
  assert.equal(r.requests.length, 1);
});

/** One expensive hour from the given quarter, so the best reduction is known. */
const peak = (input, from, cents = 100) => input.prices.forEach((row, i) => {
  row.allInCentsPerKWh = i >= from && i < from + 4 ? cents : 1;
});
test('a planned cycle is searched again every fifteen minutes and moves when a better time appears', async t => {
  const r = rig(t); peak(r.input, 8);
  const accepted = chooseCycle(r.input).plan;
  assert.ok(accepted.schedule.reductionStart > r.input.now);
  assert.equal(r.planner.review(r.input, accepted).outcome, 'keep', 'The plan stays while the search runs');
  assert.equal(r.requests[0].input.incumbentPlan, accepted);
  assert.equal(r.requests[0].input.allowTrials, false, 'A review never turns a savings plan into a trial');
  await r.complete(chooseCycle(r.requests[0].input));
  const same = r.planner.review(r.input, accepted);
  assert.equal(same.outcome, 'refresh');
  assert.deepEqual(same.plan.schedule, accepted.schedule);
  for (let minute = 1; minute < 15; minute++)
    assert.equal(r.planner.review({ ...r.input, now: r.input.now + minute * 60_000 }, accepted).outcome, 'keep');
  assert.equal(r.requests.length, 1, 'Ordinary controller ticks do not repeat the search');
  const fresh = structuredClone(r.input); fresh.now += 15 * 60_000; peak(fresh, 20, 300);
  assert.equal(r.planner.review(fresh, accepted).outcome, 'keep');
  assert.equal(r.requests.length, 2);
  await r.complete(chooseCycle(r.requests[1].input));
  const better = r.planner.review(fresh, accepted);
  assert.equal(better.outcome, 'replace');
  assert.notDeepEqual(better.plan.schedule, accepted.schedule);
  assert.equal(better.plan.generatedAt, fresh.now);
});

test('a missing room neither shortens a planned reduction nor moves it back and forth', () => {
  const input = heatingExplorerFixture({ hours: 24 }); peak(input, 8);
  const accepted = chooseCycle(input).plan, end = accepted.schedule.reductionEnd;
  // Place the comfort limit just below the coldest point of the measured plan.
  const coldest = Math.min(...accepted.prediction.trajectory.map(row => row.indoorC));
  input.settings.comfort.maxDropC = accepted.targetC - coldest + .05;
  const measured = chooseCycle(input).plan;
  const estimated = { ...input, equipment: { ...input.equipment, indoorEstimated: true, indoorUncertaintyC: .3,
    indoorUncertaintyGrowthCPerHour: .01, indoorEstimateValidUntil: input.now + 70 * 3_600_000 } };
  assert.deepEqual(chooseCycle(estimated).plan?.schedule, measured.schedule);
  assert.deepEqual(chooseCycle({ ...estimated, incumbentPlan: measured }).plan?.schedule, measured.schedule);
  // The estimate still ends: a cycle that outlasts it is not planned.
  assert.equal(chooseCycle({ ...estimated, equipment: { ...estimated.equipment, indoorEstimateValidUntil: input.now } }).plan, null);
  assert.ok(end > input.now);
});

test('a planned cycle is withdrawn only when a complete search finds none worthwhile', async t => {
  const r = rig(t); peak(r.input, 8);
  const accepted = chooseCycle(r.input).plan;
  r.planner.review(r.input, accepted);
  await r.complete({ action: 'normal', phase: 'normal', reasons: ['awaiting-tariff-response-evidence'], plan: null });
  assert.equal(r.planner.review(r.input, accepted).outcome, 'keep', 'A search without an evaluation decides nothing');
  const flat = structuredClone(r.input); flat.now += 15 * 60_000;
  flat.prices.forEach(row => { row.allInCentsPerKWh = -5; });
  r.planner.review(flat, accepted);
  const empty = chooseCycle(r.requests.at(-1).input);
  assert.equal(empty.plan, null); assert.ok(empty.evaluation);
  await r.complete(empty);
  assert.equal(r.planner.review(flat, accepted).outcome, 'withdraw');
});

test('numerical source revisions refresh early with a bounded rate; receipt clocks and native chatter do not', async t => {
  const r = rig(t);
  r.planner.choose(r.input);
  await r.complete({ action: 'normal', phase: 'normal', reasons: ['normal-operation-preferred'], plan: null });
  r.planner.choose(r.input);
  const current = structuredClone(r.input);
  current.now += 60_000;
  current.prices.forEach(row => { row.fetchedAt = current.now; row.issuedAt = current.now; });
  current.forecast.forEach(row => { row.fetchedAt = current.now; row.issuedAt = current.now; });
  current.equipment.integral = -50; current.equipment.supplyC = 36;
  current.checkpoint.baselineC += .001;
  r.planner.choose(current);
  assert.equal(r.requests.length, 1);
  current.prices[2].allInCentsPerKWh += 10;
  r.planner.choose(current);
  assert.equal(r.requests.length, 2);
  await r.complete({ action: 'normal', phase: 'normal', reasons: ['normal-operation-preferred'], plan: null });
  r.planner.choose(current);
  current.now += 1000; current.forecast[2].outdoorC -= 1;
  r.planner.choose(current);
  assert.equal(r.requests.length, 2, 'Changed snapshots cannot create a per-tick search loop');
  current.now += 59_000;
  r.planner.choose(current);
  assert.equal(r.requests.length, 3);
});

test('no-plan results use the periodic cadence and failures retry after a minute', async t => {
  const r = rig(t);
  const none = { action: 'normal', phase: 'normal', reasons: ['normal-operation-preferred'], plan: null,
    evaluation: { baselineCostCents: 123, candidates: 20 } };
  r.planner.choose(r.input); await r.complete(none); r.planner.choose(r.input);
  const idle = r.planner.choose({ ...r.input, now: r.input.now + 3 * 60_000 });
  assert.equal(idle.evaluation, undefined, 'The idle cache does not relabel old numerical search results as current');
  assert.equal(r.requests.length, 1, 'An empty result does not run a search every two minutes');
  const later = { ...r.input, now: r.input.now + 15 * 60_000 };
  r.planner.choose(later);
  r.requests[1].reject(new Error('Synthetic worker failure')); await r.planner.pending.promise;
  assert.deepEqual(r.planner.choose(later).reasons, ['heating-planning-unavailable']);
  r.planner.choose({ ...later, now: later.now + 59_999 });
  assert.equal(r.requests.length, 2);
  r.planner.choose({ ...later, now: later.now + 60_000 });
  assert.equal(r.requests.length, 3);
});

test('changed tariff snapshots fence completed results before adoption', async t => {
  const r = rig(t);
  r.planner.choose(r.input); await r.complete();
  const current = structuredClone(r.input);
  current.prices[0].allInCentsPerKWh += 1;
  assert.equal(r.planner.choose(current).plan, null);
});

test('a failed or unauthorized review keeps the planned cycle', async t => {
  const r = rig(t); peak(r.input, 8);
  const accepted = chooseCycle(r.input).plan;
  r.planner.review(r.input, accepted);
  r.requests[0].reject(new Error('Synthetic refresh failure')); await r.planner.pending.promise;
  assert.equal(r.planner.review(r.input, accepted).outcome, 'keep');
  r.engine.allowed = false;
  assert.equal(r.planner.review(r.input, accepted).outcome, 'keep');
});


test('small learned-reference drift in effective settings does not repeatedly search, while explicit edits do', async t => {
  const r = rig(t);
  r.engine.settings = { ...r.input.settings, comfort: { ...r.input.settings.comfort, targetC: null } };
  r.planner.choose(r.input);
  await r.complete({ action:'normal',phase:'normal',reasons:['normal-operation-preferred'],plan:null });
  r.planner.choose(r.input);
  const current = structuredClone(r.input);
  for (let minute=1;minute<15;minute++) {
    current.now = r.input.now+minute*60_000;
    current.checkpoint.baselineC += .001;
    current.settings.comfort.targetC = current.checkpoint.baselineC;
    r.planner.choose(current);
  }
  assert.equal(r.requests.length, 1, 'The runtime copies its slowly learned reference into the effective target');
  r.engine.settings.comfort.targetC = current.settings.comfort.targetC = 21.1;
  r.planner.choose(current);
  assert.equal(r.requests.length, 2, 'An explicit owner target change still refreshes promptly');
});

test('a momentary cheaper-stop verdict is withdrawn; a sustained one ends the cycle after 15 minutes', async t => {
  const r = rig(t), plan = chooseCycle(r.input).plan;
  const base = continuationInput(r.input, plan), t0 = base.now;
  let revision = 0;
  // Each verdict uses a changed numerical source so a new comparison is due.
  const verdict = async (at, end) => {
    const args = { ...base, now: at, intervals: base.intervals.map((row, index) => index ? row : { ...row, price: row.price + ++revision * 0.01 }) };
    assert.equal(r.planner.continue(args, plan.schedule, 'accepted-owner'), null);
    r.requests.at(-1).resolve({ continuation: { schedule: plan.schedule, end, continuedCostCents: 10, stoppedCostCents: end ? 5 : 12 } });
    await r.planner.continuation.promise;
    return r.planner.continue(args, plan.schedule, 'accepted-owner');
  };
  const first = await verdict(t0, true);
  assert.equal(first.end, false, 'one cheaper verdict does not end the cycle');
  assert.deepEqual(first.schedule, plan.schedule);
  assert.deepEqual(first.stopPending, { since: t0, at: t0, confirmAfter: t0 + 15 * 60_000 });
  const blip = await verdict(t0 + 5 * 60_000, false);
  assert.equal(blip.end, false);
  assert.deepEqual(blip.stopWithdrawn, { since: t0, at: t0 + 5 * 60_000 });
  const restarted = await verdict(t0 + 20 * 60_000, true);
  assert.equal(restarted.end, false, 'the earlier verdict cannot confirm a later one across a continue verdict');
  assert.equal(restarted.stopPending.since, t0 + 20 * 60_000);
  const early = await verdict(t0 + 30 * 60_000, true);
  assert.equal(early.end, false, '10 minutes of agreement is not enough');
  assert.equal(early.stopPending.since, t0 + 20 * 60_000);
  const confirmed = await verdict(t0 + 35 * 60_000, true);
  assert.equal(confirmed.end, true);
  assert.equal(confirmed.stopConfirmedSince, t0 + 20 * 60_000);
  assert.equal(r.planner.stopConfirmation, null);
});

test('cheaper-stop verdicts separated by a long evidence gap restart their confirmation', async t => {
  const r = rig(t), plan = chooseCycle(r.input).plan;
  const base = continuationInput(r.input, plan), t0 = base.now;
  const verdict = async at => {
    const args = { ...base, now: at };
    assert.equal(r.planner.continue(args, plan.schedule, 'accepted-owner'), null);
    r.requests.at(-1).resolve({ continuation: { schedule: plan.schedule, end: true, continuedCostCents: 10, stoppedCostCents: 5 } });
    await r.planner.continuation.promise;
    return r.planner.continue(args, plan.schedule, 'accepted-owner');
  };
  assert.equal((await verdict(t0)).stopPending.since, t0);
  const late = await verdict(t0 + 45 * 60_000);
  assert.equal(late.end, false);
  assert.equal(late.stopPending.since, t0 + 45 * 60_000);
  // A different cycle or schedule never inherits a pending stop.
  r.planner.continue({ ...base, now: t0 + 46 * 60_000 }, plan.schedule, 'other-owner');
  assert.equal(r.planner.stopConfirmation, null);
});

test('a planned cycle ignores noise-sized gains and a later cycle that does not compete with it', async () => {
  const input = heatingExplorerFixture({ hours: 48 });
  const price = (first, second) => input.prices.forEach((row, i) => {
    row.allInCentsPerKWh = i >= 8 && i < 12 ? first : i >= 128 && i < 132 ? second : 1;
  });
  price(100, 1);
  const accepted = chooseCycle(input).plan;
  assert.ok(accepted.schedule.reductionEnd < input.prices[64].start);
  // A minute later the immediate start time differs, but nothing of value does.
  const minute = { ...input, now: input.now + 60_000, incumbentPlan: accepted };
  assert.deepEqual(chooseCycle(minute).plan.schedule, accepted.schedule);
  price(100, 100.2);
  assert.deepEqual(chooseCycle(minute).plan.schedule, accepted.schedule);
  // The later peak is worth more, but the house recovers from the first before it.
  price(100, 300);
  assert.ok(chooseCycle({ ...minute, incumbentPlan: null }).plan.schedule.reductionStart > accepted.schedule.reductionEnd);
  assert.deepEqual(chooseCycle(minute).plan.schedule, accepted.schedule);
  // Without anything to save today, the later one is free to take its place.
  price(1, 300);
  assert.ok(chooseCycle(minute).plan.schedule.reductionStart > accepted.schedule.reductionEnd);
});

test('a planned cycle near break-even is not cancelled and planned again', () => {
  const input = heatingExplorerFixture({ hours: 24 });
  input.prices.forEach((row, i) => { row.allInCentsPerKWh = i >= 8 && i < 12 ? 100 : 1; });
  const accepted = chooseCycle(input).plan, net = accepted.economics.netBenefitCents;
  // An invented minimum moves this cycle to a chosen distance from break-even.
  const at = distance => ({ ...input, config: { ...input.config, minimumHomeBenefitCents: net - distance } });
  assert.equal(chooseCycle(at(-.5)).plan, null, 'A new cycle must still pay for itself');
  const kept = chooseCycle({ ...at(-.5), incumbentPlan: accepted });
  assert.deepEqual(kept.plan?.schedule, accepted.schedule);
  assert.equal(chooseCycle({ ...at(-1.5), incumbentPlan: accepted }).plan, null, 'A real expected loss still cancels it');
});
