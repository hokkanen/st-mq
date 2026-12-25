import { heatingReasonText } from '../src/domain/heating-reasons.js';
import { homePlannedChange } from './heating-plan.js';
import { isReadOnlyReplica } from './replica-status.js';
import { confirmAction } from './confirmation.js';
import { actionReceiptRecent } from './action-receipts.js';
import { setStatusDetail, closeStatusDetails } from './status-details.js';
import { setControlDisabled } from './control-locks.js';

const endpoint = '/api/heating/explorer';
const hour = 3_600_000;
const timeFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Helsinki', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const clockFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Helsinki', hour: '2-digit', minute: '2-digit' });
const tickFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Helsinki', weekday: 'short', hour: '2-digit', minute: '2-digit' });
const decimal = value => {
  if (!Number.isFinite(value)) return 'Unavailable';
  const text = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 }).format(value);
  return text === '-0' ? '0' : text;
};
const money = value => {
  if (!Number.isFinite(value)) return 'Unavailable';
  const amount = (Math.abs(value) / 100).toFixed(2);
  return `${value < 0 && Number(amount) > 0 ? '−' : ''}€${amount}`;
};
const atTime = value => Number.isFinite(value) ? timeFormat.format(value) : 'Time unavailable';
const phaseName = phase => ({ normal: 'Normal heating', preheat: 'Preheat', reduction: 'Reduced heating', recovery: 'Recovery', hold: 'Normal heating' })[phase] ?? 'Heating';
const humanize = value => String(value ?? '').replace(/[-_]/g, ' ');
const reasonsText = reasons => (reasons ?? []).map(heatingReasonText).join(' · ');
const sentence = text => !text ? '' : /[.!?]$/.test(text) ? text : `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

export function heatingEvidenceText(evidence = {}) {
  const validationNames = {
    'awaiting-held-out-thermal-trajectories': 'thermal response',
    'awaiting-held-out-tariff-response': 'requested heating response',
    'awaiting-frozen-advance-cycle-predictions': 'advance cycle forecasts',
    'awaiting-fireplace-response-evidence': 'fireplace response',
    'awaiting-held-out-matching-treatment': 'the selected heating treatment',
  };
  const pending = [...new Set((evidence.reasons ?? []).map(reason => Object.hasOwn(validationNames, reason)
    ? validationNames[reason] : null).filter(Boolean))];
  return [evidence.actionValidated ? 'Independent action validation is available for this comparison.'
    : evidence.initialReady ? 'The initialized model supports executable plans within the reviewed limits while independent validation accumulates.'
      : 'Independent action validation is incomplete.',
  evidence.validatedReductionHours === 0 ? 'No reduction duration has been independently validated yet.'
    : Number.isFinite(evidence.validatedReductionHours) ? `Independently validated reduction duration: ${decimal(evidence.validatedReductionHours)} h.` : '',
  pending.length ? `Validation still being collected: ${pending.join(', ')}.` : ''].filter(Boolean).join(' ');
}
const validTrial = trial => ['pending', 'running'].includes(trial?.status);
const selectionSignature = value => JSON.stringify({ schedule: value?.schedule ?? null,
  phase: value?.phase ?? null, trial: value?.approvalId ?? null });
const errorMessage = error => error?.status === 401 ? 'Your session ended. Sign in again to continue.'
  : error?.status === 503 && error?.code === 'heating_snapshot_unavailable'
    ? 'The controller has not updated heating conditions. Check Recording status, then refresh conditions.'
  : [409, 410].includes(error?.status) ? 'This comparison is no longer current. Refresh conditions and compare again.'
    : error?.status === 429 ? 'Another comparison is running. Please try again in a moment.'
      : error?.status === 403 ? 'This action is unavailable with your current access or control authority.'
        : error?.status === 503 ? 'Current conditions or the model comparison are unavailable. Refresh conditions to try again.'
        : error?.status === 400 ? 'Check the limits and try again. The scenario was not accepted.'
          : 'The request could not be confirmed. Refresh conditions before trying again.';

/** One pinned comparison at a time; editing never sends a control request. */
export function createHeatingExplorerState({ request, clock = Date.now, onChange = () => {} }) {
  let result = null, baseline = null, limits = {}, busy = false, message = '', error = false, dirty = false, stale = false;
  let generation = 0;
  let freshnessRevision = 0, trialRevision = 0;
  let receipt = null;
  let confirmedTrial = null;
  let expectedSelection = null;
  const edited = new Set();
  const snapshot = () => ({ result, limits: { ...limits }, busy, message, error, dirty,
    receipt: actionReceiptRecent(receipt?.at, clock()) ? receipt : null,
    stale: stale || !!result && Number.isFinite(result.expiresAt) && clock() >= result.expiresAt });
  const notify = () => onChange(snapshot());
  async function run(path, body, { reset = false, mutation = false, preserveDraft = false } = {}) {
    if (busy) return false;
    const draft = preserveDraft ? new Map([...edited].map(key => [key, limits[key]])) : null;
    const ownGeneration = ++generation;
    const capturedFreshnessRevision = freshnessRevision, capturedTrialRevision = trialRevision;
    busy = true; error = false; message = mutation ? path.endsWith('/cancel') ? 'Cancelling cycle approval…' : 'Approving heating cycle…'
      : reset ? 'Loading current conditions…' : 'Comparing your scenario…'; notify();
    try {
      const next = await request(path, body);
      if (generation !== ownGeneration) return false;
      if (mutation) {
        confirmedTrial = next.activeTrial;
        ++trialRevision; ++freshnessRevision;
        result = { ...result, previewId: null, activeTrial: next.activeTrial,
          application: { allowed: false, reason: 'Updating the selected plan…' } };
        message = path.endsWith('/cancel') ? 'Cycle approval cancelled. Any required recovery and restoration still continue.'
          : 'Heating cycle approved. Its reviewed limits apply only to that cycle. The controller rechecks current conditions before execution.';
        if (next.reconciliationPending) message += ' The controller update is still pending; the saved action succeeded.';
        receipt = { at: clock(), message }; message = '';
        dirty = true; stale = true;
      } else {
        const activeTrial = result?.activeTrial;
        result = capturedTrialRevision === trialRevision ? next : { ...next, activeTrial };
        stale = next.application?.needsRefresh === true || capturedFreshnessRevision !== freshnessRevision
          && (expectedSelection !== selectionSignature(result.current)
            || capturedTrialRevision !== trialRevision && JSON.stringify(next.activeTrial) !== JSON.stringify(activeTrial));
        dirty = false;
        if (reset) {
          baseline = structuredClone(next);
          limits = Object.fromEntries((next.controls ?? []).map(control => [control.key, control.value])); edited.clear();
          for (const control of next.controls ?? []) if (draft?.has(control.key)) {
            limits[control.key] = draft.get(control.key);
            if (limits[control.key] !== control.value) edited.add(control.key);
          }
          dirty = edited.size > 0;
        }
        message = next.application?.needsRefresh ? 'Conditions changed during calculation. Update & compare keeps your edited limits.'
          : reset ? draft?.size ? 'Conditions refreshed. Your edited limits are kept; compare again.' : ''
          : 'Comparison ready. Live settings are unchanged.';
      }
      return true;
    } catch (failure) {
      if (generation !== ownGeneration) return false;
      error = true; message = errorMessage(failure);
      if (result) stale = true;
      if (mutation) receipt = { at: clock(), message, error: true };
      return false;
    } finally {
      if (generation === ownGeneration) { busy = false; notify(); }
    }
  }
  return { snapshot,
    async load({ preserveDraft = false } = {}) {
      const loaded = await run(endpoint, undefined, { reset: true, preserveDraft });
      // Routine evidence can change during a calculation of several seconds.
      // Recalculate once before reporting the capture as outdated.
      if (loaded && result?.application?.needsRefresh === true) return run(endpoint, undefined, { reset: true, preserveDraft: true });
      return loaded;
    },
    edit(key, value) {
      if (busy || !result?.controls?.some(control => control.key === key)) return;
      if (value !== baseline?.controls?.find(control => control.key === key)?.value) edited.add(key);
      else edited.delete(key);
      limits[key] = value; dirty = true;
      notify();
    },
    reset() {
      if (busy || !result) return;
      const activeTrial = result.activeTrial;
      result = { ...structuredClone(baseline), activeTrial, previewId: null,
        application: { ...baseline.application, allowed: false, reason: 'Compare a scenario before applying it.' } };
      limits = Object.fromEntries(result.controls.map(control => [control.key, control.value])); dirty = false;
      message = 'Preview reset to the captured baseline. Live settings are unchanged.'; error = false;
      edited.clear(); notify();
    },
    async compare() {
      if (busy || !result) return false;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (snapshot().stale && !await run(endpoint, undefined, { reset: true, preserveDraft: true })) return false;
        if (!result) return false;
        if (snapshot().stale) continue;
        const changes = Object.fromEntries((baseline?.controls ?? result.controls)
          .filter(control => limits[control.key] !== control.value
            && (!['maxTrialCostCents', 'learningPriorityPriceCents'].includes(control.key) || limits.learningTrials === true))
          .map(control => [control.key, limits[control.key]]));
        if (!await run(`${endpoint}/simulate`, { snapshotId: result.snapshotId, limits: changes })) return false;
        if (!result?.application?.needsRefresh) return true;
      }
      return false;
    },
    async apply() {
      if (!result?.previewId || !result.application?.allowed || dirty || snapshot().stale) return Promise.resolve(false);
      const approved = await run(`${endpoint}/apply`, { previewId: result.previewId }, { mutation: true });
      if (approved && result) await run(endpoint, undefined, { reset: true, preserveDraft: true });
      return approved;
    },
    async cancel() {
      if (busy || !validTrial(result?.activeTrial)) return false;
      const cancelled = await run(`${endpoint}/cancel`, { approvalId: result.activeTrial.id }, { mutation: true });
      if (cancelled && result) await run(endpoint, undefined, { reset: true, preserveDraft: true });
      return cancelled;
    },
    markStale(selected) {
      if (result) { expectedSelection = selected ? selectionSignature(selected) : null; ++freshnessRevision; stale = true; notify(); }
    },
    updateTrial(trial) {
      const current = result?.activeTrial;
      const changedAt = value => Math.max(value?.approvedAt ?? 0, value?.startedAt ?? 0, value?.endedAt ?? 0);
      if (current && (trial && changedAt(trial) < changedAt(current)
        || !trial && confirmedTrial?.id === current.id)) return;
      if (result && JSON.stringify(trial) !== JSON.stringify(result.activeTrial)) {
        ++trialRevision;
        if (trial?.id !== current?.id || trial?.status !== current?.status) { ++freshnessRevision; stale = true; }
        result = { ...result, activeTrial: trial }; notify();
      }
    },
    tick: notify,
    clear() { ++generation; result = null; baseline = null; limits = {}; edited.clear(); busy = false; message = ''; error = false; dirty = false; stale = false; receipt = null; confirmedTrial = null; expectedSelection = null; notify(); },
  };
}

export function heatingApprovalText(result) {
  const scenario = result.scenario ?? {}, benefit = scenario.total?.available ? scenario.total.savingCents : null;
  const budget = result.limits?.maxTrialCostCents ?? result.controls?.find(control => control.key === 'maxTrialCostCents')?.scenarioValue
    ?? result.controls?.find(control => control.key === 'maxTrialCostCents')?.value;
  const learning = result.learningContext;
  const allowance = learning?.allowanceBasis === 'reviewed-one-cycle' ? budget
    : Number.isFinite(learning?.remainingAutomaticAllowanceCents) && Number.isFinite(budget)
      ? Math.min(budget, learning.remainingAutomaticAllowanceCents) : null;
  return [
    result.application?.replacesApprovalId ? 'This replaces the previously approved cycle that has not started. The previous approval ends only if this new approval succeeds.' : '',
    `The reviewed limits apply only to this cycle${result.application?.expiresAt ? ` and expire by ${atTime(result.application.expiresAt)}` : ''}.`,
    Number.isFinite(benefit) ? `Estimated ${extraCost(benefit) ? 'extra cost' : 'saving'} against Normal heating: ${money(Math.abs(benefit))}.` : '',
    Number.isFinite(scenario.outcomes?.maxIndoorDropC) ? `Largest predicted drop below the Normal reference: ${decimal(scenario.outcomes.maxIndoorDropC)} °C.` : '',
    scenario.trial ? `Learning trial: modeled extra cost ${money(scenario.trialExposureCents)}${Number.isFinite(allowance) ? `, within the ${learning.allowanceBasis === 'reviewed-one-cycle' ? 'one-cycle' : 'captured automatic'} trial allowance of ${money(allowance)}` : '; the captured trial allowance is unavailable'}. This is not a bill guarantee.` : '',
    typeof result.limits?.learningTrials === 'boolean' ? `Learning trials are ${result.limits.learningTrials ? 'enabled' : 'disabled'} for this approved cycle; saved automatic permission is unchanged.` : '',
    'Approval authorizes this one cycle even if Home automation is paused or disabled. Your saved choices and configured defaults stay unchanged.',
    'The controller rechecks current conditions and temperature limits, and may shorten or cancel the cycle. Independent manual actions and native protection remain active.',
  ].filter(Boolean).join(' ');
}

const dayFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Helsinki', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/** "Tue 09:45", short enough for a card value. */
const dayTime = value => Number.isFinite(value) ? dayFormat.format(value).replace(',', '') : 'Unavailable';
const sameDay = (a, b) => Number.isFinite(a) && Number.isFinite(b) && atTime(a).split(',')[0] === atTime(b).split(',')[0];
const period = (start, end) => `${atTime(start)} – ${sameDay(start, end) ? clockFormat.format(end) : atTime(end)}`;
const reductionHours = schedule => Number.isFinite(schedule?.reductionStart) && Number.isFinite(schedule?.reductionEnd)
  ? (schedule.reductionEnd - schedule.reductionStart) / hour : null;
const capitalized = text => text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}` : text;
/** A saving that rounds to a negative cent amount is an extra cost. */
const extraCost = value => Number.isFinite(value) && value < 0 && Number((Math.abs(value) / 100).toFixed(2)) > 0;
/** Against Normal heating, e.g. "€0.29 saving" or "€0.11 extra cost". */
const outcomeText = value => Number.isFinite(value) ? `${money(Math.abs(value))} ${extraCost(value) ? 'extra cost' : 'saving'}` : 'Unavailable';
const benefitPhrase = value => !Number.isFinite(value) ? 'with an unavailable estimate'
  : extraCost(value) ? `costing ${money(Math.abs(value))} more than Normal heating` : `saving ${money(value)} against Normal heating`;
/** Whole minutes: "45 min", "8 h", "1 h 30 min". */
export const heatingDuration = hours => {
  if (!Number.isFinite(hours)) return 'Unavailable';
  const minutes = Math.round(hours * 60), whole = Math.floor(minutes / 60), rest = minutes % 60;
  return whole && rest ? `${whole} h ${rest} min` : whole ? `${whole} h` : `${rest} min`;
};
/** Generic selection reasons repeat the status line; specific ones explain it. */
const GENERIC_REASONS = new Set(['complete-cycle-in-progress', 'currently-selected-cycle', 'accepted-cycle-scheduled', 'normal-operation']);
const runningTreatment = summary => summary?.inProgress && ['preheat', 'reduction'].includes(summary.phase);

/** Plain description of a planned cycle, e.g. "reduction 14 Dec, 14:00 – 22:00". */
export function heatingCycleDescription(summary) {
  const schedule = summary?.schedule;
  if (!schedule) return null;
  const parts = [];
  if (schedule.preheatEnd > schedule.preheatStart) parts.push(`preheat ${period(schedule.preheatStart, schedule.preheatEnd)}`);
  if (schedule.reductionEnd > schedule.reductionStart) parts.push(`reduction ${period(schedule.reductionStart, schedule.reductionEnd)}`);
  return parts.join(', then ') || null;
}

const unavailableTotals = {
  'indoor-observation-gap': 'Indoor temperature readings were missing for too long during this cycle.',
  'equipment-observation-gap': 'Equipment readings were missing for too long during this cycle.',
  'fireplace-response': 'A fire was burning during this cycle, and its effect is not established well enough.',
  'corrected-fireplace-history': 'The firewood history of this cycle was corrected afterwards.',
  'floor-treatment-not-confirmed': 'The floor-heating part of this cycle was not confirmed.',
  'missing-forecast': 'Current price and weather forecasts are missing.',
  'recorded-part-unavailable': 'What this cycle has recorded so far could not be read. Refresh conditions to try again.',
};
const totalUnavailableText = total => unavailableTotals[total?.reason] ?? 'The recorded evidence of this cycle is incomplete.';
/** Costs and savings read as amounts, never as signed numbers: "€0.16 to €0.97
 * saving", or both words when the range crosses zero. */
const rangeText = ({ lowCents, highCents }) => extraCost(lowCents) === extraCost(highCents)
  ? `${money(Math.min(Math.abs(lowCents), Math.abs(highCents)))} to ${money(Math.max(Math.abs(lowCents), Math.abs(highCents)))} ${extraCost(lowCents) ? 'extra cost' : 'saving'}`
  : `${outcomeText(lowCents)} to ${outcomeText(highCents)}`;
/** One decimal keeps estimated energies and temperatures comparable. */
const about = value => { const text = value.toFixed(1); return text === '-0.0' ? '0.0' : text; };
const rows = (...values) => values.filter(Boolean).join('\n\n');
const besideNormal = ({ kwh, normalKwh }) => { const difference = kwh - normalKwh;
  return about(difference) === '0.0' ? 'about the same' : `${about(Math.abs(difference))} kWh ${difference > 0 ? 'more' : 'less'}`; };

/** The whole cycle in four figures, from its start to the end of recovery.
 * Current plan and scenario use the same cards; `beside` names the other
 * plan's value. Ranges and methods open from the value itself. */
function cycleMetrics(summary, { beside = null } = {}) {
  const total = summary?.total, other = beside?.total?.available ? beside.total : null;
  if (!total?.available) return [{ label: 'Cycle total vs Normal heating', value: 'Unavailable', detail: totalUnavailableText(total) }];
  const running = Number.isFinite(total.soFarCents), settled = total.recovery.status === 'reached';
  const loss = extraCost(total.savingCents), coming = Math.abs(total.comingCents ?? 0) >= .5;
  const versus = text => other ? `Current plan ${text()}.` : '';
  const heater = Number.isFinite(total.savingWithHeaterCents) && Math.abs(total.savingWithHeaterCents - total.savingCents) >= 1
    ? `If recovery needs the electric heater (about ${about(total.heaterKwh)} kWh): ${outcomeText(total.savingWithHeaterCents)}.` : '';
  const below = total.startIndoorC - total.minimum.valueC;
  const recoveryAt = total.recovery.at;
  return [
    { label: loss ? 'Total extra cost' : 'Total saving', value: money(Math.abs(total.savingCents)), primary: true,
      detail: [other ? '' : settled ? 'Final: the withheld heat has been repaid.'
        : !running ? 'Forecast for the whole cycle.'
          : coming ? `${outcomeText(total.soFarCents)} so far; the rest is forecast to ${total.comingCents < 0 ? 'cost' : 'save'} ${money(Math.abs(total.comingCents))}.` : `${outcomeText(total.soFarCents)} so far.`,
      versus(() => outcomeText(other.savingCents))].filter(Boolean).join(' '),
      explain: rows(`Likely range: ${rangeText(total.rangeCents)}.`, heater,
        `Normal heating would cost ${money(total.normalCostCents)} from ${period(total.startAt, total.endAt)}; this cycle ${money(total.costCents)}.`,
        'Heat still missing or left over is included at its estimated cost. The range covers model and reading uncertainty; it is not a statistical guarantee.') },
    { label: 'Electricity for heating', value: `${about(total.kwh)} kWh`,
      detail: [`Normal ${about(total.normalKwh)} kWh over the same ${heatingDuration((total.endAt - total.startAt) / 3_600_000)}, ${besideNormal(total)}.`,
        versus(() => `${besideNormal(other)}${about(other.kwh - other.normalKwh) === '0.0' ? ' as' : ' than'} Normal`)].filter(Boolean).join(' '),
      explain: rows(`Whole cycle, ${period(total.startAt, total.endAt)}.`,
        !running ? '' : `${settled ? 'Recorded' : 'Recorded so far'}: ${about(total.recordedKwh)} kWh, beside ${about(total.recordedNormalKwh)} kWh with Normal heating.`,
        settled && total.kwh - total.recordedKwh > .05 ? `The other ${about(total.kwh - total.recordedKwh)} kWh is the estimated electricity for the last small temperature difference, within 0.15 °C of Normal.` : '',
        total.auxiliaryKwh > 0.05 ? `Includes ${about(total.auxiliaryKwh)} kWh from the electric heater.` : '',
        'Estimated from equipment activity and rated power. Hot water is excluded. A cycle mainly moves heating to cheaper hours, so it can save money without using less electricity.') },
    { label: 'Lowest indoor average', value: `${about(total.minimum.valueC)} °C`,
      detail: [below > 0.05 ? `${about(total.startIndoorC)} °C at the start, ${about(below)} °C lower.` : `Not below the ${about(total.startIndoorC)} °C at the start.`,
        versus(() => `${about(other.minimum.valueC)} °C`)].filter(Boolean).join(' '),
      explain: rows(`${total.minimum.measured ? 'Measured' : 'Forecast'} for ${atTime(total.minimum.at)}.`,
        Number.isFinite(total.targetC) ? `The Normal reference is ${decimal(total.targetC)} °C.` : '',
        `Highest during the cycle: ${about(total.maximum.valueC)} °C.`) },
    { label: 'Back to Normal', value: !Number.isFinite(recoveryAt) ? `After ${dayTime(total.forecastEndAt)}` : settled ? dayTime(recoveryAt) : `About ${dayTime(recoveryAt)}`,
      detail: [other ? '' : settled ? 'Indoor and stored heat caught up with Normal heating.'
        : !Number.isFinite(recoveryAt) ? 'Beyond the forecast; the remaining heat is priced in.'
          : total.owedKwh > 0.05 ? `${about(total.owedKwh)} kWh of heat still to repay.` : 'When indoor and stored heat match Normal heating.',
      !other ? '' : versus(() => !Number.isFinite(other.recovery.at) ? `after ${dayTime(other.forecastEndAt)}` : `${other.recovery.status === 'reached' ? '' : 'about '}${dayTime(other.recovery.at)}`)].filter(Boolean).join(' '),
      explain: rows('The moment the room and the stored heat are within 0.15 °C of what Normal heating would have given, held for one hour.',
        settled && summary.phase === 'recovery' ? 'Recovery normally ends here. It stays open a little longer while the heat pump still reports a heat deficit or a reading is missing. Heating is ordinary meanwhile and does not change the cycle total.' : '',
        'It does not mean continuous extra heating until then.') },
  ];
}

/** The cycle's heat is repaid, but the controller has not closed the recovery
 * phase yet. No text may then call the recovery itself unfinished. */
const awaitingConfirmation = current => current?.phase === 'recovery' && current.total?.available === true
  && current.total.recovery.status === 'reached';

/** One status line for the selected plan; the phase timeline carries the times. */
export function heatingPlanOverview(result) {
  const current = result?.current ?? {};
  if (!heatingCycleDescription(current)) return { headline: 'No preheat or reduction is planned. Heating follows Normal demand.' };
  const { schedule } = current, first = schedule.preheatEnd > schedule.preheatStart ? 'Preheat' : 'Reduced heating';
  return { headline: awaitingConfirmation(current) ? `The withheld heat was repaid by ${atTime(current.total.recovery.at)}. Heating is back to Normal; a new cycle can start once the controller confirms the recovery.`
    : current.phase === 'recovery' ? `The reduction ended at ${atTime(schedule.reductionEnd)}. Recovery to Normal heating is under way.`
    : current.inProgress && current.phase === 'preheat' ? `Preheat is under way. Reduced heating follows at ${atTime(schedule.reductionStart)}.`
      : current.inProgress ? `Reduction is under way until ${atTime(schedule.reductionEnd)}.`
        : `${first} starts ${atTime(current.treatmentStartAt ?? Math.min(schedule.preheatStart, schedule.reductionStart))}. Normal heating until then.` };
}

/** Figures for the selected plan; without a cycle, Normal heating's own forecast. */
export function heatingForecastMetrics(result) {
  const current = result?.current ?? {}, normal = result?.normal ?? {}, outcome = current.outcomes ?? normal.outcomes ?? {};
  if (current.schedule) return cycleMetrics(current);
  const from = current.evaluationStartAt ?? normal.evaluationStartAt ?? result?.snapshotAt, until = current.evaluationEndAt ?? normal.evaluationEndAt;
  const covered = Number.isFinite(from) && Number.isFinite(until) ? `Forecast ${period(from, until)}.` : '';
  const coldest = outcome.coldestIndoor;
  return [
    { label: 'Forecast heating cost', value: money(outcome.costCents), detail: covered || 'Within the forecast period.' },
    { label: 'Electricity for heating', value: Number.isFinite(outcome.electricityKwh) ? `${about(outcome.electricityKwh)} kWh` : 'Unavailable',
      detail: [outcome.auxiliaryKwh > 0.05 ? `Includes ${about(outcome.auxiliaryKwh)} kWh from the electric heater.` : '', 'Hot water excluded.'].filter(Boolean).join(' ') },
    { label: 'Lowest indoor average', value: Number.isFinite(coldest?.valueC) ? `${about(coldest.valueC)} °C` : 'Unavailable',
      detail: !Number.isFinite(coldest?.valueC) ? 'No supported average estimate.'
        : `${Number.isFinite(coldest.referenceC) ? `The Normal reference is ${decimal(coldest.referenceC)} °C` : 'No Normal reference'}${Number.isFinite(coldest.at) ? ` · ${atTime(coldest.at)}` : ''}.` },
  ];
}

/** Why a retained plan can differ from what the planner would choose now. */
export function heatingFreshCalculationNote(result) {
  if (!result?.currentDiffersFromRecalculation) return '';
  const fresh = result.refreshedCurrent ?? {}, cycle = heatingCycleDescription(fresh), current = result.current ?? {};
  const choice = cycle ? `${cycle}${current.inProgress && !fresh.separateCycle ? '' : `, ${benefitPhrase(fresh.total?.available ? fresh.total.savingCents : null)}`}` : 'no cycle (Normal heating)';
  // After the reduction there is nothing left to replace: the fresh choice is the next opportunity.
  if (current.phase === 'recovery') return `Next opportunity: a fresh calculation with the same limits would choose ${choice}. A new cycle can follow once ${awaitingConfirmation(current) ? 'the controller confirms the recovery' : 'this recovery has finished'}. Compare scenario with unchanged limits to see its figures.`;
  const retained = !current.schedule ? ''
    : current.inProgress ? 'A running cycle is not replaced. The controller can move the end of its reduction or end the cycle early when that costs less.'
      : current.trial ? 'An accepted learning trial keeps its times.'
        : 'Until it starts, an accepted savings cycle moves when another choice is at least one cent better. Approved cycles keep their times.';
  return [`A fresh calculation with the same limits would choose ${choice}.`, retained,
    'Compare scenario with unchanged limits to see both side by side.'].filter(Boolean).join(' ');
}

export function heatingComparisonSummary(result) {
  const current = result?.current ?? {}, scenario = result?.scenario ?? {};
  const currentCycle = heatingCycleDescription(current), scenarioCycle = heatingCycleDescription(scenario);
  if (!result?.comparison?.changed) return `Your limits select the same plan as the current one${currentCycle ? ` (${currentCycle})` : ''}, so both have the same estimates.`;
  const currentText = !currentCycle ? 'Normal heating, no cycle'
    : awaitingConfirmation(current) ? `${currentCycle}, heat repaid` : current.phase === 'recovery' ? `recovering after ${currentCycle}` : current.inProgress ? `${currentCycle}, under way` : currentCycle;
  return [`Current plan: ${currentText}. Your scenario: ${scenarioCycle ?? 'no cycle (Normal heating)'}.`,
    scenario.separateCycle ? 'The figures below cover only this next cycle.' : current.inProgress ? 'Both totals include what the running cycle has already recorded.' : '',
    runningTreatment(current) ? `Choosing the scenario would end the running ${current.phase} at the capture time.`
      : current.phase === 'recovery' && scenarioCycle ? awaitingConfirmation(current) ? 'The scenario’s cycle could start once the controller confirms the recovery.' : 'The scenario’s cycle would follow the current recovery.' : ''].filter(Boolean).join(' ');
}

/** The one figure that decides between the plans. */
export function heatingComparisonDifference(result) {
  const value = result?.comparison?.additionalBenefitCents;
  const replanned = result?.changedKeys?.length === 0 && result?.currentDiffersFromRecalculation;
  const basis = replanned ? 'A fresh calculation with unchanged limits.' : 'With your scenario limits.';
  if (!Number.isFinite(value)) return { value: 'Difference unavailable', detail: 'One of the plans has no supported total.' };
  if (result.scenario?.separateCycle) return { value: `The next cycle ${money(Math.abs(value)) === money(0) ? 'saves nothing' : value > 0 ? `saves ${money(value)}` : `costs ${money(-value)} extra`}`,
    detail: `${basis} The current cycle is not included.` };
  if (money(Math.abs(value)) === money(0)) return { value: 'Same estimated cost', detail: `${basis} Neither plan is cheaper.` };
  return { value: `${money(Math.abs(value))} ${value > 0 ? 'cheaper' : 'more expensive'} than the current plan`, detail: basis };
}

/** The scenario in the same figures as the current plan, each beside it. */
export function heatingComparisonMetrics(result) {
  const current = result.current ?? {}, scenario = result.scenario ?? {};
  if (scenario.total) return cycleMetrics(scenario, { beside: scenario.separateCycle ? null : current });
  return [{ label: 'Total saving', value: money(0), primary: true,
    detail: ['No cycle: Normal heating throughout.', current.total?.available ? `Current plan ${outcomeText(current.total.savingCents)}.` : ''].filter(Boolean).join(' ') },
  ...heatingForecastMetrics({ ...result, current: { ...scenario, schedule: null } }).slice(1)];
}

export function heatingTrialDetails(result) {
  const trial = result.activeTrial;
  if (!trial) return null;
  const active = validTrial(trial), outcome = trial.outcome;
  const matchesCurrent = !!trial.id && trial.id === result.current?.approvalId;
  const endedAfterCapture = Number.isFinite(trial.endedAt) && Number.isFinite(result.snapshotAt) && trial.endedAt > result.snapshotAt;
  const values = { ...trial.limits, ...(typeof trial.learningTrials === 'boolean' ? { learningTrials: trial.learningTrials } : {}) };
  return {
    active, matchesCurrent,
    title: active ? 'Approved heating cycle' : 'Last approved heating cycle',
    caption: `Approved ${atTime(trial.approvedAt)}. ${matchesCurrent
      ? active ? 'This approval belongs to the selected plan captured above.'
        : endedAfterCapture ? 'This approval ended after the plan above was captured. Refresh conditions to update that plan.'
          : 'This approval is no longer active. The captured plan belongs to that cycle; recovery and restoration remain independent.'
      : active ? 'This approval is separate from the selected plan in this capture. Refresh conditions to update that plan.'
        : 'Historical approval record. Its limits and outcome do not describe the selected plan above.'}`,
    status: ({ pending: 'Awaiting start', running: 'In progress', completed: 'Completed', cancelled: 'Cancelled',
      expired: 'Expired', interrupted: 'Interrupted', rejected: 'Rejected' })[trial.status] ?? 'Status unavailable',
    dates: [
      ['Approved', atTime(trial.approvedAt)],
      ...(trial.status === 'pending' ? [['Latest start', atTime(trial.latestStartAt)]] : []),
      ...(Number.isFinite(trial.startedAt) ? [['Started', atTime(trial.startedAt)]] : []),
      ...(Number.isFinite(trial.endedAt) ? [['Ended', atTime(trial.endedAt)]] : []),
      ['Authorization deadline', atTime(trial.expiresAt)],
    ],
    reason: trial.reason ? heatingReasonText(trial.reason)
      : trial.status === 'pending' ? 'Approved for one cycle. The controller will recheck conditions before starting.'
        : trial.status === 'running' ? 'The approved cycle is in progress. Current readiness and temperature limits still apply.' : '',
    limits: Object.entries(values).map(([key, value]) => {
      const control = result.controls?.find(control => control.key === key);
      const shown = control?.options?.find(option => option.value === value)?.label
        ?? (typeof value === 'boolean' ? value ? 'On' : 'Off' : typeof value === 'number' ? decimal(value) : humanize(value));
      return [control?.label ?? humanize(key), `${shown}${control?.unit ? ` ${control.unit}` : ''}`];
    }),
    assessment: outcome ? Number.isFinite(outcome.profitCents) && outcome.basis === 'estimated-space-heating-with-bounded-input-gap'
      ? 'Based on recorded operation and an estimated Normal heating reference. A short gap in equipment readings left some heating input unknown; the range includes it.'
      : Number.isFinite(outcome.profitCents)
      ? 'Based on recorded operation and an estimated Normal heating reference.'
      : outcome.basis === 'unassessed-indoor-observation-gap'
        ? 'The cycle ended using conservative control estimates. Gaps in indoor observations prevent assessment of savings and physical recovery.'
        : outcome.basis === 'unassessed-thermal-input-gap'
          ? 'Recovery met the limits using conservative stored-heat bounds. Gaps in equipment observations leave savings unassessed.'
        : outcome.basis === 'unassessed-stored-heat-not-settled'
          ? 'Room temperature recovered, but modeled stored heat had not settled within 12 hours. Savings remain unassessed.'
        : 'A savings assessment is unavailable. Recorded operation alone does not establish savings.'
      : active ? 'Available after the cycle and recovery, if recorded evidence is sufficient.'
        : trial.cycleStatus === 'active'
          ? 'The approval has ended, but the cycle it started is still in recovery. Its outcome appears here after recovery, if recorded evidence is sufficient.'
        : trial.cycleStatus === 'incomplete'
          ? `The cycle ended without a complete outcome. ${sentence(heatingReasonText(trial.cycleEndReason)) || 'No end reason was recorded.'} Savings remain unassessed.`
        : trial.cycleStatus === 'completed'
          ? 'The cycle completed, but its assessment is excluded from the current history. Savings remain unassessed.'
        : !trial.cycleId ? 'The approved cycle did not start, so there is no outcome to assess.'
        : 'No complete outcome assessment is available. Savings remain unassessed.',
    metrics: outcome ? [
      [outcome.profitCents < 0 ? 'Estimated extra cost' : 'Estimated space-heating saving',
        money(Number.isFinite(outcome.profitCents) ? Math.abs(outcome.profitCents) : null)],
      outcome.profitRangeCents ? ['Likely range', rangeText(outcome.profitRangeCents)] : ['Cost uncertainty', money(outcome.uncertaintyCents)],
      ['Recovery cost forecast error', money(outcome.recoveryErrorCents)],
    ] : [],
  };
}

const helsinkiHour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Helsinki', hour: 'numeric', hourCycle: 'h23' });
/** Whole Finnish local hours at the widest step that still gives two or more
 * ticks, with at most `maximum` ticks. */
export function heatingTimeTicks(start, end, maximum = 5) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];
  const first = Math.ceil(start / hour) * hour;
  for (const step of [1, 2, 3, 6, 12, 24]) {
    const ticks = [];
    for (let at = first; at <= end; at += hour) if (Number(helsinkiHour.format(at)) % step === 0) ticks.push(at);
    if (ticks.length <= maximum) return ticks;
  }
  return [];
}

/** Unknown uncertainty interrupts the allowance; it is never a zero-width band. */
export function heatingUncertaintyBands(points = []) {
  const bands = []; let current = [];
  const finish = () => { if (current.length > 1) bands.push(current); current = []; };
  for (const point of points) {
    if (!Number.isFinite(point.at) || !Number.isFinite(point.indoorC)
      || !Number.isFinite(point.uncertaintyC) || point.uncertaintyC < 0) finish();
    else current.push(point);
  }
  finish(); return bands;
}

export function createHeatingExplorerPanel({ document, request, afterMutation = () => {}, confirm = confirmAction }) {
  const $ = id => document.getElementById(id);
  const dialog = $('heating-explorer-dialog'), opener = $('home-planned-change');
  let status, receivedAt = Date.now(), renderedResult, controlsSnapshot, renderedTrialId, wasStale = false, approving = false;
  const controls = new Map();
  const now = () => Number.isFinite(status?.now) ? status.now + Math.max(0, Date.now() - receivedAt) : Date.now();
  const actions = createHeatingExplorerState({ request, clock: now, onChange: render });
  const element = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const setText = (id, value) => {
    const node = $(id);
    if (node.textContent !== value) node.textContent = value;
  };
  function facts(id, rows) {
    const list = $(id);
    list.replaceChildren(...rows.map(([label, value]) => {
      const row = element('div'); row.append(element('dt', label), element('dd', value)); return row;
    }));
    list.hidden = !rows.length;
  }
  function renderTrial(result) {
    const trial = heatingTrialDetails(result);
    $('heating-explorer-trial').hidden = !trial;
    if (!trial) { renderedTrialId = undefined; return; }
    if (renderedTrialId !== result.activeTrial.id) {
      $('heating-explorer-trial-record').open = trial.active;
      renderedTrialId = result.activeTrial.id;
    }
    $('heating-explorer-trial-title').textContent = trial.title;
    $('heating-explorer-trial-caption').textContent = trial.caption;
    $('heating-explorer-trial-status').textContent = trial.status;
    $('heating-explorer-trial').dataset.status = result.activeTrial.status;
    facts('heating-explorer-trial-dates', trial.dates);
    $('heating-explorer-trial-description').textContent = trial.reason;
    $('heating-explorer-trial-description').hidden = !trial.reason;
    $('heating-explorer-trial-outcome-summary').textContent = trial.assessment;
    facts('heating-explorer-trial-outcome', trial.metrics);
    facts('heating-explorer-trial-values', trial.limits);
    $('heating-explorer-trial-limits').hidden = !trial.limits.length;
  }
  function viewApproval() {
    $('heating-explorer-trial-record').open = true;
    $('heating-explorer-trial').scrollIntoView({ block: 'start' });
    $('heating-explorer-trial-record').querySelector('summary').focus({ preventScroll: true });
  }
  function timeline(id, summary) {
    const list = $(id); list.replaceChildren();
    const phases = summary?.phases?.length ? summary.phases : [{ phase: summary?.phase ?? 'normal', start: null, end: null }];
    for (const phase of phases) {
      const item = element('li'); item.dataset.phase = phase.phase;
      const title = element('strong', phaseName(phase.phase));
      const sameDate = Number.isFinite(phase.start) && Number.isFinite(phase.end)
        && atTime(phase.start).split(',')[0] === atTime(phase.end).split(',')[0];
      const reached = phase.completion === 'reached';
      const openEnd = phase.phase !== 'recovery' || phase.completion === 'measured' ? ' onward'
        : phase.completion === 'beyond-forecast' ? ' – beyond the forecast' : ' – end unavailable';
      const timing = element('time', Number.isFinite(phase.start) ? `${atTime(phase.start)}${Number.isFinite(phase.end) ? ` – ${sameDate ? clockFormat.format(phase.end) : atTime(phase.end)}` : openEnd}` : 'No scheduled change');
      if (Number.isFinite(phase.start)) timing.dateTime = new Date(phase.start).toISOString();
      const description = phase.phase === 'recovery' ? `Normal settings return and withheld heat is repaid; not continuous extra heating. ${reached ? 'The heat has been repaid.' : Number.isFinite(phase.end) ? 'The end is a forecast.'
        : phase.completion === 'measured' ? 'Ends when measurements confirm the Normal reference and stored heat.'
          : phase.completion === 'beyond-forecast' ? `Not complete before the forecast ends${Number.isFinite(summary?.evaluationEndAt) ? ` at ${atTime(summary.evaluationEndAt)}` : ''}.`
            : 'A completion estimate is unavailable.'}`
        : phase.phase === 'reduction' ? 'Reduced space-heating demand; protection and required services remain.'
          : phase.phase === 'preheat' ? 'Builds warmth ahead of the reduction, within average limits.'
            : 'Normal heating demand.';
      item.append(title, timing, element('small', description)); list.append(item);
    }
  }
  function renderControls(result) {
    controls.clear(); $('heating-explorer-controls').replaceChildren();
    $('heating-explorer-advanced-controls').replaceChildren();
    $('heating-explorer-learning-controls').replaceChildren();
    $('heating-explorer-learning-heading').replaceChildren();
    const order = ['savingsStrategy', 'preheatRoomBoostC', 'maxDropC', 'maxRiseC', 'maxReductionHours', 'maxAwayReductionHours', 'maxPreheatHours', 'minimumHomeBenefitCents', 'homeDiscomfortCentsPerDegreeSquaredHour', 'cycleStartCostCents', 'cycleHourCostCents', 'economicUncertaintyFloorCents', 'maxUnobservedReductionHours', 'learningTrials', 'maxTrialCostCents', 'learningPriorityPriceCents'];
    const orderedControls = [...(result.controls ?? [])].sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
    for (const control of orderedControls) {
      if (control.type === 'checkbox') {
        const input = element('input'); input.type = 'checkbox'; input.id = `heating-limit-${control.key}`;
        input.checked = control.value === true;
        input.setAttribute('aria-describedby', 'heating-explorer-learning-context');
        input.addEventListener('input', () => actions.edit(control.key, input.checked));
        const label = element('label', null, 'heating-explorer-learning-toggle'); label.htmlFor = input.id;
        label.append(input, element('span', control.label));
        const explanation = element('span', null, 'heating-explorer-control-help');
        const trigger = setStatusDetail(explanation, { label: 'ⓘ', title: control.label, detail: control.help,
          key: `heating-explorer-control:${control.key}` });
        if (trigger) trigger.setAttribute('aria-label', `Explain ${control.label}`);
        const heading = element('span', null, 'heating-explorer-learning-heading'); heading.append(label, explanation);
        $('heating-explorer-learning-heading').append(heading);
        controls.set(control.key, { input, row: $('heating-explorer-learning'), control });
        continue;
      }
      const row = element('div', null, 'heating-explorer-control');
      row.dataset.key = control.key;
      const label = element('label', control.label); const id = `heating-limit-${control.key}`; label.htmlFor = id;
      const heading = element('div', null, 'heating-explorer-control-label');
      const explanation = element('span', null, 'heating-explorer-control-help');
      const trigger = setStatusDetail(explanation, { label: 'ⓘ', title: control.label, detail: control.help,
        key: `heating-explorer-control:${control.key}` });
      if (trigger) trigger.setAttribute('aria-label', `Explain ${control.label}`);
      heading.append(label, explanation);
      const input = element(control.options ? 'select' : 'input'); input.id = id;
      const wrapper = element('div', null, 'heating-explorer-control-input');
      if (control.unit) wrapper.dataset.unit = control.unit;
      if (control.options) for (const option of control.options) {
        const node = element('option', option.label); node.value = option.value; input.append(node);
      } else {
        input.type = 'number'; input.inputMode = 'decimal'; input.required = true;
        for (const key of ['min', 'max', 'step']) if (Number.isFinite(control[key])) input[key] = String(control[key]);
        if (control.integer !== true && control.key !== 'preheatRoomBoostC') input.step = 'any';
      }
      input.value = String(control.value);
      input.setAttribute('aria-describedby', `${id}-current`);
      input.addEventListener('input', () => actions.edit(control.key, control.options ? input.value : input.value === '' ? null : Number(input.value)));
      wrapper.append(input);
      if (control.unit) wrapper.append(element('span', control.unit));
      const current = control.options?.find(option => option.value === control.value)?.label ?? decimal(control.value);
      const effectiveDiffers = control.effectiveValue != null && control.effectiveValue !== control.value;
      const effective = control.options?.find(option => option.value === control.effectiveValue)?.label ?? decimal(control.effectiveValue);
      const help = element('small', `Configured: ${current}${control.unit ? ` ${control.unit}` : ''}${effectiveDiffers ? ` · Selected plan: ${effective}${control.unit ? ` ${control.unit}` : ''}` : ''}`); help.id = `${id}-current`;
      row.append(heading, wrapper, help);
      $(['maxTrialCostCents', 'learningPriorityPriceCents'].includes(control.key) ? 'heating-explorer-learning-controls'
        : control.advanced ? 'heating-explorer-advanced-controls' : 'heating-explorer-controls').append(row);
      controls.set(control.key, { input, row, control });
    }
    $('heating-explorer-reset').textContent = 'Reset to captured baseline';
  }
  function renderConstraints(id, constraints, { selected = false } = {}) {
    const list = $(id); list.replaceChildren();
    const labels = { blocking: 'Limits this search', limiting: 'Limits this search', reached: 'Reached',
      initial: 'Initial estimate', learning: 'Learning', unknown: 'Not assessable', configured: 'Selected limit',
      'reference-configured': 'Configured reference', 'reference-learned': 'Learned reference',
      'reference-provisional': 'Provisional learned reference', 'reference-retained': 'Retained cycle reference',
      'reference-startup': 'Initial planning reference', 'reference-simulated': 'Simulated reference',
      limited: 'Limited telemetry', unavailable: 'Not ready' };
    for (const constraint of constraints ?? []) {
      const item = element('li', null, 'heating-explorer-constraint'); item.dataset.status = constraint.status;
      const head = element('div', null, 'heating-explorer-constraint-head');
      const value = Number.isFinite(constraint.value) ? ` · ${decimal(constraint.value)}${constraint.unit ? ` ${constraint.unit}` : ''}`
        : constraint.key === 'normalReference' ? ' · Unavailable' : '';
      const availableLabel = constraint.kind === 'policy' ? 'Within limit'
        : constraint.kind === 'evidence' ? 'Observed support' : 'Available';
      head.append(element('strong', `${constraint.label}${value}`), element('span',
        constraint.key === 'normalReference' && constraint.status === 'unknown' ? Number.isFinite(constraint.value) ? 'Origin unavailable' : 'Unavailable'
          : selected && ['blocking', 'limiting'].includes(constraint.status) ? 'Evidence incomplete'
          : constraint.status === 'available' ? availableLabel : labels[constraint.status] ?? 'Not assessable', 'heating-explorer-constraint-status'));
      item.append(head, element('p', constraint.detail));
      for (const diagnostic of constraint.diagnostics ?? []) {
        if (!Number.isFinite(diagnostic.value)) continue;
        item.append(element('p', `Indoor average${Number.isFinite(diagnostic.at) ? ` · ${atTime(diagnostic.at)}` : ''}${Number.isFinite(diagnostic.value) ? ` · ${decimal(diagnostic.value)} ${diagnostic.unit ?? ''}` : ''}${Number.isFinite(diagnostic.limit) ? ` / limit ${decimal(diagnostic.limit)} ${diagnostic.unit ?? ''}` : ''}`));
      }
      list.append(item);
    }
    if (!list.children.length) list.append(element('li', 'Constraint diagnostics are not available for these conditions.', 'muted'));
  }
  function renderOpportunities(result) {
    const opportunities = $('heating-explorer-opportunities'); opportunities.replaceChildren();
    for (const opportunity of result.opportunities ?? []) {
      const card = element('div', null, 'heating-explorer-opportunity');
      card.append(element('h4', opportunity.title), element('p', opportunity.detail));
      const changed = Object.entries(opportunity.overrides ?? {}).map(([key, value]) => {
        const control = result.controls?.find(control => control.key === key);
        return `${control?.label ?? humanize(key)} ${decimal(value)}${control?.unit ? ` ${control.unit}` : ''}`;
      }).join(' · ');
      card.append(element('p', `${Number.isFinite(opportunity.additionalBenefitCents) ? `${money(opportunity.additionalBenefitCents)} additional estimated saving. ` : ''}${changed}`));
      if (opportunity.evidence) card.append(element('p', opportunity.evidence, 'muted'));
      if (opportunity.overrides && Object.keys(opportunity.overrides).length) {
        const button = element('button', 'Use in scenario', 'secondary-button'); button.type = 'button';
        button.addEventListener('click', () => {
          for (const [key, value] of Object.entries(opportunity.overrides)) actions.edit(key, value);
          const first = Object.keys(opportunity.overrides).map(key => controls.get(key)).find(Boolean);
          if (!first) return;
          if ($('heating-explorer-advanced').contains(first.input)) $('heating-explorer-advanced').open = true;
          const field = first.row.querySelector('.app-select-trigger') ?? first.input;
          field.scrollIntoView({ block: 'center' });
          field.focus({ preventScroll: true });
        }); card.append(button);
      }
      opportunities.append(card);
    }
    $('heating-explorer-opportunities-section').hidden = !opportunities.children.length;
  }
  /** One indoor-average chart. `series` lists [summary, style] in drawing
   * order; the last is the primary path whose allowance and treatment
   * windows are shaded. Normal heating stays the shared reference path.
   * The axis fits the predicted paths; a wider allowance is cut at its edges. */
  function renderChart({ figure: figureId, plot: plotId, uncertainty: uncertaintyId }, series, referenceC) {
    const usable = point => Number.isFinite(point?.at) && Number.isFinite(point?.indoorC);
    // A reference path without a usable forecast is left out; the chart needs only its primary path.
    const paths = series.map(([summary, style], index) => ({ style, primary: index === series.length - 1, raw: summary?.trajectory ?? [],
      points: (summary?.trajectory ?? []).filter(usable) })).filter(path => path.primary || path.points.length >= 2);
    const primary = series.at(-1)?.[0], capturedAt = primary?.through;
    const forecastOnly = (primary?.trajectory ?? []).filter(point => !point.measured);
    const bands = heatingUncertaintyBands(forecastOnly);
    const allowanceAvailable = point => Number.isFinite(point.uncertaintyC) && point.uncertaintyC >= 0;
    const figure = $(figureId); figure.hidden = !paths.at(-1) || paths.at(-1).points.length < 2;
    const keys = style => figure.querySelectorAll(`.heating-chart-${style}`);
    for (const key of keys('reference')) key.hidden = !Number.isFinite(referenceC);
    for (const style of ['normal', 'current']) for (const key of keys(style)) key.hidden = !paths.some(path => path.style === style);
    $(plotId).replaceChildren();
    if (figure.hidden) { $(uncertaintyId).textContent = ''; return; }
    const all = paths.flatMap(path => path.points), start = Math.min(...all.map(point => point.at)), end = Math.max(...all.map(point => point.at));
    // Treatment windows of the primary path that fall inside the chart, as in the phase timeline.
    const schedule = primary?.schedule;
    const windows = (schedule ? [[schedule.preheatStart, schedule.preheatEnd, 'var(--chart-firewood)'],
      [schedule.reductionStart, schedule.reductionEnd, 'var(--chart-outdoor)']] : []).filter(([from, to]) => to > from && to > start && from < end);
    for (const key of keys('window')) key.hidden = !windows.length;
    const measuredPart = Number.isFinite(capturedAt) && capturedAt > start && capturedAt < end;
    const values = all.map(point => point.indoorC);
    if (Number.isFinite(referenceC)) values.push(referenceC);
    // Readable steps of 0.25, 0.5 or 1 °C over at least a one-degree span.
    let low = Math.min(...values) - .2, high = Math.max(...values) + .2;
    if (high - low < 1) { const middle = (low + high) / 2; low = middle - .5; high = middle + .5; }
    const step = high - low <= 1 ? .25 : high - low <= 3 ? .5 : 1;
    low = Math.floor(low / step) * step; high = Math.ceil(high / step) * step;
    const clipped = bands.some(points => points.some(point => point.indoorC - point.uncertaintyC < low || point.indoorC + point.uncertaintyC > high));
    const uncertaintyMissing = paths.at(-1).points.some(point => !allowanceAvailable(point));
    const allowanceLabel = !bands.length ? 'Forecast uncertainty unavailable'
      : `Shaded band: how far the temperature may miss the forecast line, either way${uncertaintyMissing ? '; gaps are unknown' : ''}${clipped ? '; cut off at the chart edge' : ''}`;
    $(uncertaintyId).textContent = allowanceLabel;
    const width = Math.max(250, $(plotId).clientWidth || 748), plotStart = 40, plotEnd = width - 18, top = 20, bottom = 164;
    const x = at => plotStart + (Math.min(end, Math.max(start, at)) - start) / Math.max(1, end - start) * (plotEnd - plotStart);
    const y = c => bottom - (c - low) / (high - low) * (bottom - top);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', `0 0 ${width} 196`); svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', `Indoor average${measuredPart ? `, measured until ${atTime(capturedAt)} and then predicted,` : ' predicted'} for ${paths.map(({ style }) => ({ normal: 'Normal heating', current: 'the current plan', scenario: 'your scenario' })[style]).join(', ')}, from ${decimal(low)} to ${decimal(high)} degrees, ${period(start, end)}. ${allowanceLabel}. The figures above list the extremes.`);
    const part = (tag, attributes, text, parent = svg) => {
      const node = document.createElementNS(svg.namespaceURI, tag);
      for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
      if (text != null) node.textContent = text; parent.append(node); return node;
    };
    const clipId = `${plotId}-clip`;
    part('rect', { x: plotStart, y: top, width: plotEnd - plotStart, height: bottom - top }, null, part('clipPath', { id: clipId }));
    for (const [from, to, color] of windows) {
      part('rect', { x: x(from), y: top, width: Math.max(1, x(to) - x(from)), height: bottom - top, fill: color, opacity: '.1' });
    }
    for (let value = low; value <= high + 1e-9; value += step) {
      part('line', { x1: plotStart, x2: plotEnd, y1: y(value), y2: y(value), stroke: 'var(--grid)', 'stroke-width': 1 });
      part('text', { x: plotStart - 8, y: y(value) + 4, fill: 'var(--muted)', 'text-anchor': 'end', 'font-size': 10 },
        `${value.toFixed(step < .5 ? 2 : 1)}°`);
    }
    if (Number.isFinite(referenceC)) part('line', { x1: plotStart, x2: plotEnd, y1: y(referenceC), y2: y(referenceC),
      stroke: 'var(--muted)', 'stroke-width': 1, 'stroke-dasharray': '10 5', opacity: '.55', 'vector-effect': 'non-scaling-stroke' });
    const clippedGroup = part('g', { 'clip-path': `url(#${clipId})` });
    for (const points of bands) {
      const band = [...points.map(point => `${x(point.at)},${y(point.indoorC + point.uncertaintyC)}`),
        ...[...points].reverse().map(point => `${x(point.at)},${y(point.indoorC - point.uncertaintyC)}`)];
      part('polygon', { points: band.join(' '), fill: 'var(--chart-indoor)', opacity: '.1' }, null, clippedGroup);
    }
    if (measuredPart) {
      part('line', { x1: x(capturedAt), x2: x(capturedAt), y1: top, y2: bottom, stroke: 'var(--muted)', 'stroke-width': 1, opacity: '.7' });
      const label = { y: top - 6, fill: 'var(--muted)', 'font-size': 10 };
      if (x(capturedAt) - plotStart > 70) part('text', { x: x(capturedAt) - 6, 'text-anchor': 'end', ...label }, '← Measured');
      if (plotEnd - x(capturedAt) > 65) part('text', { x: x(capturedAt) + 6, 'text-anchor': 'start', ...label }, 'Forecast →');
    }
    const styles = { normal: { stroke: 'var(--muted)', 'stroke-width': 2, 'stroke-dasharray': '1.5 3.5', 'stroke-linecap': 'round' },
      current: { stroke: 'var(--muted)', 'stroke-width': 2, 'stroke-dasharray': '6 4' },
      scenario: { stroke: 'var(--chart-indoor)', 'stroke-width': 2.5 } };
    for (const { raw, style } of paths) {
      // Unavailable points break the line instead of bridging the gap.
      let connected = false;
      const path = raw.map(point => {
        if (!usable(point)) { connected = false; return ''; }
        const command = connected ? 'L' : 'M'; connected = true;
        return `${command}${x(point.at).toFixed(1)},${y(point.indoorC).toFixed(1)}`;
      }).filter(Boolean).join(' ');
      part('path', { d: path, fill: 'none', 'vector-effect': 'non-scaling-stroke', ...styles[style] });
    }
    for (const at of heatingTimeTicks(start, end, Math.max(2, Math.floor((plotEnd - plotStart) / 90)))) {
      const position = x(at);
      part('line', { x1: position, x2: position, y1: bottom, y2: bottom + 4, stroke: 'var(--grid)', 'stroke-width': 1 });
      part('text', { x: position, y: 187, fill: 'var(--muted)', 'font-size': 10,
        'text-anchor': position - plotStart < 30 ? 'start' : plotEnd - position < 30 ? 'end' : 'middle' }, tickFormat.format(at));
    }
    $(plotId).append(svg);
  }
  /** Columns are [title, summary]. A cycle is listed as whole-cycle totals
   * beside Normal heating over its own period; otherwise the forecast is listed. */
  function renderBreakdown(id, columns) {
    const table = element('table', null, 'heating-explorer-table');
    const head = element('thead'), titles = element('tr'), body = element('tbody');
    const cycles = columns.filter(([, summary]) => summary?.total);
    const unit = (value, suffix) => Number.isFinite(value) ? `${decimal(value)} ${suffix}` : 'Unavailable';
    const room = value => value ? `${unit(value.valueC, '°C')}${Number.isFinite(value.at) ? ` · ${atTime(value.at)}${value.measured === true ? ', measured' : ''}` : ''}` : 'Unavailable';
    const total = read => summary => summary.total?.available ? read(summary.total, summary) : summary.total ? 'Unavailable' : '—';
    const recoveryEnd = value => value.recovery.status === 'beyond-forecast' ? `After ${atTime(value.forecastEndAt)}`
      : `${atTime(value.recovery.at)}${value.recovery.status === 'estimated' ? ', forecast' : ''}`;
    const fields = cycles.length ? [
      ['Cycle', summary => capitalized(heatingCycleDescription(summary) ?? (summary.total ? 'Ends now' : 'None'))],
      ['Total against Normal heating', total(value => outcomeText(value.savingCents))],
      ['Likely range', total(value => rangeText(value.rangeCents))],
      ['Recorded so far', total(value => Number.isFinite(value.soFarCents) ? outcomeText(value.soFarCents) : 'Not started')],
      ['Total if recovery needs the electric heater', total(value => Number.isFinite(value.savingWithHeaterCents) ? outcomeText(value.savingWithHeaterCents) : '—')],
      ['Period compared', total(value => period(value.startAt, value.endAt))],
      ['Heating cost', total(value => money(value.costCents))],
      ['Heating cost, Normal heating', total(value => money(value.normalCostCents))],
      ['Electricity', total(value => unit(value.kwh, 'kWh'))],
      ['Electricity, Normal heating', total(value => unit(value.normalKwh, 'kWh'))],
      ['Electric heater electricity', total(value => unit(value.auxiliaryKwh, 'kWh'))],
      ['Indoor average at the start', total(value => unit(value.startIndoorC, '°C'))],
      ['Lowest indoor average', total(value => room(value.minimum))],
      ['Highest indoor average', total(value => room(value.maximum))],
      ['Heat still to repay now', total(value => Number.isFinite(value.owedKwh) ? unit(value.owedKwh, 'kWh') : '—')],
      ['Back to Normal', total(recoveryEnd)],
    ] : [
      ['Space-heating cost', summary => money(summary.outcomes?.costCents)],
      ['Space-heating electricity', summary => unit(summary.outcomes?.electricityKwh, 'kWh')],
      ['Electric heater electricity', summary => unit(summary.outcomes?.auxiliaryKwh, 'kWh')],
      ['Lowest indoor average', summary => room(summary.outcomes?.coldestIndoor)],
      ['Highest indoor average', summary => room(summary.outcomes?.warmestIndoor)],
      ['Largest temperature uncertainty allowance', summary => unit(summary.outcomes?.uncertaintyC, '°C')],
    ];
    for (const title of [cycles.length ? 'Whole cycle' : 'Forecast', ...columns.map(([title]) => title)]) { const th = element('th', title); th.scope = 'col'; titles.append(th); }
    head.append(titles); table.append(head);
    for (const [label, value] of fields) {
      const row = element('tr'), title = element('th', label); title.scope = 'row';
      row.append(title, ...columns.map(([, summary]) => element('td', value(summary ?? {})))); body.append(row);
    }
    table.append(body); $(id).replaceChildren(table);
  }
  function metricCards(id, metrics) {
    $(id).replaceChildren(...metrics.map((metric, index) => {
      const card = element('div', null, 'heating-explorer-metric');
      if (metric.primary) card.dataset.primary = 'true';
      const value = element('strong');
      setStatusDetail(value, { label: metric.value, title: metric.label, detail: metric.explain, key: `${id}:${index}` });
      card.append(element('span', metric.label), value, element('small', metric.detail));
      return card;
    }));
  }
  /** Charts need laid-out widths, so they redraw on resize as well. */
  function drawCharts(result) {
    if (!result) return;
    const referenceC = (result.current ?? result.normal)?.outcomes?.coldestIndoor?.referenceC;
    // A cycle is drawn whole: measured so far, then its forecast.
    const whole = summary => summary?.total?.available
      ? { schedule: summary.schedule, trajectory: summary.total.trajectory, through: summary.total.through } : summary;
    const reference = summary => summary?.total?.available ? { trajectory: summary.total.normalTrajectory } : result.normal;
    renderChart({ figure: 'heating-explorer-current-chart', plot: 'heating-explorer-current-chart-plot', uncertainty: 'heating-explorer-current-chart-uncertainty' },
      result.current?.schedule ? [[reference(result.current), 'normal'], [whole(result.current), 'scenario']] : [[result.normal ?? result.current, 'scenario']], referenceC);
    if (result.previewId) renderChart({ figure: 'heating-explorer-chart', plot: 'heating-explorer-chart-plot', uncertainty: 'heating-explorer-chart-uncertainty' },
      [[reference(result.scenario), 'normal'], ...(result.scenario?.separateCycle ? [] : [[whole(result.current), 'current']]), [whole(result.scenario), 'scenario']], referenceC);
  }
  function renderResult(result) {
    renderTrial(result);
    const matchingApproval = result.current?.approvalId && result.current.approvalId === result.activeTrial?.id;
    $('heating-explorer-current-source').textContent = matchingApproval
      ? `Captured from the cycle approved ${atTime(result.activeTrial.approvedAt)}. The approval record below has its latest status.`
      : result.current?.approvalId ? result.activeTrial
        ? 'This captured plan belongs to a different approval than the record below.'
        : 'This captured plan belongs to an approved cycle. Its approval record is unavailable in this capture.' : '';
    $('heating-explorer-current-source').hidden = !result.current?.approvalId;
    $('heating-explorer-view-approval').hidden = !matchingApproval;
    $('heating-explorer-phase').textContent = `Now: ${awaitingConfirmation(result.current) ? 'Confirming recovery' : phaseName(result.current?.phase ?? result.current?.action)}`;
    setText('heating-explorer-current-headline', heatingPlanOverview(result).headline);
    const reason = reasonsText((result.current?.reasons ?? []).filter(key => !GENERIC_REASONS.has(key)));
    setText('heating-explorer-reason', reason); $('heating-explorer-reason').hidden = !reason;
    timeline('heating-explorer-timeline', result.current);
    metricCards('heating-explorer-current-metrics', heatingForecastMetrics(result));
    drawCharts(result);
    const fresh = heatingFreshCalculationNote(result);
    setText('heating-explorer-fresh-note', fresh); $('heating-explorer-fresh-note').hidden = !fresh;
    setText('heating-explorer-current-figures-title', result.current?.schedule ? 'Whole cycle against Normal heating' : 'Normal heating forecast');
    renderBreakdown('heating-explorer-current-breakdown', result.current?.schedule
      ? [['Current plan', result.current]] : [['Normal heating', result.normal ?? result.current]]);
    renderConstraints('heating-explorer-constraints', result.current?.constraints, { selected: true });
    const limitations = $('heating-explorer-limitations'); limitations.replaceChildren();
    for (const limitation of result.limitations ?? []) limitations.append(element('li', limitation));
    $('heating-explorer-comparison-section').hidden = !result.previewId;
    if (!result.previewId) return;
    renderConstraints('heating-explorer-scenario-constraints', result.constraints);
    setText('heating-explorer-comparison-summary', heatingComparisonSummary(result));
    const difference = heatingComparisonDifference(result);
    setText('heating-explorer-difference-value', difference.value); setText('heating-explorer-difference-detail', difference.detail);
    metricCards('heating-explorer-metrics', heatingComparisonMetrics(result));
    timeline('heating-explorer-scenario-timeline', result.scenario);
    $('heating-explorer-scenario-evidence').textContent = heatingEvidenceText(result.evidence);
    // A cycle that only follows the current one is not an alternative to it.
    const separate = result.scenario?.separateCycle === true;
    renderBreakdown('heating-explorer-breakdown', [...(separate ? [] : [['Current plan', result.current]]), ['Your scenario', result.scenario]]);
    setText('heating-explorer-breakdown-title', separate ? 'All figures for your scenario' : 'All figures: current plan & your scenario');
    $('heating-explorer-chart-current-key').hidden = separate;
    const illustrative = result.illustrative;
    $('heating-explorer-illustrative').hidden = !illustrative;
    $('heating-explorer-illustrative-description').textContent = illustrative ? [
      `Illustrative ${illustrative.schedule ? `${heatingDuration(reductionHours(illustrative.schedule))} reduction` : 'prediction'} only.`,
      illustrative.extrapolated ? 'Outside demonstrated coverage.' : '',
      Number.isFinite(illustrative.outcomes?.maxIndoorDropC) ? `Largest predicted drop below the Normal reference ${decimal(illustrative.outcomes.maxIndoorDropC)} °C.` : '',
      illustrative.total?.available ? `Whole cycle against Normal heating: ${outcomeText(illustrative.total.savingCents)}.` : '',
      reasonsText(illustrative.reasons)].filter(Boolean).join(' ') : '';
    const cycle = heatingCycleDescription(result.scenario);
    $('heating-explorer-application-summary').textContent = cycle
      ? `Approval covers your scenario: ${cycle}, followed by recovery to Normal heating.` : 'This scenario has no cycle to approve.';
    // Approval dates describe an approval that is currently possible.
    facts('heating-explorer-application-dates', result.application?.allowed === true ? [
      ...(Number.isFinite(result.application?.latestStartAt) ? [['Latest start', atTime(result.application.latestStartAt)]] : []),
      ...(Number.isFinite(result.application?.expiresAt) ? [['Authorization deadline', atTime(result.application.expiresAt)]] : []),
    ] : []);
  }
  function render(state) {
    if (!dialog.open) return;
    const { result, busy } = state;
    setText('heating-explorer-message', state.message);
    $('heating-explorer-message').dataset.error = String(state.error);
    $('heating-explorer-message').dataset.loading = String(busy && !result);
    $('heating-explorer-snapshot-bar').hidden = !result && !state.error;
    $('heating-explorer-snapshot').hidden = !result;
    $('heating-explorer-refresh').textContent = result ? 'Refresh conditions' : 'Retry loading';
    setText('heating-explorer-receipt', state.receipt?.message ?? '');
    $('heating-explorer-receipt').dataset.error = String(state.receipt?.error === true);
    $('heating-explorer-content').hidden = !result;
    $('heating-explorer-content').setAttribute('aria-busy', String(busy));
    $('heating-explorer-refresh').disabled = busy || !status || isReadOnlyReplica(status) || status.input === 'offline';
    if (!result) return;
    if (controlsSnapshot !== result.snapshotId) { renderControls(result); renderOpportunities(result); controlsSnapshot = result.snapshotId; }
    if (renderedResult !== result) { renderResult(result); renderedResult = result; }
    for (const [key, row] of controls) {
      const value = state.limits[key];
      if (row.control.type === 'checkbox') row.input.checked = value === true;
      else if (String(value ?? '') !== row.input.value) row.input.value = value == null ? '' : String(value);
      row.input.disabled = busy || ['maxTrialCostCents', 'learningPriorityPriceCents'].includes(key) && state.limits.learningTrials !== true;
      row.row.dataset.changed = String(value !== row.control.value);
    }
    $('heating-explorer-learning').dataset.enabled = String(state.limits.learningTrials === true);
    const contextBudget = result.learningContext?.remainingAutomaticAllowanceCents;
    const capturedLimit = controls.get('maxTrialCostCents')?.control.value;
    const budgetEdited = state.limits.maxTrialCostCents !== capturedLimit;
    const automaticPermission = result.learningContext?.automaticEnabled;
    $('heating-explorer-learning-context').textContent = [
      typeof automaticPermission === 'boolean' ? `Automatic trial permission: ${automaticPermission ? 'enabled' : 'disabled'}.` : 'Captured automatic trial permission is unavailable.',
      Number.isFinite(contextBudget) ? `Captured trial allowance available for a new automatic trial: ${money(contextBudget)}.` : 'Captured automatic trial allowance is unavailable.',
      Number.isFinite(capturedLimit) ? `Automatic per-cycle limit: ${money(capturedLimit)}.` : '',
      state.limits.learningTrials !== true ? 'These values are retained but are not used while trials are disabled.'
        : budgetEdited ? 'The edited trial allowance applies only to this cycle if approved.' : 'An unchanged value keeps the captured automatic trial allowance.',
    ].filter(Boolean).join(' ');
    $('heating-explorer-snapshot').textContent = `${state.stale ? 'Plan capture needs refreshing' : 'Plan captured'} · ${atTime(result.snapshotAt)} · Europe/Helsinki`;
    $('heating-explorer-calculate').disabled = busy;
    $('heating-explorer-calculate').textContent = busy ? 'Working' : state.stale ? 'Update & compare' : 'Compare scenario';
    $('heating-explorer-reset').disabled = busy || !state.dirty && !result.previewId && !state.error;
    for (const button of $('heating-explorer-opportunities').querySelectorAll('button')) button.disabled = busy;
    $('heating-explorer-dirty').hidden = !state.dirty || !result.previewId;
    const context = [status?.input === 'simulated' ? 'Simulated installation: all conditions and outcomes are synthetic.' : '',
      status?.automation?.home?.enabled === false ? 'Automatic control is paused. Heating can continue. Exploring does not enable automatic control.' : '',
      result.indoorInput?.estimated ? `The captured indoor average includes an estimate for one or two unavailable rooms, which keep their configured weights.${Number.isFinite(result.indoorInput.uncertaintyC) ? ` Its starting uncertainty is ±${decimal(result.indoorInput.uncertaintyC)} °C.` : ' Its uncertainty is unavailable.'} The uncertainty does not tighten the comfort limits, and the estimate adds no learning evidence.` : '',
      state.stale ? 'Conditions may have changed. Refresh before comparing or applying; this preview keeps its original inputs.' : ''].filter(Boolean).join(' ');
    setText('heating-explorer-context', context); $('heating-explorer-context').hidden = !context;
    const admin = status?.webAccess?.role === 'admin';
    const canApply = admin && !busy && !state.dirty && !state.stale && !!result.previewId && result.application?.allowed === true;
    setControlDisabled($('heating-explorer-apply'), !canApply);
    $('heating-explorer-apply').textContent = result.application?.replacesApprovalId ? 'Replace approved cycle' : 'Approve one cycle';
    $('heating-explorer-apply').hidden = !admin;
    const blocked = canApply ? '' : [!admin ? 'Family can explore. Admin sign-in is required to approve a scenario.' : '',
      busy ? '' : state.stale ? 'Use Update & compare to refresh conditions and calculate your edited limits before approval.'
        : state.dirty ? 'Compare your edited limits before approval.' : result.application?.reason ?? ''].filter(Boolean).join(' ');
    setText('heating-explorer-application-help', blocked); $('heating-explorer-application-help').hidden = !blocked;
    const trial = result.activeTrial;
    $('heating-explorer-cancel').hidden = !admin || !validTrial(trial);
    setControlDisabled($('heating-explorer-cancel'), busy);
    if (state.stale && !wasStale) $('heating-explorer-context').setAttribute('role', 'status');
    wasStale = state.stale;
  }
  function renderRecorded() {
      const display = homePlannedChange(status);
      $('heating-explorer-content').hidden = true;
      $('heating-explorer-snapshot-bar').hidden = false;
      $('heating-explorer-snapshot').hidden = false;
      $('heating-explorer-snapshot').textContent = 'Recorded view';
      setText('heating-explorer-message', `${display.value}. ${display.detail} Live plan exploration is unavailable in this view.`);
      $('heating-explorer-message').dataset.error = 'false';
      $('heating-explorer-message').dataset.loading = 'false';
      $('heating-explorer-receipt').textContent = '';
      $('heating-explorer-refresh').disabled = true;
      $('heating-explorer-refresh').textContent = 'Refresh conditions';
  }
  async function open() {
    if (dialog.open) return;
    dialog.showModal(); opener.setAttribute('aria-expanded', 'true'); $('heating-explorer-close').focus();
    if (!status || isReadOnlyReplica(status) || status.input === 'offline') {
      renderRecorded(); return;
    }
    const saved = actions.snapshot();
    render(saved);
    if (!saved.result || saved.stale) await actions.load({ preserveDraft: true });
  }
  const close = () => { if (dialog.open) dialog.close(); };
  opener.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); void open(); });
  $('heating-explorer-close').addEventListener('click', close);
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    closeStatusDetails(document);
    opener.setAttribute('aria-expanded', 'false'); opener.focus({ preventScroll: true });
  });
  $('heating-explorer-refresh').addEventListener('click', () => { void actions.load({ preserveDraft: true }); });
  $('heating-explorer-reset').addEventListener('click', () => actions.reset());
  $('heating-explorer-view-approval').addEventListener('click', viewApproval);
  $('heating-explorer-form').addEventListener('submit', event => { event.preventDefault(); void actions.compare(); });
  $('heating-explorer-apply').addEventListener('click', async () => {
    if (approving || status?.webAccess?.role !== 'admin') return;
    const state = actions.snapshot();
    if (state.busy || state.dirty || state.stale || !state.result?.application?.allowed) return;
    const previewId = state.result.previewId;
    approving = true;
    closeStatusDetails(document);
    try {
      const replacing = !!state.result.application?.replacesApprovalId;
      const accepted = await confirm({ document, title: replacing ? 'Replace the approved heating cycle?' : 'Approve this heating cycle?',
        message: heatingApprovalText(state.result), action: replacing ? 'Replace approved cycle' : 'Approve one cycle' });
      if (accepted && status?.webAccess?.role === 'admin'
        && actions.snapshot().result?.previewId === previewId && await actions.apply()) {
        await afterMutation();
        if (dialog.open) viewApproval();
      }
    } finally { approving = false; }
  });
  $('heating-explorer-cancel').addEventListener('click', async () => {
    if (status?.webAccess?.role !== 'admin') return;
    if (await actions.cancel()) await afterMutation();
  });
  const Observer = document.defaultView?.ResizeObserver;
  if (Observer) {
    const observer = new Observer(() => {
      const margin = `${dialog.querySelector('.heating-explorer-header').offsetHeight + 24}px`;
      dialog.style.setProperty('--heating-explorer-control-scroll-margin', margin);
      $('heating-explorer-comparison-section').style.scrollMarginTop = margin;
      $('heating-explorer-form').style.scrollMarginTop = margin;
      $('heating-simulator-title').style.scrollMarginTop = margin;
      if (dialog.open && renderedResult) drawCharts(renderedResult);
    });
    observer.observe(dialog);
    observer.observe(dialog.querySelector('.heating-explorer-header'));
  }
  return { open, close, actions,
    update(next) {
      const previous = status; status = next; receivedAt = Date.now();
      if (isReadOnlyReplica(next) || next?.input === 'offline' || !next) {
        const transition = !next || previous && !isReadOnlyReplica(previous) && previous.input !== 'offline';
        if (dialog.open && transition) close();
        actions.clear();
        if (dialog.open) renderRecorded();
      } else {
        if (actions.snapshot().result && previous?.decision && next.decision) {
          const signature = value => JSON.stringify({ schedule: value.decision.plan?.schedule ?? null,
            phase: value.decision.phase ?? null, trial: value.decision.plan?.userTrial?.id ?? null });
          const captured = actions.snapshot().result.current;
          const capturedSignature = JSON.stringify({ schedule: captured?.schedule ?? null,
            phase: captured?.phase ?? null, trial: captured?.approvalId ?? null });
          if (signature(previous) !== signature(next) && signature(next) !== capturedSignature)
            actions.markStale({ schedule: next.decision.plan?.schedule ?? null, phase: next.decision.phase ?? null,
              approvalId: next.decision.plan?.userTrial?.id ?? null });
        }
        if (Object.hasOwn(next, 'heatingScenario')) actions.updateTrial(next.heatingScenario);
        if (dialog.open) render(actions.snapshot());
      }
    },
    tick() {
      if (!dialog.open) return;
      if (!status || isReadOnlyReplica(status) || status.input === 'offline') renderRecorded();
      else actions.tick();
    },
    clear() { close(); actions.clear(); controlsSnapshot = undefined; renderedResult = undefined; renderedTrialId = undefined; },
  };
}
