import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeatingExplorerState, heatingComparisonMetrics, heatingComparisonSummary, heatingPlanOverview, heatingForecastMetrics, heatingFreshCalculationNote, heatingDuration, heatingTimeTicks, heatingUncertaintyBands, heatingEvidenceText, heatingApprovalText, heatingTrialDetails } from '../chart/heating-explorer.js';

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
      ['Recovery cost forecast error', '€0.00'], ['Cost uncertainty', 'Unavailable'],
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
test('comparison labels distinguish unchanged-limit replanning and suppress rounded signed zero', () => {
  for (const change of [-.0001, .0001, -0]) {
    const metrics = heatingComparisonMetrics({ changedKeys: [], currentDiffersFromRecalculation: true,
      current: { outcomes: { maxIndoorDropC: .2 } }, scenario: { trial: true, outcomes: { maxIndoorDropC: .2 } },
      comparison: { additionalBenefitCents: -.01, additionalIndoorDropC: change } });
    assert.equal(metrics[0].value, '€0.00');
    assert.match(metrics[0].detail, /Fresh calculation with unchanged limits/);
    assert.match(metrics[3].detail, /change 0 °C\.$/);
    assert.doesNotMatch(metrics[4].detail, /reviewed/);
  }
  assert.equal(heatingComparisonMetrics({ comparison: { additionalBenefitCents: -8 } })[0].value, '−€0.08');
  assert.equal(heatingComparisonMetrics({ comparison: { additionalBenefitCents: 151 } })[0].value, '+€1.51');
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

test('comparison cards preserve negative savings and unknown average predictions', () => {
  const metrics = heatingComparisonMetrics(makeResult({ comparison: { additionalBenefitCents: -25, additionalIndoorDropC: .4 } }));
  assert.equal(metrics[0].value, '−€0.25');
  assert.equal(metrics[3].value, '1.1 °C');
  assert.equal(metrics[4].value, '6 h');
  const missing = heatingComparisonMetrics({ current: { outcomes: null }, scenario: { outcomes: null }, comparison: {} });
  assert.equal(missing[0].value, 'Unavailable');
  assert.equal(missing[3].value, 'Unavailable');
  assert.equal(missing[4].value, 'No reduction');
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


test('cycle approval explains paid trials, modeled exposure and its separate control authority',()=>{
  const text=heatingApprovalText({controls:[{key:'maxTrialCostCents',value:150}],learningContext:{allowanceBasis:'reviewed-one-cycle'},scenario:{trial:true,
    estimatedBenefitCents:-25,trialExposureCents:40,outcomes:{maxIndoorDropC:1.25}}});
  assert.match(text,/extra cost.*€0.25/);assert.match(text,/exposure €0.40.*€1.50/);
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

test('a running cycle compared with a later fresh choice names both cycles and what each figure covers', () => {
  const H = 3_600_000, start = Date.parse('2026-12-14T12:00:00Z'), capture = start + .5 * H, end = Date.parse('2026-12-15T22:00:00Z');
  const cycle = (from, hours) => ({ preheatStart: from, preheatEnd: from, reductionStart: from, reductionEnd: from + hours * H, roomBoostC: 0 });
  const outcomes = (drop, kwh) => ({ maxIndoorDropC: drop, electricityKwh: kwh, auxiliaryKwh: 0, terminalKwh: 0, costCents: 400,
    coldestIndoor: { valueC: 21.42 - drop, referenceC: 21.42, at: end } });
  const current = { origin: 'selected', phase: 'reduction', schedule: cycle(start, 8), inProgress: true, treatmentStartAt: start,
    evaluationStartAt: capture, evaluationEndAt: end, estimatedBenefitCents: 39, lowerBenefitCents: 30, outcomes: outcomes(.25, 20),
    phases: [{ phase: 'reduction', start, end: start + 8 * H }, { phase: 'recovery', start: start + 8 * H, end: null, completion: 'measured' }] };
  const scenario = { origin: 'recalculated', schedule: cycle(start + 26 * H, 6), evaluationStartAt: capture, evaluationEndAt: end,
    estimatedBenefitCents: 7, lowerBenefitCents: 3, outcomes: outcomes(.19, 16),
    phases: [{ phase: 'recovery', start: start + 32 * H, end: null, completion: 'beyond-forecast' }] };
  const result = { snapshotAt: capture, changedKeys: [], currentDiffersFromRecalculation: true, current, scenario, refreshedCurrent: scenario,
    normal: { origin: 'normal', outcomes: outcomes(0, 21.3) }, comparison: { changed: true, additionalBenefitCents: -32, additionalIndoorDropC: -.06 } };
  const overview = heatingPlanOverview(result);
  assert.equal(overview.headline, 'Reduction is under way until 14 Dec, 22:00.');
  const forecast = heatingForecastMetrics(result);
  assert.deepEqual(forecast.map(metric => metric.label), ['Saving vs Normal heating', 'Lowest indoor average', 'Space-heating electricity', 'Recovery to Normal']);
  assert.equal(forecast[0].value, '€0.39');
  assert.equal(forecast[0].detail, 'Forecast 14 Dec, 14:30 – 16 Dec, 00:00. This cycle began 14 Dec, 14:00; its hours before 14 Dec, 14:30 are not in these figures. The whole cycle is assessed after recovery. Adverse case: €0.30 saving.');
  assert.match(forecast[1].detail, /0\.25 °C below the 21\.42 °C Normal reference/);
  assert.match(forecast[2].detail, /Normal heating 21\.3 kWh over the same period/);
  assert.equal(forecast[3].value, 'After the reduction');
  assert.match(forecast[3].detail, /confirmed from measured indoor temperature and stored heat, not re-forecast/);
  assert.match(heatingFreshCalculationNote(result), /would choose reduction 15 Dec, 16:00 – 22:00, saving €0\.07 against Normal heating/);
  const summary = heatingComparisonSummary(result);
  assert.match(summary, /^Current plan: reduction 14 Dec, 14:00 – 22:00, under way\. Your scenario: reduction 15 Dec, 16:00 – 22:00\./);
  assert.match(summary, /Choosing the scenario would end the running reduction at the capture time\.$/);
  const metrics = heatingComparisonMetrics(result);
  assert.equal(metrics[0].value, '−€0.32');
  assert.equal(metrics[0].primary, true);
  assert.deepEqual(metrics.slice(1, 3).map(metric => [metric.label, metric.value]),
    [['Your scenario: saving vs Normal heating', '€0.07'], ['Current plan: saving vs Normal heating', '€0.39']]);
  assert.equal(metrics[1].detail, 'Adverse case: €0.03 saving.');
  assert.match(metrics[2].detail, /^Under way\. This cycle began 14 Dec, 14:00; its hours before 14 Dec, 14:30 are not in these figures/);
  assert.match(metrics[4].detail, /^Current plan 8 h\./);
  // A loss is named as extra cost instead of a negative saving.
  const losing = heatingForecastMetrics({ ...result, current: { ...current, estimatedBenefitCents: -148 } });
  assert.equal(losing[0].label, 'Extra cost vs Normal heating');
  assert.equal(losing[0].value, '€1.48');
});

test('a cycle in recovery is described as recovering, and a fresh choice is the next opportunity rather than a replacement', () => {
  const H = 3_600_000, start = Date.parse('2026-12-14T12:00:00Z'), capture = start + 1.75 * H, end = Date.parse('2026-12-15T22:00:00Z');
  const reductionEnd = start + .75 * H;
  const current = { origin: 'selected', phase: 'recovery', inProgress: true, treatmentStartAt: start,
    schedule: { preheatStart: start, preheatEnd: start, reductionStart: start, reductionEnd },
    treatmentEnded: true,
    evaluationStartAt: capture, evaluationEndAt: end, estimatedBenefitCents: null, lowerBenefitCents: null,
    outcomes: { maxIndoorDropC: 0, electricityKwh: 20.2, auxiliaryKwh: .27, costCents: 405 },
    phases: [{ phase: 'reduction', start, end: reductionEnd }, { phase: 'recovery', start: reductionEnd, end: null, completion: 'measured' }] };
  const scenario = { origin: 'recalculated', evaluationStartAt: capture, evaluationEndAt: end, estimatedBenefitCents: 29, lowerBenefitCents: 7,
    schedule: { preheatStart: start + 4 * H, preheatEnd: start + 4 * H, reductionStart: start + 4 * H, reductionEnd: start + 12 * H },
    outcomes: { maxIndoorDropC: .07 }, phases: [{ phase: 'recovery', start: start + 12 * H, end: start + 15 * H, completion: 'estimated' }] };
  const result = { snapshotAt: capture, changedKeys: [], currentDiffersFromRecalculation: true, current, scenario, refreshedCurrent: scenario,
    comparison: { changed: true, additionalBenefitCents: 29, additionalIndoorDropC: .07 } };
  assert.equal(heatingPlanOverview(result).headline, 'The reduction ended at 14 Dec, 14:45. Recovery to Normal heating is under way.');
  const forecast = heatingForecastMetrics(result);
  // A forecast from now starts after the reduction, so it is never the cycle's result.
  assert.deepEqual([forecast[0].label, forecast[0].value], ['Cycle result vs Normal heating', 'After recovery']);
  assert.match(forecast[0].detail, /^The cycle began 14 Dec, 14:00\. Its whole saving or extra cost, including recovery, is assessed/);
  assert.match(forecast[2].detail, /^Forecast 14 Dec, 15:45 – 16 Dec, 00:00\. Includes 0\.27 kWh allowed for the electric heater during recovery\./);
  assert.equal(forecast.at(-1).value, 'Under way');
  const note = heatingFreshCalculationNote(result);
  assert.match(note, /^Next opportunity: a fresh calculation with the same limits would choose reduction 14 Dec, 18:00 – 15 Dec, 02:00, saving €0\.29/);
  assert.match(note, /A new cycle can follow once this recovery has finished\./);
  assert.doesNotMatch(note, /stays selected/);
  const summary = heatingComparisonSummary(result);
  assert.match(summary, /^Current plan: recovering after reduction 14 Dec, 14:00 – 14:45\. Your scenario: reduction 14 Dec, 18:00 – 15 Dec, 02:00\./);
  assert.match(summary, /The scenario’s cycle would follow the current recovery\.$/);
  assert.doesNotMatch(summary, /end the running|already running/);
  const metrics = heatingComparisonMetrics(result);
  assert.deepEqual([metrics[2].label, metrics[2].value], ['Current plan: cycle result vs Normal heating', 'After recovery']);
  assert.match(metrics[2].detail, /^Recovery under way\./);
  assert.equal(metrics[4].detail, 'Current plan 45 min. A maximum is permission, not a requested duration.');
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
  assert.deepEqual(metrics.map(metric => [metric.label, metric.value]), [['Forecast space-heating cost', '€2.50'],
    ['Lowest indoor average', '21.5 °C'], ['Space-heating electricity', '12 kWh']]);
  assert.match(metrics[1].detail, /At or above the 21\.4 °C Normal reference/);
  assert.equal(heatingFreshCalculationNote(result), '');
});
