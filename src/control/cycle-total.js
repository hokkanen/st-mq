import { evaluateCycle, evaluateCyclePair, indoorUncertaintyAt, storedHeatGap, trialCostScenarios } from './planner.js';
import { estimateHeatPumpPerformance, planningSupplyC } from '../domain/heat-pump-performance.js';

const HOUR = 3600000, finite = Number.isFinite;
const PHASE_TIMES = ['preheatStart', 'preheatEnd', 'reductionStart', 'reductionEnd'];
const endedAt = (schedule, now) => ({ ...schedule, ...Object.fromEntries(PHASE_TIMES.map(key => [key, Math.min(schedule[key], now)])) });
const heat = (model, part) => {
  const gap = storedHeatGap(model, part.normal, part.measured);
  return gap.roomKwh + gap.reserveKwh + gap.slabKwh;
};

/** Saving of one path beside Normal once the heat still missing, or left over,
 * is priced. Surplus heat is never worth more than the extra electricity that
 * produced it, so warmth alone cannot turn a costly cycle into a saving. */
function settle(scenario, part, priceCents) {
  const source = estimateHeatPumpPerformance({ ...scenario.model.performance,
    supplyC: planningSupplyC(scenario.equipment), brineC: scenario.equipment?.brineC });
  const laterKwh = heat(scenario.model, part) / Math.max(1, source.cop) * (scenario.config?.scenarioElectricalScale ?? 1);
  const extraCents = part.costCents - part.normalCostCents, extraKwh = part.kwh - part.normalKwh;
  const laterCents = laterKwh * Math.max(0, priceCents ?? 0);
  return laterKwh >= 0 ? { savingCents: -extraCents - laterCents, extraKwh: extraKwh + laterKwh }
    : { savingCents: -extraCents + Math.min(-laterCents, Math.max(0, extraCents)),
      extraKwh: extraKwh - Math.min(-laterKwh, Math.max(0, extraKwh)) };
}
/** How far the saving may lie below and above its estimate: the spread over the
 * paired model scenarios, combined with independent allowances such as input gaps. */
function spread(savings, gapCents = 0) {
  const central = savings[1].savingCents, values = savings.map(row => row.savingCents);
  return { below: Math.hypot(central - Math.min(...values), gapCents), above: Math.hypot(Math.max(...values) - central, gapCents) };
}
const range = (savingCents, { below, above }) => ({ lowCents: savingCents - below, highCents: savingCents + above });

/** Recovery ends within a tolerance, so some heat can still be missing. Normal
 * operation buys it over the following hours: follow both sides over the known
 * prices instead of charging it all at the price of the moment recovery ended. */
function repaidLater(scenario, part, intervals) {
  if (!intervals?.length || !(heat(scenario.model, part) > 0)) return part;
  const follow = initialState => evaluateCycle({ ...scenario, intervals, schedule: null, initialState, includeTail: false, captureTrajectory: false });
  const action = follow(part.measured), reference = follow(part.normal);
  return { costCents: part.costCents + action.spaceHeatingCostCents, kwh: part.kwh + action.spaceHeatingKwh,
    normalCostCents: part.normalCostCents + reference.spaceHeatingCostCents, normalKwh: part.normalKwh + reference.spaceHeatingKwh,
    measured: action.endState, normal: reference.endState };
}
/** Saving of the part of a cycle that has been recorded, with its range.
 * `record.ahead` holds the known prices and weather after its recovery. */
export function recordedCycleSaving(record) {
  if (!record?.central) return null;
  const scenarios = trialCostScenarios(record.inputs), ahead = record.recovery ? record.ahead ?? [] : [];
  const price = ahead.at(-1)?.price ?? record.priceCents;
  const value = (scenario, part) => settle(scenario, repaidLater(scenario, part, ahead), heat(scenario.model, part) > 0 ? price : record.priceCents);
  const settled = value(record.inputs, record.central);
  const allowance = spread(record.simulated.map((part, index) => value(scenarios[index], part)), record.gapCents);
  return { ...settled, allowance, rangeCents: range(settled.savingCents, allowance) };
}

const spent = (rows, from, to) => rows.reduce((sum, row) => {
  const start = row.at - row.durationHours * HOUR;
  const share = Math.max(0, Math.min(row.at, to) - Math.max(start, from)) / Math.max(1, row.at - start);
  return { costCents: sum.costCents + row.costCents * share, kwh: sum.kwh + row.electricityKwh * share };
}, { costCents: 0, kwh: 0 });
const point = (row, measured) => ({ at: row.at, indoorC: row.indoorC, uncertaintyC: measured ? 0 : row.uncertaintyC ?? null,
  phase: row.phase ?? null, measured });

/** One heating cycle from its start to the end of recovery, beside Normal
 * heating over the same period: what has been recorded, what is forecast, and
 * the heat still missing or left over when the forecast ends.
 *
 * The same calculation serves a planned cycle (nothing recorded yet), a running
 * one, and a hypothetical change to a running one. `record` supplies the part
 * already delivered; `args.intervals` must start where it ends. Without a
 * schedule, a running cycle ends now and recovers. For display and the final
 * assessment only: selection and control keep their precautionary comparison. */
export function cycleTotal({ args, schedule, record = null }) {
  if (!record && !schedule) return null;
  const unavailable = reason => ({ available: false, reason, startAt: record?.startedAt ?? null, minimum: record?.minimum ?? null,
    startIndoorC: record?.startIndoorC ?? null, targetC: record?.targetC ?? args?.targetC ?? null });
  if (record?.unavailableReason) return unavailable(record.unavailableReason);
  const intervals = args?.intervals ?? [];
  if (!intervals.length) return unavailable('missing-forecast');
  const now = intervals[0].start, horizon = intervals.at(-1).end, price = intervals.at(-1).price;
  const base = record ? { ...record.inputs, equipment: { ...record.inputs.equipment,
    fireplaceEvents: args.equipment?.fireplaceEvents ?? record.inputs.equipment.fireplaceEvents } } : args;
  if (record && !schedule) schedule = endedAt(record.schedule, now);
  const change = Boolean(record) && PHASE_TIMES.some(key => schedule[key] !== record.schedule[key]);
  const settled = Boolean(record?.recovery), done = settled && !change;
  const before = settled ? recordedCycleSaving(record) : null;
  const startAt = record?.startedAt ?? (schedule.preheatEnd > schedule.preheatStart ? schedule.preheatStart : schedule.reductionStart);
  // After recovery both sides continue from the same measured house.
  const nothing = state => ({ costCents: 0, kwh: 0, normalCostCents: 0, normalKwh: 0, measured: state, normal: state });
  const run = (scenario, part, recoveryHeater, captureTrajectory = false) => {
    const common = { ...scenario, intervals, includeTail: false, captureTrajectory };
    let action, reference;
    if (!done) {
      const pair = evaluateCyclePair({ ...common, schedule, initialState: part.measured, referenceInitialState: part.normal, recoveryHeater,
        initialWithheldHeatKwh: Math.max(0, heat(scenario.model, part)) }, null, { initialState: part.normal });
      action = pair.prediction; reference = pair.referencePrediction;
    } else {
      action = evaluateCycle({ ...common, schedule: null, initialState: part.measured });
      reference = evaluateCycle({ ...common, schedule: null, initialState: part.normal });
    }
    return { action, reference, ...settle(scenario, { costCents: part.costCents + action.spaceHeatingCostCents, kwh: part.kwh + action.spaceHeatingKwh,
      normalCostCents: part.normalCostCents + reference.spaceHeatingCostCents, normalKwh: part.normalKwh + reference.spaceHeatingKwh,
      measured: action.endState, normal: reference.endState }, price) };
  };
  const starting = state => ({ ...state, reserveC: state.reserveC ?? state.indoorC, slabC: state.slabC ?? null });
  const part = !record ? nothing(starting(base.initialState)) : settled ? nothing(record.present) : record.central;
  const heater = record?.recoveryHeater ?? 'none';
  const central = run(base, part, heater, true);
  const scenarios = done ? [] : trialCostScenarios({ ...base, initialState: { ...base.initialState, ...part.measured } });
  const ahead = done ? { below: 0, above: 0 } : spread(scenarios.map((scenario, index) => run(scenario,
    record && !settled ? record.simulated[index] : nothing(starting(scenario.initialState)), heater)), settled ? 0 : record?.gapCents ?? 0);
  const allowance = { below: Math.hypot(before?.allowance.below ?? 0, ahead.below), above: Math.hypot(before?.allowance.above ?? 0, ahead.above) };
  const withHeater = !done && heater === 'none' ? run(base, part, 'caused') : null;
  const savingCents = done ? before.savingCents : (before?.savingCents ?? 0) + central.savingCents;
  const extraKwh = done ? before.extraKwh : (before?.extraKwh ?? 0) + central.extraKwh;
  const forecastRecovery = central.action.recoveredAt;
  const recovery = done ? { status: 'reached', at: record.recovery.at }
    : !finite(forecastRecovery) ? { status: 'beyond-forecast', at: null }
      : { status: 'estimated', at: !change && finite(record?.settledSince)
        ? Math.min(forecastRecovery, Math.max(now, record.settledSince + HOUR)) : forecastRecovery };
  const endAt = recovery.at ?? horizon;
  const remaining = done ? { costCents: 0, kwh: 0 } : spent(central.reference.trajectory, Math.max(now, startAt), endAt);
  const normalCostCents = (record?.central.normalCostCents ?? 0) + (settled && !done ? record.after.costCents : 0) + remaining.costCents;
  const normalKwh = (record?.central.normalKwh ?? 0) + (settled && !done ? record.after.kwh : 0) + remaining.kwh;
  const soFarCents = !record ? null : settled ? before.savingCents : record.central.normalCostCents - record.central.costCents;
  const startIndoorC = record?.startIndoorC ?? central.action.trajectory.filter(row => row.at <= startAt).at(-1)?.indoorC ?? base.initialState.indoorC;
  const first = record ? { ...record.minimum, measured: true } : { at: Math.max(now, startAt), valueC: startIndoorC, measured: false };
  let minimum = first, maximum = record ? { ...record.maximum, measured: true } : first;
  for (const row of done ? [] : central.action.trajectory) {
    if (row.at <= startAt || row.at > endAt) continue;
    if (row.indoorC < minimum.valueC - 1e-9) minimum = { at: row.at, valueC: row.indoorC, measured: false };
    if (row.indoorC > maximum.valueC + 1e-9) maximum = { at: row.at, valueC: row.indoorC, measured: false };
  }
  return { available: true, reason: null, startAt, endAt, through: record?.through ?? null, forecastEndAt: horizon,
    savingCents, rangeCents: range(savingCents, allowance),
    soFarCents, comingCents: record ? savingCents - soFarCents : null,
    savingWithHeaterCents: withHeater ? (before?.savingCents ?? 0) + withHeater.savingCents : null,
    heaterKwh: withHeater ? withHeater.action.auxiliaryKwh - central.action.auxiliaryKwh : null,
    normalCostCents, costCents: normalCostCents - savingCents, normalKwh, kwh: normalKwh + extraKwh, extraKwh,
    recordedKwh: record?.central.kwh ?? null, recordedNormalKwh: record?.central.normalKwh ?? null,
    auxiliaryKwh: (record?.auxiliaryKwh ?? 0) + (done ? 0 : central.action.auxiliaryKwh),
    minimum, maximum, startIndoorC, targetC: base.targetC,
    owedKwh: record && !settled ? Math.max(0, heat(base.model, part)) : null,
    driftC: record?.driftC ?? null, missingHours: record?.missingHours ?? 0, recovery,
    trajectory: [...(record?.trace ?? []).map(row => point(row, true)),
      ...(record ? [] : [point({ at: now, indoorC: base.initialState.indoorC,
        uncertaintyC: indoorUncertaintyAt(base.equipment, 0, now) }, false)]),
      ...central.action.trajectory.map(row => point(row, false))],
    normalTrajectory: [...(record?.trace ?? []).map(row => ({ at: row.at, indoorC: row.normalC })),
      ...(record ? [] : [{ at: now, indoorC: base.initialState.indoorC }]),
      ...central.reference.trajectory.map(row => ({ at: row.at, indoorC: row.indoorC }))] };
}
