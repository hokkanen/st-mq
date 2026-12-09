import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/storage/store.js';
import { chartRange, getChartData } from '../src/app/chart-data.js';
import { getHeatingBenefit } from '../src/app/chart-heating-benefit.js';
import { createChartService } from '../src/app/chart-service.js';

const HOUR = 3_600_000;
const date = '2026-09-08';
const range = chartRange({ startDate: date, now: Date.parse('2026-09-09T12:00:00Z') });
const now = range.to + HOUR;
function save(store, id, changes = {}, input = 'providers') {
  const cycle = { id: `synthetic-${id}`, status: 'completed', startedAt: range.from + HOUR,
    endedAt: range.from + 3 * HOUR,
    assessment: { profitCents: 125, uncertaintyCents: 25, referenceCostCents: 300,
      actualSpaceHeatingCostCents: 175, basis: 'estimated-space-heating-execution-and-reference' }, ...changes };
  store.cycle(input, cycle);
  return cycle;
}
function summary(store, changes = {}) { return getHeatingBenefit({ store, input: 'providers', range, now, ...changes }); }

test('heating model totals full cycles by completion date, with exact range and input boundaries', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  save(store, 'earlier-start', { startedAt: range.from - 4 * HOUR, endedAt: range.from });
  save(store, 'today');
  save(store, 'too-early', { startedAt: range.from - 2 * HOUR, endedAt: range.from - 1 });
  save(store, 'next-day', { endedAt: range.to });
  save(store, 'another-input', {}, 'simulated');
  const before = store.cycles({ input: 'providers' });
  const result = summary(store);
  assert.equal(result.status, 'estimated');
  assert.equal(result.valueEuro, 2.5);
  assert.deepEqual(result.counts, { assessed: 2, completed: 2, unassessed: 0, incomplete: 0, active: 0, startedBeforeSelection: 1 });
  assert.equal(result.selectionBasis, 'cycles-completed-in-range');
  assert.equal(result.firstStartedAt, range.from - 4 * HOUR);
  assert.equal(result.lastEndedAt, range.from + 3 * HOUR);
  assert.deepEqual(result.estimateRange, { lowerEuro: 2, upperEuro: 3 });
  assert.equal(result.referenceCostEuro, 6);
  assert.equal(result.actualSpaceHeatingCostEuro, 3.5);
  assert.deepEqual(store.cycles({ input: 'providers' }), before, 'Summaries never alter stored assessments or frozen history');
  assert(!JSON.stringify(result).includes('synthetic-'), 'Private cycle identifiers are not returned');
});

test('recent benefit reads seek completion and active indexes while retaining arbitrarily old cycle starts', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  const old = range.from - 10 * 365 * 24 * HOUR;
  save(store, 'long-completed', { startedAt: old, endedAt: range.from });
  save(store, 'long-incomplete', { startedAt: old, endedAt: range.from + HOUR, status: 'incomplete' });
  save(store, 'long-active', { startedAt: old, endedAt: null, status: 'active' });
  save(store, 'old-outcome', { startedAt: old, endedAt: old + HOUR });
  save(store, 'future-start', { startedAt: now + HOUR, endedAt: null, status: 'active' });
  const excluded = save(store, 'excluded-cycle');
  store.db.prepare("INSERT INTO recovery_exclusions(generation,table_name,record_key) VALUES('original','learning_cycles',?)").run(excluded.id);
  const before = store.checkpoint();
  let plan;
  const reader = { db: { prepare(sql) {
    const statement = store.db.prepare(sql);
    return { get(...params) {
      plan = store.db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params).map(row => row.detail);
      return statement.get(...params);
    } };
  } } };
  const result = summary(reader);
  assert.deepEqual(result.counts, { assessed: 1, completed: 1, unassessed: 0, incomplete: 1, active: 1, startedBeforeSelection: 1 });
  assert.equal(result.valueEuro, 1.25);
  assert.equal(result.firstStartedAt, old);
  assert.equal(result.lastEndedAt, range.from);
  assert(plan.some(row => /learning_cycles_completed_at.*input=.*ended_at>.*ended_at</.test(row)), plan.join('\n'));
  assert(plan.some(row => /learning_cycles_active_at.*input=.*started_at</.test(row)), plan.join('\n'));
  assert(!plan.some(row => /SCAN (?:r|learning_cycles)\b/.test(row)), 'A recent selection must not walk historical outcomes');
  assert.deepEqual(store.checkpoint(), before, 'Read-only summaries preserve the committed source boundary');
});

test('uncorrected comparable assessments alone contribute; excluded attempts stay visible as counts', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  save(store, 'active', { status: 'active', endedAt: null });
  save(store, 'incomplete', { status: 'incomplete' });
  save(store, 'corrected-null', { assessment: { profitCents: null, basis: 'unassessed-corrected-fireplace-history' } });
  save(store, 'unattributable', { assessment: { profitCents: 50, basis: 'unassessed-missing-space-heating-attribution' } });
  save(store, 'unknown-basis', { assessment: { profitCents: 50, basis: 'old-whole-cycle-estimate' } });
  const corrected = save(store, 'correction-marker', { fireplaceCorrectionRevision: 2 });
  save(store, 'string-number', { assessment: { ...corrected.assessment, profitCents: '125' } });
  let result = summary(store);
  assert.equal(result.valueEuro, null);
  assert.equal(result.reason, 'no-assessed-cycles');
  assert.deepEqual(result.counts, { assessed: 0, completed: 5, unassessed: 5, incomplete: 1, active: 1, startedBeforeSelection: 0 });
  save(store, 'valid-negative', { assessment: { profitCents: -10, basis: 'estimated-space-heating-execution-and-reference' } });
  result = summary(store);
  assert.equal(result.valueEuro, -0.1);
  assert.equal(result.estimateRange, null, 'Missing uncertainty is never invented');
  assert.equal(result.referenceCostEuro, null);
  assert.equal(result.actualSpaceHeatingCostEuro, null);
});

test('zero is available only with assessed cycles and selected totals have no rolling-cycle limit', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  assert.equal(summary(store).reason, 'no-completed-cycles');
  assert.equal(summary(store).valueEuro, null);
  for (let i = 0; i < 40; i++) save(store, `cycle-${i}`, {
    assessment: { profitCents: i % 2 ? -10 : 10, basis: 'estimated-space-heating-execution-and-reference' },
  });
  const result = summary(store);
  assert.equal(result.status, 'estimated');
  assert.equal(result.valueEuro, 0);
  assert.equal(result.counts.assessed, 40);
  assert.equal(summary(store, { now: range.from }).reason, 'no-elapsed-time');
  assert.equal(summary(store, { now: range.from + 2 * HOUR }).valueEuro, null, 'Future completions cannot enter an elapsed selection');
  assert.equal(summary(store, { now: range.from + 3 * HOUR }).counts.assessed, 40, 'A completion recorded exactly now is included');
});

test('recovery corrections remove derived benefit claims while preserving original cycle outcomes and forecasts', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  const cycle = save(store, 'recovered-evidence', { actual: { costCents: 175 },
    plan: { referencePrediction: { costCents: 300 } } });
  const original = store.cycles({ input: 'providers' });
  store.db.prepare("INSERT INTO recovery_exclusions(generation,table_name,record_key) VALUES(?,'cycle_assessments',?)")
    .run('synthetic-reverted-generation', cycle.id);
  store.db.prepare('UPDATE history_selection SET generation=? WHERE id=1').run('synthetic-reverted-generation');
  const result = summary(store);
  assert.equal(result.valueEuro, null);
  assert.equal(result.counts.completed, 1);
  assert.equal(result.counts.unassessed, 1);
  const rows = store.cycleSummaries({ input: 'providers' });
  assert.equal(rows[0].profitCents, null); assert.equal(rows[0].recoveryErrorCents, null);
  assert.equal(rows[0].actualCostCents, 175);
  assert.deepEqual(store.cycles({ input: 'providers' }), original, 'frozen evidence remains unchanged');
  store.db.prepare("UPDATE history_selection SET generation='original' WHERE id=1").run();
  assert.equal(summary(store).valueEuro, 1.25, 'restored valid history selects the original assessment again');
});

test('heating card receives the same total on every chart axis and resolution, independently of rolling metric observations', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  save(store, 'chart-assessment');
  store.observation({ source: 'controller-learning', device: 'providers', signal: 'learning_profit',
    value: 99, unit: 'EUR/cycle', sourceTime: range.from, receivedAt: range.from,
    quality: ['estimated'], raw: { count: 30, basis: 'Synthetic rolling mean' } });
  const args = { store, input: 'providers', now, startDate: date, endDate: date };
  for (const [left, points] of [['power', 100], ['integral', 800], ['learning_profit', 2000]]) {
    const chart = getChartData({ ...args, left, points });
    assert(!Object.hasOwn(chart,'heatingBenefit'));
    const assessment=getChartData({...args,view:'power',summaryOnly:true,points});
    assert.deepEqual(assessment.heatingBenefit,summary(store));
    assert.equal(assessment.heatingBenefit.valueEuro,1.25);
  }
});

test('historical worker cache follows assessment edits without telemetry and ignores unrelated state or observation tapes', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'chart-heating-benefit-'));
  const store = new Store(join(directory, 'synthetic.sqlite'));
  const service = createChartService({ store });
  t.after(async () => { await service.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  const args = { input: 'providers', now, startDate: date, endDate: date, view:'power', summaryOnly:true };
  const cycle = save(store, 'cache-assessment');
  assert.equal((await service.query(args)).heatingBenefit.valueEuro, 1.25);
  assert.equal((await service.query(args)).meta.cacheHit, true);
  store.setState('synthetic-unrelated-checkpoint', { tick: 2 });
  store.cycle('providers', { ...cycle, sourceReview: { synthetic: true } });
  assert.equal((await service.query(args)).meta.cacheHit, true);
  store.cycle('providers', { ...cycle, assessment: { ...cycle.assessment, profitCents: -50 } });
  let result = await service.query(args);
  assert.equal(result.meta.cacheHit, true, 'Updated comparison reuses unchanged timing evidence');
  assert.equal(result.heatingBenefit.valueEuro, -0.5);
  assert.equal(result.heatingSavings.home.model.valueEuro, -0.5);
  assert.equal((await service.query(args)).meta.cacheHit, true);
  store.cycle('providers', { ...cycle, assessment: { ...cycle.assessment, profitCents: null,
    basis: 'unassessed-corrected-fireplace-history' } });
  result = await service.query(args);
  assert.equal(result.meta.cacheHit, true, 'Updated comparison reuses unchanged timing evidence');
  assert.equal(result.heatingBenefit.valueEuro, null);
  assert.equal(result.heatingBenefit.counts.unassessed, 1);
});

test('a cycle with a bounded equipment-reading gap counts with its midpoint and widened uncertainty', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  save(store, 'bounded-gap', { assessment: { profitCents: 20, uncertaintyCents: 23, referenceCostCents: 300,
    actualSpaceHeatingCostCents: null, profitRangeCents: { lowCents: 2, highCents: 38, missingInputHours: 0.1, maximumInputKw: 12.08 },
    basis: 'estimated-space-heating-with-bounded-input-gap' } });
  const result = summary(store);
  assert.equal(result.valueEuro, 0.2);
  assert.equal(result.counts.assessed, 1);
  assert.deepEqual(result.estimateRange, { lowerEuro: -0.03, upperEuro: 0.43 });
  assert.equal(result.actualSpaceHeatingCostEuro, null, 'The unmeasured gap is not reported as a measured cost');
});
