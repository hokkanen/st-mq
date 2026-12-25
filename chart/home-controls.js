import { isReadOnlyReplica } from './replica-status.js';
import { HEATING_STRATEGIES } from '../src/domain/heating-strategy.js';

const finnishInput = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Helsinki', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** datetime-local fields show house time, regardless of the browser's timezone. */
export function finnishDateTime(value) {
  if (value == null) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const parts = Object.fromEntries(finnishInput.formatToParts(date).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export function temporaryValues(status) {
  const occupancy = status.settings?.occupancy;
  const away = occupancy?.mode === 'away' && Date.parse(occupancy.returnAt) > status.now;
  return { awayUntilLocal: away ? finnishDateTime(occupancy.returnAt) : '',
    pauseUntilLocal: status.override?.expiresAt > status.now ? finnishDateTime(status.override.expiresAt) : '' };
}

/** Automation permission belongs to the selected feature; manual commands are independent. */
export function priceControlState(status = {}, { feature = 'home', enabled = true, paused = false, away = false } = {}) {
  // The saved permission is a recorded choice, not evidence of current control.
  if (isReadOnlyReplica(status)) {
    const saved = status.automation?.[feature];
    return { label: typeof saved?.enabled !== 'boolean' || saved.error || !Number.isFinite(saved.snapshotAt) ? 'Unavailable'
      : paused || !saved.enabled ? 'Paused' : away ? 'Away · Automatic' : 'Automatic', state: 'muted' };
  }
  if (status.input === 'offline') return { label: 'History viewer', state: 'muted' };
  if (paused) return { label: 'Paused', state: 'paused' };
  if (enabled !== true) return { label: 'Unavailable', state: 'muted' };
  const automation = status.automation?.[feature];
  if (!automation) return { label: 'Unavailable', state: 'muted' };
  if (!automation.enabled) return { label: 'Paused', state: 'paused' };
  if (automation.available === false) return { label: 'Unavailable', state: 'muted' };
  return { label: away ? 'Away · Automatic' : 'Automatic', state: 'active' };
}

export function activeRates(status) {
  return status.contract?.periods?.find(period => Number(period.from) <= status.now
    && (period.to == null || Number(period.to) > status.now)) ?? null;
}

/** Every current contract supplies an explicit tax basis, including historical rates. */
export function rateRows(period) {
  if (!period || typeof period.transferRates?.vatIncluded !== 'boolean') return [];
  const multiplier = 1 + period.vatRate;
  const rows = [['Retailer margin', period.marginCtPerKwh], ['Electricity tax', period.taxCtPerKwh]]
    .map(([name, excludingVat]) => ({ name, excludingVat, includingVat: excludingVat * multiplier }));
  const transfer = period.transferRates;
  if (transfer) {
    const choices = period.tariff === 'seasonal'
      ? [['Winter day transfer', transfer.winterDayCtPerKwh], ['Other times transfer', transfer.otherCtPerKwh]]
      : [['Day transfer', transfer.dayCtPerKwh], ['Night transfer', transfer.nightCtPerKwh]];
    for (const [name, value] of choices) {
      rows.push({ name, excludingVat: transfer.vatIncluded === false ? value : value / multiplier,
        includingVat: transfer.vatIncluded === false ? value * multiplier : value });
    }
  }
  return rows;
}

/** Policy summaries use the current snapshot, never inventing missing settings. */
export function homePolicyValues(status = {}) {
  const settings = status.settings ?? {}, comfort = settings.comfort ?? {};
  const strategy = HEATING_STRATEGIES.find(option => option.id === settings.savingsStrategy);
  const parameters = status.learning?.parameters ?? {};
  const amount = value => new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 }).format(value);
  const money = value => `${value < 0 ? '−' : ''}€${amount(Math.abs(value) / 100)}`;
  const trialBudget = parameters.learningTrials === false ? 'Learning trials are disabled in configuration.'
    : parameters.learningTrials === true && Number.isFinite(parameters.trialBudgetCentsPerDay) && Number.isFinite(parameters.maxTrialCostCents)
      ? `Learning trials are enabled, with ${Number.isFinite(parameters.learningTrialTargetPerDay) ? `a maximum of ${parameters.learningTrialTargetPerDay} automatic attempts per Finnish day` : 'the configured daily limit'} and an estimated extra cost allowance of ${money(parameters.maxTrialCostCents)} per trial and ${money(parameters.trialBudgetCentsPerDay)} per day. Duration follows heating demand within configured ceilings. Current inputs, comfort, completed recovery and remaining allowance determine whether a trial can run. Initial exposure is a reservation that may grow within the allowance. Any unfunded exposure during an accepted cycle is tracked separately. Another automatic trial requires one continuous observed Normal hour after recovery.`
      : 'Learning-trial settings are unavailable.';
  const economics = status.decision?.plan?.economics;
  const benefit = status.decision?.plan?.trial === true
    ? 'This is a bounded learning trial, not a cycle admitted for predicted savings.'
    : Number.isFinite(economics?.lowerBenefitCents) && Number.isFinite(economics?.hurdleCents)
      ? `Latest available cycle comparison: ${money(economics.lowerBenefitCents)} conservative space-heating benefit against a ${money(economics.hurdleCents)} required benefit. Both are estimates and may be retained from an earlier calculation; current checks still determine execution.` : '';
  const durations = ['maxPreheatHours', 'maxReductionHours', 'maxAwayReductionHours', 'maxUnobservedReductionHours']
    .every(key => Number.isFinite(parameters[key]))
    ? `Configured ceilings: preheat ${amount(parameters.maxPreheatHours)} h; reduction ${amount(parameters.maxReductionHours)} h at home or ${amount(parameters.maxAwayReductionHours)} h away. Without fresh native setting observations and enabled native writes, a newly planned reduction is additionally capped at ${amount(parameters.maxUnobservedReductionHours)} h. Comfort, equipment and forecast coverage can shorten these limits. Demonstrated durations describe independent validation coverage.`
    : 'Configured duration limits are unavailable.';
  const weights = Object.entries(status.observations?.indoor?.weights ?? {}).filter(([, weight]) => Number.isFinite(weight) && weight > 0);
  const totalWeight = weights.reduce((total, [, weight]) => total + weight, 0);
  const sensorNames = { indoor_temperature: 'Upstairs', downstairs_temperature: 'Downstairs', bedroom_temperature: 'Bedroom' };
  return {
    strategy: strategy ? `${strategy.label} (${strategy.retainedBenefitFraction * 100}%)` : 'Unavailable', strategyId: strategy?.id ?? null,
    preheat: Number.isFinite(settings.preheatRoomBoostC) ? `${amount(settings.preheatRoomBoostC)} °C` : 'Unavailable',
    maximumRise: Number.isFinite(comfort.maxRiseC) ? `${amount(comfort.maxRiseC)} °C` : 'Unavailable',
    maximumDrop: Number.isFinite(comfort.maxDropC) ? `${amount(comfort.maxDropC)} °C` : 'Unavailable',
    indoorAverage: totalWeight > 0 ? `Configured indoor average: ${weights.map(([key, weight]) => `${sensorNames[key] ?? 'Sensor'} ${amount(100 * weight / totalWeight)}%`).join(' · ')}. Missing sensors keep their weights; an estimate from the other rooms can replace one or two of them for control. It does not tighten the limits or train the model.`
      : 'Comfort limits use the configured indoor sensor weights. Current weights are unavailable.',
    limits: Number.isFinite(comfort.maxDropC) && Number.isFinite(comfort.maxRiseC)
      ? `−${amount(comfort.maxDropC)} / +${amount(comfort.maxRiseC)} °C` : 'Limits unavailable',
    trialBudget, benefit, durations,
  };
}

/** Keep native disclosures and selection summaries stable through status polling. */
export function renderHomePolicy(document, status) {
  const policy = homePolicyValues(status);
  for (const [id, value] of Object.entries({
    'home-savings-strategy': policy.strategy, 'home-preheat-setting': policy.preheat,
    'home-maximum-rise': policy.maximumRise, 'home-policy-trials': policy.trialBudget,
    'drop': policy.maximumDrop, 'home-policy-indoor-average': policy.indoorAverage,
    'home-policy-durations': policy.durations, 'home-policy-economics': policy.benefit,
    'home-comfort-limits': status.decision?.comfort?.maxDropApplies === false ? 'Away · limits inactive' : policy.limits,
  })) {
    const node = document.getElementById(id);
    if (node) node.textContent = value;
  }
  for (const strategy of HEATING_STRATEGIES) {
    const selected = strategy.id === policy.strategyId;
    const option = document.getElementById(`home-strategy-${strategy.id}`);
    if (option) option.dataset.selected = String(selected);
    const current = document.getElementById(`home-strategy-${strategy.id}-current`);
    if (current) current.hidden = !selected;
  }
}

/** The control estimate stays separate from measured history and room readings. */
export function homeIndoorEstimate(status = {}, { formatTime = value => new Date(value).toLocaleString('en-GB', { timeZone: 'Europe/Helsinki' }) } = {}) {
  const reading = status.observations?.indoorControl;
  if (reading?.estimated !== true || reading.stale || !Number.isFinite(reading.value)) return null;
  const names = { indoor_temperature: 'Upstairs', downstairs_temperature: 'Downstairs', bedroom_temperature: 'Bedroom' };
  const missing = (reading.estimatedSensors ?? []).map(sensor => names[sensor] ?? 'One room');
  const rooms = missing.join(' and ') || 'One room', several = missing.length > 1;
  const uncertainty = Number.isFinite(reading.uncertaintyC) ? ` Uncertainty of the average: ±${reading.uncertaintyC.toFixed(2)} °C.` : '';
  const anchor = Number.isFinite(reading.anchorAt) ? ` Last complete baseline: ${formatTime(reading.anchorAt)}.` : '';
  return { reading, usable: true, attention: true, label: `${reading.value.toFixed(1)} °C`,
    note: `Partly estimated · ${rooms}`,
    detail: `${rooms} ${several ? 'are' : 'is'} unavailable. ${several ? 'Their' : 'Its'} temperature movement is estimated from the other ${several ? 'room' : 'rooms'} while keeping the configured weights.${uncertainty}${anchor} This estimate supports bounded control; learning and recorded measured temperatures retain the gap.` };
}

/** The published learned reference remains available while planning is pending. */
export function homeReferenceValue(status = {}) {
  return [status.decision?.comfort?.targetC, status.settings?.comfort?.targetC,
    status.learning?.adaptive?.comfortReference?.targetC].find(Number.isFinite);
}

export function homeReferenceSummary(status = {}) {
  const reference = status.learning?.adaptive?.comfortReference;
  const state = status.learning?.adaptive?.comfortLearning;
  if (status.settings?.comfort?.targetC != null || status.decision?.comfort?.source === 'explicit-setting') return 'Configured normal temperature';
  if (reference) return reference.provisional || reference.confidence === 'provisional-heating-demand-baseline'
    ? 'Provisional Normal reference' : 'Learned Normal reference';
  if (Number.isFinite(homeReferenceValue(status))) return 'Planning reference · Normal temperature still learning';
  const reasons = {
    'waiting-for-observations': 'Waiting for measured indoor temperatures',
    'excluded-operation': 'Learning paused during current heating conditions',
    'settling-after-intervention': 'Waiting for normal heating to settle',
    'heating-demand-unavailable': 'Waiting for heating demand',
    learning: 'Learning normal temperature',
  };
  return reasons[state?.status] ?? 'Normal temperature not established';
}
