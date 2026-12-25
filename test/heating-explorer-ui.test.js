import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeatingExplorerState, heatingComparisonDifference, heatingComparisonMetrics, heatingComparisonSummary, heatingPlanOverview, heatingForecastMetrics, heatingFreshCalculationNote, heatingDuration, heatingTimeTicks, heatingUncertaintyBands, heatingEvidenceText, heatingApprovalText, heatingTrialDetails } from '../chart/heating-explorer.js';
import { cycleTotalFixture } from './helpers/cycle-total-fixture.js';

const now = Date.parse('2026-09-30T09:00:00Z');
test('one-cycle details separate authorization, execution and missing recovery evidence', () => {
  const details = heatingTrialDetails({ controls: [
    { key: 'maxReductionHours', label: 'Maximum reduction', unit: 'h' },
    { key: 'minimumHomeBenefitCents', label: 'Minimum estimated saving', unit: 'cents' },
    { key: 'learningTrials', label: 'Enable learning trials' },
  ], activeTrial: { status: 'interrupted', approvedAt: now, endedAt: now + 60_000, expiresAt: now + 12 * 3_600_000,
    reason: 'recovery-evidence-unavailable', learningTrials: false, cycleId: 'synthetic:cycle', cycleStatus: 'incomplete',
    cycleEndReason: 'recovery-evidence-unavailable', limits: { maxReductionHours: .25, minimumHomeBenefitCents: -150 } } });
  assert.equal(details.status, 'Interrupted');
  assert.equal(details.title, 'Last approved heating cycle');
  assert.match(details.caption, /Historical approval record.*do not describe the selected plan/);
  assert.equal(details.matchesCurrent, false);
  assert.deepEqual(details.dates.map(([label]) => label), ['Approved', 'Ended', 'Authorization deadline']);
  assert.match(details.reason, /missing evidence prevented recovery confirmation/);
  assert.doesNotMatch(details.reason, /recovery-evidence-unavailable/);
  assert.match(details.assessment, /missing evidence prevented recovery confirmation\. Savings remain unassessed/);
  assert.deepEqual(details.metrics, []);
  assert.deepEqual(details.limits, [['Maximum reduction', '0.25 h'], ['Minimum estimated saving', '-150 cents'], ['Enable learning trials', 'Off']]);
});
test('one-cycle assessments retain unavailable values, valid zero and estimated extra cost', () => {
  for (const status of ['pending', 'running']) {
    const detail = heatingTrialDetails({ activeTrial: { status, approvedAt: now, latestStartAt: now, expiresAt: now + 60_000 } });
    assert.match(detail.assessment, /if recorded evidence is sufficient/);
    assert.equal(detail.dates.some(([label]) => label === 'Latest start'), status === 'pending');
  }
  for (const profitCents of [-42, 0, null]) {
    const detail = heatingTrialDetails({ activeTrial: { status: 'completed',
      outcome: { profitCents, recoveryErrorCents: 0, uncertaintyCents: null } } });
    assert.match(detail.assessment, profitCents === null ? /savings assessment is unavailable/ : /estimated Normal heating reference/);
    assert.deepEqual(detail.metrics, [
      [profitCents < 0 ? 'Estimated extra cost' : 'Estimated space-heating saving', profitCents === null ? 'Unavailable' : profitCents === 0 ? '€0.00' : '€0.42'],
      ['Cost uncertainty', 'Unavailable'], ['Recovery cost forecast error', '€0.00'],
    ]);
  }
  assert.equal(heatingTrialDetails({}), null);
});
test('an ended approval without an outcome explains its cycle state instead of a generic gap', () => {
  const ended = extra => heatingTrialDetails({ activeTrial: { status: 'rejected', approvedAt: now, endedAt: now + 60_000,
    expiresAt: now + 12 * 3_600_000, reason: 'native-settings-changed', ...extra } }).assessment;
  assert.match(ended({ cycleId: 'synthetic:cycle', cycleStatus: 'active' }), /cycle it started is still in recovery.*appears here after recovery/);
  assert.match(ended({ cycleId: 'synthetic:cycle', cycleStatus: 'incomplete', cycleEndReason: 'recovery-evidence-unavailable' }),
    /ended without a complete outcome\. Treatment and the recovery hold ended, but missing evidence prevented recovery confirmation\. Savings remain unassessed/);
  assert.match(ended({ cycleId: 'synthetic:cycle', cycleStatus: 'incomplete', cycleEndReason: 'synthetic-unlisted-reason' }),
    /outcome\. Synthetic unlisted reason\. Savings/);
  assert.match(ended({ cycleId: 'synthetic:cycle', cycleStatus: 'incomplete', cycleEndReason: null }), /No end reason was recorded\. Savings/);
  assert.match(ended({ cycleId: 'synthetic:cycle', cycleStatus: 'completed' }), /excluded from the current history/);
  assert.match(ended({ status: 'cancelled' }), /did not start, so there is no outcome/);
  assert.match(ended({ cycleId: 'synthetic:cycle', cycleStatus: null }), /No complete outcome assessment is available/);
  const assessed = heatingTrialDetails({ activeTrial: { status: 'rejected', cycleId: 'synthetic:cycle', cycleStatus: 'completed',
    outcome: { profitCents: 17, recoveryErrorCents: 2, uncertaintyCents: 5 } } });
  assert.match(assessed.assessment, /estimated Normal heating reference/);
  assert.deepEqual(assessed.metrics[0], ['Estimated space-heating saving', '€0.17']);
  const ranged = heatingTrialDetails({ activeTrial: { status: 'completed', outcome: { profitCents: 17, recoveryErrorCents: 2, uncertaintyCents: 30,
    profitRangeCents: { lowCents: -13, highCents: 40 }, basis: 'estimated-space-heating-with-bounded-input-gap' } } });
  assert.deepEqual(ranged.metrics[1], ['Likely range', '€0.13 extra cost to €0.40 saving']);
  assert.match(ranged.assessment, /short gap in equipment readings.*the range includes it/);
});
test('approval relationship requires exact identity and distinguishes ended captured plans from earlier records', () => {
  const trial = { id: 'synthetic-approval', status: 'running', approvedAt: now };
  const related = heatingTrialDetails({ current: { approvalId: trial.id }, activeTrial: trial });
  assert.equal(related.matchesCurrent, true);
  assert.match(related.caption, /belongs to the selected plan captured above/);
  assert.equal(related.title, 'Approved heating cycle');
  const separate = heatingTrialDetails({ current: { approvalId: 'different-approval' }, activeTrial: trial });
  assert.equal(separate.matchesCurrent, false);
  assert.match(separate.caption, /separate from the selected plan in this capture/);
  const ended = heatingTrialDetails({ snapshotAt: now, current: { approvalId: trial.id }, activeTrial: { ...trial, status: 'completed', endedAt: now + 60_000 } });
  assert.match(ended.caption, /ended after the plan above was captured/);
  const recovery = heatingTrialDetails({ snapshotAt: now + 120_000, current: { approvalId: trial.id }, activeTrial: { ...trial, status: 'cancelled', endedAt: now + 60_000 } });
  assert.match(recovery.caption, /no longer active.*recovery and restoration remain independent/);
  assert.doesNotMatch(recovery.caption, /ended after/);
  assert.equal(heatingTrialDetails({ current: {}, activeTrial: {} }).matchesCurrent, false);
});

test('ending the captured approved cycle withdraws comparison freshness while retaining its original plan and edits', async () => {
  const selected = { approvalId: 'synthetic-approval', schedule: { reductionStart: now, reductionEnd: now + 60_000 } };
  const state = createHeatingExplorerState({ clock: () => now, request: async () => makeResult({ current: selected,
    activeTrial: { id: selected.approvalId, status: 'running' } }) });
  await state.load(); state.edit('maxReductionHours', 8);
  state.updateTrial({ id: selected.approvalId, status: 'completed' });
  assert.equal(state.snapshot().stale, true);
  assert.deepEqual(state.snapshot().result.current, selected);
  assert.equal(state.snapshot().limits.maxReductionHours, 8);
  assert.equal(await state.compare(), true, 'Calculation refreshes an ended capture before comparing the preserved draft');
  assert.equal(state.snapshot().limits.maxReductionHours, 8);
});
test('a stale controller snapshot directs the user to recording health without exposing raw errors', async () => {
  const state = createHeatingExplorerState({ request: async () => {
    throw Object.assign(new Error('sensitive household diagnostic'), { status: 503, code: 'heating_snapshot_unavailable' });
  } });
  assert.equal(await state.load(), false);
  assert.match(state.snapshot().message, /controller has not updated heating conditions.*Check Recording status/);
  assert.doesNotMatch(state.snapshot().message, /sensitive/);
});
test('the comparison states one difference in words and suppresses a rounded zero', () => {
  const difference = (additionalBenefitCents, extra = {}) => heatingComparisonDifference({ comparison: { additionalBenefitCents }, ...extra });
  const replanned = difference(-.01, { changedKeys: [], currentDiffersFromRecalculation: true });
  assert.equal(replanned.value, 'Same estimated cost');
  assert.match(replanned.detail, /fresh calculation with unchanged limits/);
  assert.equal(difference(-8).value, '€0.08 more expensive than the current plan');
  assert.deepEqual(difference(151), { value: '€1.51 cheaper than the current plan', detail: 'With your scenario limits.' });
  assert.equal(difference(null).value, 'Difference unavailable');
});
test('strategy changes preserve independent monetary fields, zero and the manual budget',async()=>{
  const requests=[],controls=[{key:'savingsStrategy',value:'balanced'},
    {key:'minimumHomeBenefitCents',value:0,usesStrategyDefault:true},
    {key:'homeDiscomfortCentsPerDegreeSquaredHour',value:0,usesStrategyDefault:true},
    {key:'maxTrialCostCents',value:150}];
  const state=createHeatingExplorerState({clock:()=>now,request:async(path,body)=>{requests.push({path,body});return makeResult({controls});}});
  await state.load();state.edit('savingsStrategy','gentle');
  assert.equal(state.snapshot().limits.minimumHomeBenefitCents,0);
  assert.equal(state.snapshot().limits.homeDiscomfortCentsPerDegreeSquaredHour,0);
  state.edit('minimumHomeBenefitCents',0);await state.compare();
  assert.deepEqual(requests.at(-1).body.limits,{savingsStrategy:'gentle'});
  state.edit('savingsStrategy','balanced');state.edit('savingsStrategy','gentle');
  assert.equal(state.snapshot().limits.minimumHomeBenefitCents,0,'An explicitly edited zero remains authoritative');
  state.reset();state.edit('savingsStrategy','gentle');
  assert.equal(state.snapshot().limits.minimumHomeBenefitCents,0,'Reset restores the configured monetary policy');
});

test('learning edits submit only changed intent and Reset restores the captured baseline without a request', async () => {
  const requests = [], controls = [{ key: 'learningTrials', value: false },
    { key: 'maxTrialCostCents', value: 150 }, { key: 'learningPriorityPriceCents', value: 15 }];
  const original = makeResult({ controls, current: { schedule: { reductionStart: now, reductionEnd: now + 900000 } },
    learningContext: { automaticEnabled: false, perCycleLimitCents: 150, remainingAutomaticAllowanceCents: 0,
      allowanceBasis: 'captured-automatic' } });
  const state = createHeatingExplorerState({ clock: () => now, request: async (path, body) => {
    requests.push({ path, body }); return structuredClone(path.endsWith('/simulate')
      ? { ...original, previewId: 'changed-preview', scenario: { ...original.scenario, estimatedBenefitCents: 999 },
        learningContext: { ...original.learningContext, allowanceBasis: 'reviewed-one-cycle' } } : original);
  } });
  await state.load(); await state.compare();
  assert.deepEqual(requests.at(-1).body.limits, {}, 'Untouched fields do not create permission or an allowance');
  state.edit('learningTrials', true); await state.compare();
  assert.deepEqual(requests.at(-1).body.limits, { learningTrials: true });
  state.edit('learningPriorityPriceCents', 20); await state.compare();
  assert.deepEqual(requests.at(-1).body.limits, { learningTrials: true, learningPriorityPriceCents: 20 });
  state.edit('maxTrialCostCents', 151); await state.compare();
  assert.deepEqual(requests.at(-1).body.limits, { learningTrials: true, maxTrialCostCents: 151, learningPriorityPriceCents: 20 });
  state.updateTrial({ id: 'actual-cycle', status: 'running' });
  const count = requests.length; state.reset();
  assert.equal(requests.length, count);
  assert.deepEqual(state.snapshot().result.current, original.current);
  assert.deepEqual(state.snapshot().result.learningContext, original.learningContext);
  assert.equal(state.snapshot().result.activeTrial.id, 'actual-cycle', 'Reset does not cancel or resurrect actual cycle state');
  assert.deepEqual(state.snapshot().limits, { learningTrials: false, maxTrialCostCents: 150, learningPriorityPriceCents: 15 });
  assert.equal(state.snapshot().dirty, false); assert.equal(state.snapshot().result.previewId, null);
  assert.equal(await state.apply(), false);
  state.edit('maxTrialCostCents', 151); state.edit('maxTrialCostCents', 150); await state.compare();
  assert.deepEqual(requests.at(-1).body.limits, {}, 'Returning to the original value removes the budget override');
  state.edit('maxTrialCostCents', null); state.edit('learningPriorityPriceCents', null); await state.compare();
  assert.deepEqual(requests.at(-1).body.limits, {}, 'Disabled learning drafts cannot block an ordinary preview or grant an allowance');
  assert.equal(state.snapshot().limits.maxTrialCostCents, null, 'Disabled values are retained until edited or reset');
});

test('Reset preserves an unknown original allowance and Refresh explicitly replaces the captured context', async () => {
  let generation = 0;
  const state = createHeatingExplorerState({ clock: () => now, request: async () => makeResult({
    snapshotId: `context-${++generation}`, controls: [{ key: 'learningTrials', value: generation > 1 },
      { key: 'maxTrialCostCents', value: 150 }, { key: 'learningPriorityPriceCents', value: 15 }],
    learningContext: { remainingAutomaticAllowanceCents: generation === 1 ? null : 25 } }) });
  await state.load(); state.edit('learningTrials', true); state.edit('maxTrialCostCents', 151); state.reset();
  assert.equal(generation, 1);
  assert.equal(state.snapshot().result.learningContext.remainingAutomaticAllowanceCents, null);
  assert.equal(state.snapshot().limits.learningTrials, false);
  await state.load(); state.edit('learningTrials', false); state.reset();
  assert.equal(generation, 2);
  assert.equal(state.snapshot().result.learningContext.remainingAutomaticAllowanceCents, 25);
  assert.equal(state.snapshot().limits.learningTrials, true);
});
test('validation explanation uses complete sentences and does not turn zero observed duration into an execution ban',()=>{
  const text=heatingEvidenceText({initialReady:true,actionValidated:false,validatedReductionHours:0,
    reasons:['awaiting-held-out-thermal-trajectories','awaiting-held-out-tariff-response',
      'awaiting-frozen-advance-cycle-predictions','awaiting-fireplace-response-evidence',
      'trials-require-enabled-budget-and-observed-equipment']});
  assert.match(text,/supports executable plans/);
  assert.match(text,/No reduction duration has been independently validated yet\./);
  assert.match(text,/Validation still being collected: thermal response, requested heating response, advance cycle forecasts, fireplace response\.$/);
  assert.doesNotMatch(text,/awaiting|·|Evidence limits|duration: 0 h|global optimum/);
  assert.match(heatingEvidenceText({actionValidated:true,validatedReductionHours:4}),/Independently validated reduction duration: 4 h\./);
});
const makeResult = (extra = {}) => ({ snapshotId: 'synthetic-snapshot', snapshotAt: now, expiresAt: now + 60_000,
  controls: [{ key: 'maxReductionHours', value: 4 }, { key: 'maxDropC', value: 1.5 }],
  current: { outcomes: { maxIndoorDropC: .7 } }, scenario: { outcomes: { maxIndoorDropC: 1.1 }, schedule: { reductionStart: now, reductionEnd: now + 6 * 3_600_000 } },
  comparison: { additionalBenefitCents: 55, additionalIndoorDropC: .4 }, application: { allowed: true }, ...extra });

test('exploration pins conditions and changes only local values until explicit comparison', async () => {
  const requests = [];
  const state = createHeatingExplorerState({ clock: () => now, request: async (path, body) => {
    requests.push({ path, body }); return makeResult(path.endsWith('/simulate') ? { previewId: 'synthetic-preview' } : {});
  } });
  await state.load(); state.edit('maxReductionHours', 8); state.edit('unknownLimit', 99);
  assert.equal(requests.length, 1);
  assert.deepEqual(state.snapshot().limits, { maxReductionHours: 8, maxDropC: 1.5 });
  await state.compare();
  assert.deepEqual(requests[1], { path: '/api/heating/explorer/simulate', body: {
    snapshotId: 'synthetic-snapshot', limits: { maxReductionHours: 8 },
  } });
  assert.equal(state.snapshot().dirty, false);
  assert.equal(state.snapshot().limits.maxReductionHours, 8, 'server current controls do not reset a hypothetical draft');
  state.reset();
  assert.equal(state.snapshot().dirty, false);
  assert.equal(state.snapshot().result.previewId, null);
  assert.equal(state.snapshot().limits.maxReductionHours, 4);
  assert.equal(requests.length, 2, 'reset is also read only');
});

test('busy requests suppress duplicate calculations and edits', async () => {
  let finish;
  const state = createHeatingExplorerState({ clock: () => now, request: () => new Promise(resolve => { finish = resolve; }) });
  const loading = state.load();
  assert.equal(await state.load(), false);
  state.edit('maxReductionHours', 8);
  assert.deepEqual(state.snapshot().limits, {});
  finish(makeResult()); await loading;
});

test('late comparisons and refreshes retain newer plan freshness and active trial updates', async () => {
  for (const refresh of [false, true]) {
    let finish, calls = 0;
    const state = createHeatingExplorerState({ clock: () => now, request: async () => ++calls === 1
      ? makeResult({ activeTrial: null }) : new Promise(resolve => { finish = resolve; }) });
    await state.load();
    if (refresh) state.markStale();
    const pending = refresh ? state.load() : state.compare();
    state.markStale();
    state.updateTrial({ id: 'newer-approved-cycle', status: 'pending' });
    finish(makeResult({ previewId: 'older-preview', activeTrial: null })); await pending;
    assert.equal(state.snapshot().stale, true, 'A late response cannot erase a newer plan change');
    assert.equal(await state.apply(), false);
    assert.equal(state.snapshot().result.activeTrial.id, 'newer-approved-cycle');
    state.reset();
    assert.equal(state.snapshot().stale, true);
    assert.equal(state.snapshot().result.activeTrial.id, 'newer-approved-cycle');
  }
});

test('a completed Refresh clears an earlier stale indication when no newer plan change arrives', async () => {
  const state = createHeatingExplorerState({ clock: () => now, request: async () => makeResult() });
  await state.load(); state.markStale(); await state.load();
  assert.equal(state.snapshot().stale, false);
});

test('a read that already contains the latest polled selection stays usable instead of requiring another calculation', async () => {
  let release, calls = 0;
  const selected = { phase: 'normal', approvalId: 'synthetic-current', schedule: { reductionStart: now, reductionEnd: now + 3600000 } };
  const state = createHeatingExplorerState({ clock: () => now, request: async () => ++calls === 1 ? makeResult()
    : new Promise(resolve => { release = resolve; }) });
  await state.load();
  const reading = state.load();
  state.markStale(selected);
  release(makeResult({ current: selected })); await reading;
  assert.equal(state.snapshot().stale, false);
  assert.deepEqual(state.snapshot().result.current, selected);
});

test('one Calculate action refreshes a source-invalidated comparison and recalculates the preserved draft once', async () => {
  const requests = []; let reads = 0, comparisons = 0;
  const state = createHeatingExplorerState({ clock: () => now, request: async (path, body) => {
    requests.push({ path, body });
    if (path.endsWith('/simulate')) {
      comparisons++;
      return makeResult({ snapshotId: body.snapshotId, previewId: 'synthetic-reviewed',
        application: { allowed: comparisons > 1, needsRefresh: comparisons === 1 } });
    }
    return makeResult({ snapshotId: 'synthetic-capture-' + ++reads, previewId: null });
  } });
  await state.load(); state.edit('maxReductionHours', 8);
  assert.equal(await state.compare(), true);
  assert.equal(reads, 2); assert.equal(comparisons, 2);
  assert.equal(state.snapshot().stale, false);
  assert.equal(state.snapshot().limits.maxReductionHours, 8);
  assert.equal(requests[3].body.snapshotId, 'synthetic-capture-2');
  assert.deepEqual(requests[3].body.limits, { maxReductionHours: 8 });
  assert(!requests.some(request => request.path.endsWith('/apply')), 'Recalculation cannot silently approve a changed opportunity');
});

test('a late read cannot restore private comparison data after sign-out', async () => {
  let finish;
  const state = createHeatingExplorerState({ clock: () => now, request: () => new Promise(resolve => { finish = resolve; }) });
  const loading = state.load(); state.clear(); finish(makeResult());
  assert.equal(await loading, false);
  assert.equal(state.snapshot().result, null);
  assert.equal(state.snapshot().busy, false);
});

test('edited and expired previews cannot be applied and expiration does not shift the reference', async () => {
  let clock = now;
  const requests = [];
  const state = createHeatingExplorerState({ clock: () => clock, request: async (path, body) => {
    requests.push({ path, body }); return makeResult({ previewId: 'synthetic-preview' });
  } });
  await state.load(); state.edit('maxReductionHours', 6);
  assert.equal(await state.apply(), false);
  await state.compare(); clock += 60_001;
  assert.equal(state.snapshot().stale, true);
  assert.equal(await state.apply(), false);
  assert.equal(await state.compare(), false);
  assert.equal(state.snapshot().result.snapshotAt, now);
  assert.equal(requests.length, 4, 'An expired capture has one bounded read retry, never another expired simulation');
});

test('failed refresh retains the draft while withdrawing previous execution eligibility', async () => {
  let calls = 0;
  const state = createHeatingExplorerState({ clock: () => now, request: async () => {
    if (calls++) throw Object.assign(new Error('sensitive household detail'), { status: 503 });
    return makeResult({ previewId: 'synthetic-preview' });
  } });
  await state.load(); state.edit('maxReductionHours', 8);
  assert.equal(await state.load(), false);
  assert.equal(state.snapshot().limits.maxReductionHours, 8);
  assert.equal(state.snapshot().result.snapshotId, 'synthetic-snapshot');
  assert.equal(state.snapshot().stale, true);
  assert.equal(await state.apply(), false);
  assert(!state.snapshot().message.includes('sensitive'));
});

test('approval automatically loads its selected plan while preserving the receipt and edited limits', async () => {
  const requests = []; let clock = now, approved = false;
  const trial = { id: 'synthetic-trial', status: 'pending' };
  const state = createHeatingExplorerState({ clock: () => clock, request: async (path, body) => {
    requests.push({ path, body });
    if (path.endsWith('/apply')) { approved = true; return { activeTrial: trial }; }
    return makeResult({ previewId: approved ? null : 'synthetic-preview', expiresAt: now + 2 * 86400_000,
      ...(approved ? { current: { approvalId: trial.id }, activeTrial: trial } : {}) });
  } });
  await state.load(); state.edit('maxReductionHours', 8); await state.compare();
  assert.equal(await state.apply(), true);
  assert.deepEqual(requests[2], { path: '/api/heating/explorer/apply', body: { previewId: 'synthetic-preview' } });
  assert.deepEqual(requests[3], { path: '/api/heating/explorer', body: undefined });
  assert.equal(state.snapshot().result.activeTrial.status, 'pending');
  assert.equal(state.snapshot().result.current.approvalId, trial.id);
  assert.equal(state.snapshot().limits.maxReductionHours, 8);
  assert.equal(state.snapshot().stale, false);
  assert.equal(await state.apply(), false, 'a completed submission cannot be sent again');
  assert.match(state.snapshot().receipt.message, /approved/);
  clock = now + 86400_000; assert.equal(state.snapshot().receipt, null);
});

test('a failed automatic read retains successful approval and fences the old capture against another approval', async () => {
  let approved = false;
  const state = createHeatingExplorerState({ clock: () => now, request: async path => {
    if (path.endsWith('/apply')) { approved = true; return { activeTrial: { id: 'synthetic-trial', status: 'pending' } }; }
    if (approved) throw Object.assign(new Error('synthetic read failure'), { status: 503 });
    return makeResult({ previewId: 'synthetic-preview', current: { approvalId: null } });
  } });
  await state.load();
  assert.equal(await state.apply(), true, 'A failed read must not turn a committed approval into a failed command');
  assert.equal(state.snapshot().result.activeTrial.id, 'synthetic-trial');
  assert.equal(state.snapshot().result.current.approvalId, null);
  assert.equal(state.snapshot().stale, true);
  assert.equal(state.snapshot().error, true);
  assert.match(state.snapshot().receipt.message, /approved/);
  assert.equal(state.snapshot().receipt.error, undefined);
  assert.equal(await state.apply(), false);
});

test('uncertain approval cannot be blindly retried and does not claim success', async () => {
  const state = createHeatingExplorerState({ clock: () => now, request: async path => {
    if (path.endsWith('/apply')) throw new TypeError('connection lost');
    return makeResult({ previewId: 'synthetic-preview' });
  } });
  await state.load(); assert.equal(await state.apply(), false);
  assert.equal(state.snapshot().stale, true);
  assert.equal(state.snapshot().receipt.error, true);
  assert.match(state.snapshot().message, /not be confirmed/);
  assert.equal(await state.apply(), false);
});

test('a stale server rejection retains the frozen comparison and requests refresh', async () => {
  const state = createHeatingExplorerState({ clock: () => now, request: async path => {
    if (path.endsWith('/simulate')) throw Object.assign(new Error('internal stale state'), { status: 409 });
    return makeResult();
  } });
  await state.load(); state.edit('maxReductionHours', 8);
  assert.equal(await state.compare(), false);
  assert.match(state.snapshot().message, /Refresh conditions/);
  assert.equal(state.snapshot().stale, true);
  assert.equal(state.snapshot().limits.maxReductionHours, 8);
});

test('cancel is limited to a pending or running cycle and leaves restoration visible', async () => {
  const requests = []; let cancelled = false;
  const state = createHeatingExplorerState({ clock: () => now, request: async (path, body) => {
    requests.push({ path, body });
    if (path.endsWith('/cancel')) cancelled = true;
    return path.endsWith('/cancel') ? { activeTrial: { id: 'synthetic-cycle', status: 'cancelled' } }
      : makeResult({ activeTrial: { id: 'synthetic-cycle', status: cancelled ? 'cancelled' : 'running' } });
  } });
  assert.equal(await state.cancel(), false);
  await state.load(); assert.equal(await state.cancel(), true);
  assert.deepEqual(requests[1], { path: '/api/heating/explorer/cancel', body: { approvalId: 'synthetic-cycle' } });
  assert.deepEqual(requests[2], { path: '/api/heating/explorer', body: undefined });
  assert.match(state.snapshot().receipt.message, /recovery and restoration still continue/);
  assert.equal(await state.cancel(), false);
});

test('late dashboard polls cannot undo a confirmed approval or cancellation', async () => {
  const approved = { id: 'synthetic-new', status: 'pending', approvedAt: now };
  let current = null;
  const state = createHeatingExplorerState({ clock: () => now, request: async path => {
    if (path.endsWith('/apply')) current = approved;
    if (path.endsWith('/cancel')) current = { ...approved, status: 'cancelled', endedAt: now + 1 };
    return /\/(apply|cancel)$/.test(path) ? { activeTrial: current }
      : makeResult({ previewId: current ? null : 'synthetic-preview', activeTrial: current });
  } });
  await state.load(); await state.apply();
  state.updateTrial(null);
  state.updateTrial({ id: 'synthetic-old', status: 'cancelled', approvedAt: now - 1000, endedAt: now - 500 });
  assert.deepEqual(state.snapshot().result.activeTrial, approved);
  await state.cancel(); state.updateTrial(approved);
  assert.equal(state.snapshot().result.activeTrial.status, 'cancelled');
  assert.equal(state.snapshot().result.previewId, null);
});

test('replacement confirmation explicitly revokes only the unused approval after the new approval succeeds', () => {
  assert.match(heatingApprovalText({ application: { replacesApprovalId: 'synthetic-old' } }), /replaces.*not started.*only if this new approval succeeds/);
});

const cycleSchedule = (from, hours) => ({ preheatStart: from, preheatEnd: from, reductionStart: from, reductionEnd: from + hours * 3_600_000 });
const card = (metrics, label) => metrics.find(metric => metric.label === label);

test('a missing total says why instead of showing a partial figure', () => {
  const schedule = cycleSchedule(now, 4);
  for (const [reason, text] of [['indoor-observation-gap', /Indoor temperature readings were missing/], ['recorded-part-unavailable', /could not be read/], ['synthetic-unlisted', /evidence of this cycle is incomplete/]]) {
    const metrics = heatingForecastMetrics({ current: { schedule, total: { available: false, reason } } });
    assert.equal(metrics.length, 1); assert.equal(metrics[0].value, 'Unavailable'); assert.match(metrics[0].detail, text);
  }
  const missing = heatingComparisonMetrics({ current: {}, scenario: { schedule, total: { available: false, reason: 'missing-forecast' } } });
  assert.match(missing[0].detail, /forecasts are missing/);
});

test('ranges name a saving, an extra cost, or both when they cross zero', () => {
  const schedule = cycleSchedule(now, 4);
  const range = options => heatingForecastMetrics({ current: { schedule, total: cycleTotalFixture({ schedule, ...options }) } })[0];
  assert.match(range({ savingCents: 46, lowCents: 16, highCents: 97 }).explain, /^Likely range: €0\.16 to €0\.97 saving\./);
  assert.match(range({ savingCents: 10, lowCents: -4, highCents: 30 }).explain, /^Likely range: €0\.04 extra cost to €0\.30 saving\./);
  const loss = range({ savingCents: -148, lowCents: -162, highCents: -120, savingWithHeaterCents: -170 });
  assert.deepEqual([loss.label, loss.value], ['Total extra cost', '€1.48']);
  assert.match(loss.explain, /^Likely range: €1\.20 to €1\.62 extra cost\./);
  assert.match(loss.explain, /needs the electric heater \(about 0\.9 kWh\): €1\.70 extra cost/);
});

test('actual cycle updates leave pinned forecasts and hypothetical edits intact', async () => {
  const state = createHeatingExplorerState({ clock: () => now, request: async () => makeResult({ activeTrial: { id: 'one', status: 'pending' } }) });
  await state.load(); state.edit('maxReductionHours', 8);
  const frozen = state.snapshot().result.scenario;
  state.updateTrial({ id: 'one', status: 'running' });
  assert.equal(state.snapshot().result.activeTrial.status, 'running');
  assert.equal(state.snapshot().limits.maxReductionHours, 8);
  assert.equal(state.snapshot().result.scenario, frozen);
  state.updateTrial({ id: 'one', status: 'completed', outcome: { profitCents: 12 } });
  assert.equal(state.snapshot().result.activeTrial.outcome.profitCents, 12);
  assert.equal(state.snapshot().dirty, true);
});

test('unknown uncertainty breaks the chart allowance without becoming zero certainty', () => {
  const points = [0, 0, null, .3, .4, -1, .5, NaN, .6, .7]
    .map((uncertaintyC, index) => ({ at: now + index * 900_000, indoorC: 21, uncertaintyC }));
  const bands = heatingUncertaintyBands(points);
  assert.deepEqual(bands.map(band => band.map(point => point.uncertaintyC)), [[0, 0], [.3, .4], [.6, .7]]);
  assert.deepEqual(heatingUncertaintyBands(points.map(point => ({ ...point, uncertaintyC: null }))), []);
  assert.deepEqual(heatingUncertaintyBands([{ ...points[0], indoorC: null }, points[1]]), []);
});


test('cycle approval explains paid trials, modeled extra cost and its separate control authority',()=>{
  const text=heatingApprovalText({controls:[{key:'maxTrialCostCents',value:150}],learningContext:{allowanceBasis:'reviewed-one-cycle'},scenario:{trial:true,
    total:{available:true,savingCents:-25},trialExposureCents:40,outcomes:{maxIndoorDropC:1.25}}});
  assert.match(text,/extra cost.*€0.25/);assert.match(text,/modeled extra cost €0.40.*€1.50/);
  assert.match(text,/drop below the Normal reference: 1.25 °C/);assert.match(text,/even if Home automation is paused or disabled/);
  assert.match(text,/saved choices and configured defaults stay unchanged/);
});


test('refresh retains explicit draft values while updating untouched defaults and withdrawing approval',async()=>{
  let generation=0;
  const state=createHeatingExplorerState({clock:()=>now,request:async()=>makeResult({snapshotId:`draft-${++generation}`,
    controls:[{key:'maxReductionHours',value:generation===1?4:6},{key:'maxDropC',value:1.5},
      {key:'savingsStrategy',value:'balanced'},{key:'minimumHomeBenefitCents',value:0,usesStrategyDefault:true},
      {key:'homeDiscomfortCentsPerDegreeSquaredHour',value:0,usesStrategyDefault:true}],previewId:null})});
  await state.load();state.edit('maxDropC',2);state.edit('savingsStrategy','gentle');state.edit('minimumHomeBenefitCents',0);
  await state.load({preserveDraft:true});const draft=state.snapshot();
  assert.equal(draft.limits.maxDropC,2);assert.equal(draft.limits.maxReductionHours,6);
  assert.equal(draft.limits.savingsStrategy,'gentle');assert.equal(draft.limits.minimumHomeBenefitCents,0);
  assert.equal(draft.limits.homeDiscomfortCentsPerDegreeSquaredHour,0);
  assert.equal(draft.dirty,true);assert.equal(draft.stale,false);assert.equal(await state.apply(),false);
  state.reset();assert.equal(state.snapshot().limits.maxDropC,1.5);
  assert.equal(state.snapshot().limits.savingsStrategy,'balanced');
});

test('a running cycle and a scenario show the same whole-cycle figures, each beside the other', () => {
  const H = 3_600_000, start = Date.parse('2026-12-14T12:00:00Z'), capture = start + .5 * H, forecastEndAt = Date.parse('2026-12-15T22:00:00Z');
  const currentSchedule = cycleSchedule(start, 8), scenarioSchedule = cycleSchedule(start + 26 * H, 6);
  const current = { origin: 'selected', phase: 'reduction', schedule: currentSchedule, inProgress: true, treatmentStartAt: start,
    total: cycleTotalFixture({ schedule: currentSchedule, through: capture, savingCents: 39, soFarCents: 8, recoveredAt: start + 14 * H, forecastEndAt }) };
  const scenario = { origin: 'recalculated', schedule: scenarioSchedule,
    total: cycleTotalFixture({ schedule: scenarioSchedule, through: capture, savingCents: 7, soFarCents: 8, recoveredAt: null, forecastEndAt, startAt: start }) };
  const result = { snapshotAt: capture, changedKeys: [], currentDiffersFromRecalculation: true, current, scenario, refreshedCurrent: scenario,
    comparison: { changed: true, additionalBenefitCents: -32 } };
  assert.equal(heatingPlanOverview(result).headline, 'Reduction is under way until 14 Dec, 22:00.');
  const forecast = heatingForecastMetrics(result), compared = heatingComparisonMetrics(result);
  const labels = ['Total saving', 'Electricity for heating', 'Lowest indoor average', 'Back to Normal'];
  assert.deepEqual(forecast.map(metric => metric.label), labels);
  assert.deepEqual(compared.map(metric => metric.label), labels, 'Both sections read alike');
  assert.deepEqual([forecast[0].value, forecast[0].detail], ['€0.39', '€0.08 saving so far; the rest is forecast to save €0.31.']);
  assert.deepEqual([forecast[1].value, forecast[1].detail], ['12.2 kWh', 'Normal 12.0 kWh over the same 14 h, 0.2 kWh more.']);
  assert.match(forecast[1].explain, /Recorded so far: 5\.1 kWh, beside 6\.4 kWh with Normal heating/);
  assert.deepEqual([forecast[2].value, forecast[2].detail], ['21.0 °C', '21.6 °C at the start, 0.6 °C lower.']);
  assert.match(forecast[2].explain, /^Forecast for 14 Dec, 22:00\.\n\nThe Normal reference is 21\.4 °C/);
  assert.deepEqual([forecast[3].value, forecast[3].detail], ['About Tue 04:00', '1.8 kWh of heat still to repay.']);
  assert.deepEqual([compared[0].value, compared[0].detail], ['€0.07', 'Current plan €0.39 saving.']);
  assert.match(compared[1].detail, /Current plan 0\.2 kWh more than Normal\.$/, 'Cycles of different length compare by their difference');
  assert.deepEqual([compared[3].value, compared[3].detail], ['After Wed 00:00', 'Current plan about Tue 04:00.']);
  assert.equal(heatingComparisonDifference(result).value, '€0.32 more expensive than the current plan');
  assert.match(heatingFreshCalculationNote(result), /would choose reduction 15 Dec, 16:00 – 22:00\. A running cycle is not replaced\./);
  const planned = { ...current, inProgress: false, phase: 'normal' };
  assert.match(heatingFreshCalculationNote({ ...result, current: planned }), /Until it starts, an accepted savings cycle moves when another choice is at least one cent better/);
  assert.match(heatingFreshCalculationNote({ ...result, current: { ...planned, trial: true } }), /An accepted learning trial keeps its times/);
  const summary = heatingComparisonSummary(result);
  assert.match(summary, /^Current plan: reduction 14 Dec, 14:00 – 22:00, under way\. Your scenario: reduction 15 Dec, 16:00 – 22:00\. Both totals include what the running cycle has already recorded\./);
  assert.match(summary, /Choosing the scenario would end the running reduction at the capture time\.$/);
});

test('a cycle whose heat has been repaid shows its final figures while the controller still confirms recovery', () => {
  const H = 3_600_000, start = Date.parse('2026-12-14T12:00:00Z'), schedule = cycleSchedule(start, 6), capture = start + 18 * H;
  const current = { origin: 'selected', phase: 'recovery', inProgress: true, treatmentStartAt: start, schedule,
    total: cycleTotalFixture({ schedule, through: capture, savingCents: 46, soFarCents: 46, settled: true, recoveredAt: start + 8 * H }) };
  const nextSchedule = cycleSchedule(start + 22 * H, 8);
  const scenario = { origin: 'recalculated', separateCycle: true, schedule: nextSchedule, total: cycleTotalFixture({ schedule: nextSchedule, savingCents: 29 }) };
  const result = { snapshotAt: capture, changedKeys: [], currentDiffersFromRecalculation: true, current, scenario, refreshedCurrent: scenario,
    comparison: { changed: true, additionalBenefitCents: 29 } };
  assert.equal(heatingPlanOverview(result).headline,
    'The withheld heat was repaid by 14 Dec, 22:00. Heating is back to Normal; a new cycle can start once the controller confirms the recovery.');
  assert.deepEqual(heatingComparisonDifference(result), { value: 'The next cycle saves €0.29', detail: 'A fresh calculation with unchanged limits. The current cycle is not included.' });
  const next = heatingComparisonMetrics(result);
  assert.deepEqual([next[0].value, next[0].detail], ['€0.29', 'Forecast for the whole cycle.']);
  assert.ok(next.every(metric => !/Current plan/.test(metric.detail)), 'A finished cycle is not an alternative to the next one');
  assert.match(next[1].detail, /over the same 10 h/);
  const recovering = { ...current, total: { ...current.total, recovery: { status: 'estimated', at: capture + H } } };
  assert.equal(heatingPlanOverview({ current: recovering }).headline, 'The reduction ended at 14 Dec, 20:00. Recovery to Normal heating is under way.');
  assert.match(heatingComparisonSummary({ ...result, current: recovering }), /^Current plan: recovering after reduction .*would follow the current recovery\.$/);
  const metrics = heatingForecastMetrics(result);
  assert.deepEqual([metrics[0].value, metrics[0].detail], ['€0.46', 'Final: the withheld heat has been repaid.']);
  assert.match(metrics[1].explain, /Recorded: 5\.1 kWh.*The other 7\.1 kWh is the estimated electricity for the last small temperature difference/s);
  const back = card(metrics, 'Back to Normal');
  assert.equal(back.value, 'Mon 22:00');
  assert.match(back.explain, /Recovery normally ends here.*still reports a heat deficit/);
  assert.match(heatingFreshCalculationNote(result), /^Next opportunity:.*€0\.29.*A new cycle can follow once the controller confirms the recovery\./);
  const summary = heatingComparisonSummary(result);
  assert.match(summary, /^Current plan: reduction 14 Dec, 14:00 – 20:00, heat repaid\. Your scenario: reduction 15 Dec, 12:00 – 20:00\./);
  assert.match(summary, /The scenario’s cycle could start once the controller confirms the recovery\.$/);
});

test('durations use whole minutes and chart ticks fall on whole Finnish local hours', () => {
  assert.deepEqual([.75, 8, 1.5, 0, NaN].map(heatingDuration), ['45 min', '8 h', '1 h 30 min', '0 min', 'Unavailable']);
  const H = 3_600_000, start = Date.parse('2026-12-14T13:44:00Z'), end = Date.parse('2026-12-15T22:00:00Z');
  const ticks = heatingTimeTicks(start, end, 6);
  assert.ok(ticks.length >= 2 && ticks.length <= 6);
  const local = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Helsinki', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const hours = ticks.map(at => local.format(at));
  assert.ok(hours.every(text => text.endsWith(':00')), hours.join());
  assert.equal(new Set(ticks.slice(1).map((at, index) => at - ticks[index])).size, 1, 'equal spacing');
  assert.ok(ticks[0] >= start && ticks.at(-1) <= end);
  assert.deepEqual(heatingTimeTicks(end, start), []);
  assert.equal(heatingTimeTicks(start, start + 3 * H, 6).length, 3);
});

test('a capture that went stale during calculation is recalculated once before it is reported', async () => {
  let reads = 0;
  const state = createHeatingExplorerState({ clock: () => now, request: async () => {
    reads++; return makeResult({ application: { allowed: false, reason: 'Compare a scenario before applying it.', needsRefresh: reads === 1 } });
  } });
  assert.equal(await state.load(), true);
  assert.equal(reads, 2);
  assert.equal(state.snapshot().stale, false);
  let always = 0;
  const persistent = createHeatingExplorerState({ clock: () => now, request: async () => {
    always++; return makeResult({ application: { allowed: false, needsRefresh: true } });
  } });
  await persistent.load();
  assert.equal(always, 2, 'one bounded retry');
  assert.equal(persistent.snapshot().stale, true);
  assert.match(persistent.snapshot().message, /Conditions changed during calculation/);
});

test('normal operation without a cycle shows its forecast cost and no recovery card', () => {
  const normal = { origin: 'normal', evaluationStartAt: now, evaluationEndAt: now + 24 * 3_600_000,
    outcomes: { costCents: 250, electricityKwh: 12, maxIndoorDropC: 0, coldestIndoor: { valueC: 21.5, referenceC: 21.4, at: now } } };
  const result = { current: { ...normal, origin: 'selected', schedule: null }, normal };
  assert.match(heatingPlanOverview(result).headline, /No preheat or reduction is planned/);
  const metrics = heatingForecastMetrics(result);
  assert.deepEqual(metrics.map(metric => [metric.label, metric.value]), [['Forecast heating cost', '€2.50'],
    ['Electricity for heating', '12.0 kWh'], ['Lowest indoor average', '21.5 °C']]);
  assert.match(metrics[2].detail, /The Normal reference is 21\.4 °C/);
  const compared = heatingComparisonMetrics({ ...result, scenario: normal });
  assert.deepEqual([compared[0].value, compared[0].detail], ['€0.00', 'No cycle: Normal heating throughout.']);
  assert.equal(heatingFreshCalculationNote(result), '');
});
