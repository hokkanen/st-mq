import { HEATING_STRATEGIES, heatingEconomics } from '../src/domain/heating-strategy.js';
import { DEFAULT_HOME_MODEL } from '../src/domain/home-model.js';
import { REDUCED_DHW_TARGETS } from '../src/domain/heating-control-state.js';

// Presentation of implemented calculations. Symbols are defined beside each
// equation; these descriptions do not participate in prediction or control.
// Keep these disclosures aligned with adaptive-learning.js (thermal balance,
// fitting, duty and calibration), planner.js (cost/admission), learning.js
// (comfort reference), cycles.js (outcomes), heat-pump-performance.js and
// fireplace.js (fixed source conversions).
const equation = (label, expression, legend) => ({ label, expression, legend });
const calculation = (equations, paragraphs = [], summary = 'Calculation') => ({ summary, equations, paragraphs });
const hydronicHeatEquation = () => equation('Heat supplied to space heating', 'H = d × Q(T_water) + A',
  'H is thermal power (kW); d is space-heating compressor duty (0–1); Q is estimated compressor heat output; A is space-heating electric-heater power, approximately equal to its electrical input.');
const initialModelValue = (model, key) => Number.isFinite(model.initialModel?.[key])
  ? new Intl.NumberFormat('en-GB', { maximumFractionDigits: 7 }).format(model.initialModel[key]) : 'Unavailable';

export function coefficientCalculation(key, model = {}) {
  const definitions = {
    lossPerHour: calculation([equation('Cooling contribution', 'L = k × (T_in − T_out)',
      'k is this coefficient (1/h); temperatures are in °C. L is the cooling contribution in °C/h, before heating and stored-heat release.')],
    ['For a 10 °C indoor–outdoor difference, multiply the coefficient by 10. With an explicit slab-to-ground path, this coefficient describes above-ground envelope loss and the ground exchange is calculated separately. Without that path, it describes effective total heat loss.']),
    hydronicCPerKwh: calculation([
      hydronicHeatEquation(),
      equation('Heating contribution', 'h = g × H',
        'g is this coefficient (°C/kWh thermal); h is the temperature-model input in °C/h. Over Δt hours, the input is g × H × Δt.'),
    ], ['This input first charges the slow reserve and, when configured, the selected slab. Their later release determines room warming. The source-map equations and electrical accounting are under Installed heat-pump model.']),
    solarCPerHourPerKwM2: calculation([equation('Solar contribution', 'J = s × I / 1000',
      's is this coefficient (°C/h per kW/m²); I is forecast radiation in W/m². J is the room-warming contribution in °C/h.')],
    ['The fitted response summarizes the house’s exposure, glazing and other effects. Forecast radiation is not a measurement of solar heat entering the rooms.']),
    fireplaceCPerKg: calculation([equation('Fireplace contribution', 'F = f × r(t)',
      'f is this coefficient (°C/kg); r(t) is delayed fuel-equivalent release in kg/h. F is the room-warming contribution in °C/h.')],
    ['The fixed release curve spreads logged fuel over time and adds overlapping loads. The Fireplace release input calculation explains that curve; this coefficient does not measure efficiency or delivered kWh.']),
    memoryExchangePerHour: calculation([equation('Reserve-to-room exchange', 'X = a × (T_res − T_in)',
      'a is this fixed coefficient (1/h); T_res is the modeled reserve temperature and T_in is indoor temperature. Positive X warms the room; negative X charges the reserve.')]),
    reserveTimeHours: calculation([equation('Default effective reserve capacity', 'C_seed = a × τ / g_seed',
      'τ is this fixed time scale (h); a is reserve exchange (1/h); g_seed is the configured initial hydronic response (°C/kWh thermal). C_seed is an effective capacity in kWh/K, not a measured building capacity.')],
    [model.floor?.enabled ? 'The selected slab is allocated from the initial heat reserve unless a separate remaining capacity is configured. Those capacities stay fixed when the response coefficient is refitted.'
      : 'Without an explicit slab, a × τ sets the reserve-to-room capacity ratio. It controls modeled temperature memory; it does not establish usable tariff-period storage.']),
    internalCPerHour: calculation([equation('Background warming', 'I_internal = configured constant',
      `Current configured value: ${initialModelValue(model, 'internalCPerHour')} °C/h. This enters indoor warming directly, including when the heat pump is off. Zero contributes no warmth; missing evidence does not establish a physical zero.`)],
    ['The same term is subtracted when estimating heating demand and used when initializing the latent reserve. It is retained during thermal fitting, not fitted separately or inferred from household electricity.']),
    dutyPerDegree: calculation([equation('Initial weather/runtime demand', 'd_weather = q × max(0, T_balance − T_out)',
      `q = ${initialModelValue(model, 'dutyPerDegree')} duty per °C; T_balance = ${initialModelValue(model, 'balanceTemperatureC')} °C. With q = 0, the predictor uses heat-balance demand without a weather correction.`),
    equation('Bounded weather correction', 'δ_weather = clamp(d_weather − d_balance, −0.02, 0.02)',
      'This applies only with a positive configured q. The correction adjusts duty by at most two percentage points; it does not replace current heat balance.')]),
    balanceTemperatureC: calculation([equation('Weather balance point', 'd_weather = q × max(0, T_balance − T_out)',
      `T_balance = ${initialModelValue(model, 'balanceTemperatureC')} °C outdoors; q = ${initialModelValue(model, 'dutyPerDegree')} duty per °C. This curve is zero at or above the balance point. The normal indoor reference still governs comfort and heat-balance demand.`)]),
    trajectoryErrorC: calculation([equation('Initial trajectory allowance', 'U_initial(h) = max(0.25, e_initial × √(h / 6))',
      `h is forecast hours; e_initial = ${initialModelValue(model, 'trajectoryErrorC')} °C. Checked trajectory errors replace this base when available; other engineering allowances remain additional.`)]),
  };
  if (['reductionRatio', 'preheatRatio'].includes(key)) {
    const phase = key === 'reductionRatio' ? 'reduction' : 'preheat';
    return calculation([equation('Initial requested-mode response', 'd_phase = clamp(r_initial,phase × d_native, 0, 1)',
      `Configured ${phase} ratio: ${initialModelValue(model, key)}. d_native is the current Normal-demand estimate. The final compressor duty is limited to 0–1.`)],
    ['The matching treatment’s observed response ratio replaces this fallback when available. Observed response and independently validated action evidence remain distinct. Fresh native demand can replace the duty estimate for a short step.']);
  }
  return definitions[key];
}

export function floorCalculation(key) {
  return {
    capacityKwhPerC: calculation([equation('Material sensible heat', 'ΔE_slab = C_slab × ΔT_slab',
      'C_slab is the configured capacity in kWh/K. Uniform warming by ΔT_slab degrees stores ΔE_slab thermal kWh.')],
    ['Only part of that energy may be charged, retained and usefully released within a tariff window. It is not an estimate of electricity saved.']),
    nativeCapacityKwhPerC: calculation([equation('Remaining reserve', 'C_res = max(0.5, a × τ / g_seed − C_slab)',
      'This is the default allocation in kWh/K at initialization. An explicitly configured remaining reserve capacity replaces this default.')]),
    exchangeKwPerC: calculation([equation('Slab-to-room transfer', 'F_slab = K_slab × (T_slab − T_in)',
      'K_slab is the configured exchange in kW/K. Positive F_slab is thermal kW released to the room; negative values warm the slab.')]),
    groundLossKwPerC: calculation([equation('Slab-to-ground transfer', 'F_ground = K_ground × (T_slab − T_ground)',
      'K_ground is the configured exchange in kW/K. Positive F_ground is heat leaving the slab in thermal kW.')]),
    groundC: calculation([equation('Fixed ground boundary', 'T_ground(t) = configured ground temperature',
      'The boundary is constant in this model. It is neither the outdoor-air temperature nor a live sensor measurement.')]),
    openAllocationFraction: calculation([equation('Heat allocation', 'H_slab = α_on × H;  H_res = (1 − α_on) × H',
      'α_on is the configured fraction when all override outputs are confirmed ON. H is the same total hydronic input in thermal kW.')]),
    closedAllocationFraction: calculation([equation('Heat allocation', 'H_slab = α_normal × H;  H_res = (1 − α_normal) × H',
      'α_normal is the configured fraction under normal thermostat authority. Override OFF does not mean that every heating circuit is closed.')]),
  }[key];
}

export function sourceCalculation() {
  return { ...calculation([
    equation('Compressor heat output', 'Q(T_water) = 9.40 − 0.016 × (T_water − 35)',
      'Q is thermal kW while the compressor runs; T_water is supply temperature in °C.'),
    equation('Compressor electrical input', 'P(T_water) = 9.40 / 4.24 + [(9.24 / 3.51 − 9.40 / 4.24) / 10] × (T_water − 35)',
      'P is electrical kW at the manufacturer’s test boundary, including its circulation pumps.'),
    equation('Coefficient of performance', 'COP(T_water) = Q(T_water) / P(T_water)',
      'COP relates the source’s heat output to electrical input. It is separate from the learned house response g.'),
    equation('Space-heating electricity', 'P_space = d × P(T_water) + A',
      'd is routed compressor duty (0–1); A is space-heating electric-heater electrical kW. The manufacturer boundary already includes circulation pumps, so they are not added again.'),
  ], [
    'Published reference points: incoming brine 0 °C; at 35 °C water, 9.40 kW heat and COP 4.24; at 45 °C water, 9.24 kW heat and COP 3.51.',
    'The map interpolates from 35–45 °C. Only 30–35 and 45–50 °C use provisional extrapolation. Automatic preheat requires known supply temperature and a projected supply within 30–50 °C.',
    'For degraded observations, missing supply uses 35 °C; out-of-range supply retains its actual value but evaluates the nearest 30/50 °C boundary with extra uncertainty. Both source points have the same brine temperature, so they cannot identify a brine correction. Missing brine stays unknown.',
    'Example: at 40 °C supply, 50% compressor duty and a 3 kW electric heater produce an estimated 7.66 kW thermal. The shared response applies to that heat; compressor and electric-heater electrical use remain separate.',
    `The calibrated default house response is ${DEFAULT_HOME_MODEL.hydronicCPerKwh.toFixed(4)} °C/kWh thermal. Neither this initial estimate nor the source map is a heat-meter reading. Hot-water heating and its separately scheduled circulation remain outside this space-heating calculation.`,
  ], 'Performance map & electrical input'), reference: {
    label: 'Danfoss technical data · DHP-H 10, pages 107–108',
    href: 'https://assets.danfoss.com/documents/latest/29671/AN000086466221en-010701.pdf',
  } };
}

export function heatBalanceCalculation(model = {}) {
  const floor = model.floor?.enabled;
  const equations = [equation('Indoor temperature', floor
    ? 'dT_in/dt = −L_net + J + I_internal + F + X + g × F_slab' : 'dT_in/dt = −L + J + I_internal + F + X',
  'Temperature rates are in °C/h. L is envelope cooling, J is solar warming, I_internal is the configured internal gain, F is fireplace warming and X is release from the reserve. Their coefficient calculations define each term.')];
  if (floor) equations.push(
    equation('Remaining building reserve', 'dT_res/dt = [(1 − α) × H − X / g] / C_res',
      'H is hydronic thermal kW; α selects the confirmed-override or normal allocation; C_res is the fixed remaining capacity in kWh/K.'),
    equation('Selected slab', 'dT_slab/dt = [α × H − F_slab − F_ground] / C_slab',
      'The configured slab exchanges heat with the room and ground. Its state persists when the override ends.'),
    equation('Above-ground envelope', 'L_net = k × (T_in − T_out)',
      'The coefficient describes envelope cooling. When slab-to-ground exchange is configured, that separate path accounts for ground loss.'),
  );
  else equations.push(equation('Building reserve', 'dT_res/dt = (g × H − X) / (a × τ)',
    'H is hydronic thermal kW. a × τ is the fixed reserve-to-room capacity ratio; all hydronic heat enters this slow reserve before reaching the room.'));
  equations.push(equation('Hot-water heat reaching rooms', 'H_DHW→rooms = 0',
    'Tank, hot-water use and circulation losses contribute no room heat in this model. This fixed simplification does not mean those physical losses are zero.'));
  return calculation(equations, ['The implementation advances these rates in small time steps. Reserve and slab temperatures are latent model states, not direct sensor readings. Opening circuits changes heat allocation; it does not add material capacity or reset stored energy.']);
}

export function preheatCalculation() {
  return calculation([
    equation('Bounded ROOM increase', 'b ≤ min(b_configured, max(0, ROOM_max − ROOM_baseline)); ROOM_request = ROOM_baseline + b',
      'The default configured maximum increase is 5 °C. ROOM_baseline is the saved normal native setting; ROOM_max is the verified writable upper bound. When no native water ceiling bounds the forecast inside the source map, a smaller supported increase is selected. Repeated preheat commands do not accumulate increases.'),
    equation('Forecast supply temperature', 'T_water,preheat = max(T_water,normal + 3 × b, T_water,recorded)',
      'Temperatures are in °C. T_water,recorded is the recently recorded supply temperature while the compressor was running, when available. This fixed forecast prior changes the source-map operating point and predicted demand; it is not a measured heating curve or a direct heat input.'),
  ], ['ROOM is a heating-demand setting. Indoor-average limits remain separate, with default maximum occupied drop 0.5 °C and rise 1.0 °C. Normal hot-water circulation keeps its schedule during preheat; the ROOM and valve deadlines do not depend on the circulation pulse timer.']);
}

export function recoveryHoldCalculation() {
  return calculation([
    equation('One recovery deadline', 't_release = t_reduction_end + hold_minutes',
      'Use consistent time units. The default hold is 60 minutes after tariff reduction ends. The deadline remains fixed while the controller refreshes its decisions.'),
    equation('Reduced hot-water settings', `start_hold = min(start_normal, ${REDUCED_DHW_TARGETS.startMaximumC} °C); stop_hold = ${REDUCED_DHW_TARGETS.stopC} °C`,
      'These native settings remain reduced during reduced heating and the recovery hold. The stop register may govern electric-heater operation only; 50 °C is not an established compressor hot-water cutoff.'),
  ], ['During the hold, the normal ROOM setting and released tariff relay allow compressor recovery, and automatic hot-water circulation is held back. The electric-heater restriction applies when enabled; cold-average protection can release the electric heater early while the reduced hot-water settings and the circulation hold keep their original deadline.',
    'At the deadline, the saved normal hot-water and operating-mode settings are restored and scheduled circulation resumes. The reduced hot-water settings return outside the hot-water hours of 05:45–19:45 and while a clearly cheaper period is coming. This does not force an immediate circulation pulse or end the thermal recovery assessment. The electric-heater restriction applies to the heat pump as a whole; it is not a space-heating-only command.',
    'For hot water before the deadline, pause heating control: this selects Normal heating and restores the saved hot-water settings. Start a timed circulation run if needed. A setting changed directly on the heat pump is respected; app parameter edits are available after pausing. The hold is an engineering setting, not a learned recovery time.']);
}

export function hotWaterCalculation() {
  return calculation([equation('Hot-water contribution to the house model', 'H_DHW→rooms = 0',
    'Thermal power in kW. Compressor and electric-heater activity routed to hot water is excluded from space-heating input. Tank and circulation losses receive no room-heating credit.')],
  ['This fixed simplification keeps the room/slab model focused on space heating. It does not assert that physical hot-water heat losses vanish. Hot-water demand, delivered service and tank recovery are not matched between the action and its reference.']);
}

export function outcomeCalculation(key) {
  const cost = 'Costs are in cents. The displayed mean is in €/cycle and uses only qualifying assessments among the latest 30 completed cycles; n is that assessment count.';
  return {
    indoorTemperature: comfortReferenceCalculation(),
    profit: calculation([equation('Mean assessed benefit', 'benefit = Σ(C_reference − C_executed) / (100 × n)', cost)],
      ['Both sides include space-heating recovery. Executed electricity uses recorded equipment states and estimated power unless metered; the unexecuted reference remains modeled. Incomplete attempts do not enter this mean.']),
    auxProfit: calculation([equation('Mean for electric-heater recovery cycles', 'benefit_AUX = Σ(C_reference − C_executed) / (100 × n_AUX)', cost)],
      ['The subset requires observed electric-heater use for space heating during recovery. This is each qualifying cycle’s total space-heating benefit, not the saving attributable to the electric heater alone. No qualifying cycles means unavailable.']),
    recoveryError: calculation([equation('Mean absolute recovery error', 'error = Σ|C_predicted,recovery − C_executed,recovery| / (100 × n)', cost)],
      ['The prediction was saved before execution. An altered schedule or inadequate coverage cannot qualify as an unchanged advance prediction. Lower error indicates closer cost prediction; it does not establish savings.']),
  }[key];
}

export function initialModelCalculation(model = {}) {
  const value = key => initialModelValue(model, key);
  return calculation([
    equation('Configured starting thermal responses', 'k_seed, g_seed, s_seed',
      `Heat loss ${value('lossPerHour')} 1/h; hydronic response ${value('hydronicCPerKwh')} °C/kWh thermal; solar response ${value('solarCPerHourPerKwM2')} °C/h per kW/m². Current fitted or retained responses are listed separately.`),
    equation('Initial weather/runtime curve', 'd_weather = q × max(0, T_balance − T_out)',
      `q = ${value('dutyPerDegree')} duty per °C; T_balance = ${value('balanceTemperatureC')} °C. This curve nudges the current heat-balance duty by at most 0.02; it does not replace it.`),
    equation('Initial requested-mode response', 'd_phase = clamp(r_initial,phase × d_native, 0, 1)',
      `Configured starting ratios: reduction ${value('reductionRatio')}, preheat ${value('preheatRatio')}. These estimates apply until an observed response is available for the matching hydraulic treatment. d_native is the Normal-demand prior; the resulting compressor duty remains between zero and one.`),
    ...coefficientCalculation('internalCPerHour', model).equations,
    ...coefficientCalculation('trajectoryErrorC', model).equations,
  ], ['Configured starting estimates support bounded planning before independent local validation. Calibration or historical training is not a passed local temperature, equipment-response or advance-forecast check. Later observations refine independently identifiable responses; fixed storage and source assumptions retain their own status.',
    'An initial model with a recorded training cutoff cannot use that same training period as independent later validation. No new observation or completed learning episode is created by loading the initial model.']);
}

export function dutyCalculation(model = {}) {
  const initial = model.initialModel;
  const response = initial && Number.isFinite(initial.reductionRatio) && Number.isFinite(initial.preheatRatio)
    ? `Configured initial ratios: reduction ${initial.reductionRatio}, preheat ${initial.preheatRatio}.`
    : `Shared initial defaults: reduction ${DEFAULT_HOME_MODEL.reductionRatio}, preheat ${DEFAULT_HOME_MODEL.preheatRatio}. Current configured initial ratios are unavailable.`;
  return calculation([
    equation('Heat-balance demand', 'd_balance = [k × (T_ref − T_out) − J − I_internal] / [g × Q(T_water)]',
      'The demand follows the weather at the normal indoor reference T_ref. Temperatures are in °C; J is solar warming and I_internal is the configured internal-gain estimate, both in °C/h.'),
    equation('Native-demand prior', 'd_native = clamp(d_balance + δ_weather + 0.15 × (T_ref − T_in) + 0.25 × b / [g × Q(T_water)], 0, 1)',
      'b is the requested ROOM increase during preheat. The weather/runtime curve can adjust duty by at most 0.02. The heat pump has no room sensor: a house 1 °C cooler than the reference only adds an estimated 0.15 of compressor duty. Modeled stored heat does not change Normal demand. clamp limits duty to 0–1.'),
    equation('Requested-mode response', 'd = clamp(r_phase × d_native, 0, 1)',
      `r_phase is the episode-weighted response ratio for the matching treatment. Without an available matching ratio the configured initial response is used. ${response} Requested reduction does not prove that heating stopped.`),
  ], ['Fresh native demand can replace this estimate for a short step of at most one hour. Current-state thermal fitting instead uses observed routed duty whenever available.']);
}

export function economicCalculation(strategyId,config={},{known=true}={}) {
  const policy=heatingEconomics(config);
  const value=(key,unit)=>known?`${policy[key]} ${unit}`:'not in this snapshot';
  const strategy = HEATING_STRATEGIES.find(option => option.id === strategyId);
  return calculation([
    equation('Electrical energy and cost', 'E = Σ(P_space × Δt);  C = Σ(P_space × Δt × price) + C_tail',
      'P_space is electrical kW; Δt is hours; price is cents/kWh. E is kWh and C is cents. C_tail prices the stored heat still missing compared with the Normal heating path, at the last forecast price and never below zero. All compared paths use the same price; it is not a quote beyond the forecast.'),
    equation('Conservative benefit', 'B_low = B_nominal − max(cost_floor, B_nominal − min(B_nominal, B_stress−, B_stress+))',
      `Benefits are reference cost minus action cost in cents. The same two physical stress directions are applied to both paths. Configured cost_floor = ${value('economicUncertaintyFloorCents','ct')} is a minimum uncertainty deduction; it is not added to a larger stress deduction.`),
    equation('Starting hurdle', 'hurdle = minimum_benefit + discomfort_weight × D + hour_weight × extra_hours + start_weight × start',
      `Independent monetary policy: minimum_benefit = ${value('minimumHomeBenefitCents','ct')} and discomfort_weight = ${value('homeDiscomfortCentsPerDegreeSquaredHour','ct/(°C²·h)')}. D is the positive additional hot/cold temperature deviation of the configured indoor average in °C²·h, summed separately by direction. start is 1 for a new intervention against normal operation. hour_weight = ${value('cycleHourCostCents','ct/h')} and start_weight = ${value('cycleStartCostCents','ct')}. These configurable decision penalties increase the saving required to choose a cycle; they are not electricity charges.`),
    equation('Admission and preference', 'admit if B_low > hurdle;  N = B_low − discomfort_weight × D − hour_weight × extra_hours − start_weight × start;  retain N ≥ best_N − (1 − retained_fraction) × |best_N|',
      `Physical limits and evidence checks must also pass. For positive benefit, this retains ${strategy ? `${strategy.retainedBenefitFraction * 100}%` : 'the strategy’s required share'} of the best eligible conservative saving net of temperature deviation and duration penalties, so a deeper deviation is chosen only where it still pays. An explicitly reviewed manual minimum below zero can admit estimated extra cost; the absolute-value rule also handles a negative best benefit. The temperature deviation penalty is compared first, then combined preheat and reduction duration. Strategy changes do not change monetary settings.`),
  ], ['During continuation a positive minimum estimated saving and the cycle start penalty are omitted. A reviewed negative minimum remains in force, permitting its explicit estimated extra cost; temperature deviation and duration penalties still count. Accepted cycles retain their original tradeoff. An economic exit must compare continuing with ending, including restoration, recovery and remaining heat debt; missing or equal comparisons retain intent. Gentle is not an off switch. Automatic permission or explicit one-cycle approval determines whether a reviewed plan is applied.',
    'The stress directions vary heat response and loss by 15%, initial reserve/slab by 0.5 °C, duty by 0.08, source electricity by its operating-point allowance, and electric-heater exposure by 50%. These cases are engineering allowances, not calibrated probabilities or a guarantee of annual savings.']);
}

export function comfortReferenceCalculation() {
  return calculation([
    equation('Configured indoor average', 'T_indoor = Σ(wᵢ × Tᵢ);  Σwᵢ = 1',
      'Default configured room weights are Bedroom 50%, Downstairs 25% and Upstairs 25%. The one Normal reference and all comfort limits use this average.'),
    equation('Continuous refinement', 'T_ref ← T_ref + (1 − exp(−h / 48)) × clamp(T_indoor − T_ref, −1, 1)',
      'h is newly supported occupied Normal observation time in hours. The 48-hour smoothing timescale and 1 °C innovation bound prevent one unusual interval dominating the reference. Reused observations earn no new movement.'),
  ], ['A provisional reference starts after one supported hour of occupied Normal heating. The reference remains labeled provisional until 24 hours are supported by verified heating. The configured comfort limits apply from startup. Missing measurements pause progress and never erase an established reference.',
    'Verified space-heating demand includes normal compressor-off periods for up to six hours after activity. When native evidence is unavailable, outdoor temperature at most 12 °C and an indoor–outdoor difference of at least 8 °C support a provisional estimate. Preheat, reduction, recovery, Away and material logged fireplace influence do not train it. Two hours of normal settling follow a controller intervention. Estimated missing-room temperatures never train the reference or thermal model.']);
}

export function trialBudgetCalculation() {
  return calculation([
    equation('Initial trial reservation', 'R_start = max(0, extra_cost, stress_exposure, displaced_saving)',
      'All amounts are in cents. This is estimated complete-cycle exposure, including recovery and remaining heat debt; it is not the entire electricity bill or a measured saving.'),
    equation('Complete-cycle cost difference', 'D_s = C_actual,s,prefix − C_Normal,s,prefix + C_action,s,remaining − C_Normal,s,remaining',
      'Costs are estimated space-heating cents. Each physical scenario carries its own observed and Normal stored-heat states through the recorded prefix. The remaining forecasts start from those different states, include recovery and price remaining heat debt once. Signed earlier gains and costs are retained; hot water and its circulation are excluded.'),
    equation('Complete-cycle exposure', 'X_total = max(0, max_s D_s, max_s [G_s,prefix + G_s,remaining])',
      'G is estimated income forgone by reducing electricity use at negative prices. Its positive interval differences are retained separately so other gains cannot erase this guard. Recorded compressor-power estimates share the reference source uncertainty; already observed electric-heater output is not multiplied by a future duty-risk allowance.'),
    equation('Active trial reservation', 'R_new = max(R_old, X_total)',
      'Only max(0, X_total − R_old) needs additional allowance. A falling estimate gives no refund, and a forecast returning to an earlier value does not spend the same allowance twice. Original plans and forecasts stay unchanged.'),
  ], ['Admission and additional funding require room within the per-cycle cap. Automatic trials also need sufficient unreserved daily allowance; the cycle and daily ledger update atomically. A trial spanning midnight remains funded by its Finnish start day. Unknown exposure cannot authorize a new trial; an existing trial retains its accepted schedule and last valid estimates.',
    'An edited allowance for one approved cycle is separate from the automatic daily ledger. An unchanged allowance, permission-only edit or priority-only edit retains automatic restrictions. The daily limit caps automatic trial attempts and does not guarantee a trial. Learning from ordinary heating continues either way.',
    'Known exposure above the funded reservation is tracked separately and reduces later automatic allowance on its start day. A separately reviewed allowance does not consume the automatic daily ledger. An overrun alone does not establish that ending the cycle costs less; cancellation needs a complete economic comparison or an independent protection or authority reason.',
    'Price threshold, daily attempt limit, Normal-hour spacing, cost allowance and evidence readiness are separate checks. A learning trial can have lower estimated savings than an economic alternative under the existing opportunity-cost rules. These budgets are not a bill guarantee.']);
}

export function inputCalculation(key) {
  if (key === 'model_hydronic_heat') return calculation([hydronicHeatEquation()],
    ['This estimates the heat entering the building in thermal kW. The separate Combined compressor + electric heater response coefficient converts it into the temperature model, where stored heat delays room warming. Electrical power and cost are calculated separately.']);
  if (key === 'model_fireplace_release') return calculation([
    equation('Cumulative release from one load', 'C_raw(t) = 1 − [18 × exp(−t/18) − 2 × exp(−t/2)] / 16',
      't is elapsed time in hours. C(t) is 0 before ignition, C_raw(t) / C_raw(120) between 0 and 120 hours, and 1 thereafter.'),
    equation('Average release during an interval', 'r̄ = Σ m_i × [C(t_end − t_i) − C(t_start − t_i)] / Δt',
      'm_i is logged fuel in kg, t_i is its ignition time and Δt is interval duration in hours. r̄ is the shared fuel-equivalent release in kg/h; overlapping loads add together.'),
  ], ['The fixed curve uses a 2-hour burn scale and an 18-hour release scale, normalized over a 120-hour horizon. The learned fireplace coefficient converts this release to a temperature-model input. These are logged kilograms and a delayed response, not measured delivered heat.']);
  return {
    model_indoor_temperature: calculation([equation('Configured indoor average', 'T_in = Σ(w_i × T_i) / Σw_i',
      'T_i is each contributing sensor temperature in °C; w_i is its configured positive weight. Zero-weight sensors do not contribute.')],
    ['Membership is fixed by configuration. A missing required sensor does not transfer its weight to the others: the learning average becomes unavailable. Held readings retain their original observation times; required report coverage must remain complete.']),
    model_solar_radiation: calculation([equation('Interval radiation', 'Ī = Σ(I_j × Δt_j) / Δt',
      'I_j is forecast global radiation in W/m² during covered segment j. Δt is the complete interval duration; incomplete forecast coverage remains unavailable.')]),
    model_compressor_duty: calculation([equation('Routed compressor duty', 'd = space-heating compressor runtime / interval duration',
      'd ranges from 0 to 1; the chart displays 100 × d percent. Runtime and interval duration use the same units.')],
    ['Recorded compressor activity is intersected with recorded hot-water routing. Known non-space-heating activity contributes zero; missing routing while the compressor runs remains unknown.']),
    model_auxiliary_power: calculation([equation('electric-heater electrical estimate', 'A = P_rated × output / 100',
      'P_rated is configured heater capacity in kW; output is recorded percent. Values within 2 percentage points of a third-stage boundary are snapped to 0, ⅓, ⅔ or full rated output.')],
    ['Space-heating routing selects the part used by the house model. This is an estimate from recorded output and nominal capacity; it is not a heat-meter measurement.']),
    model_room_boost: calculation([equation('Recorded ROOM increase', 'b = ROOM_requested − ROOM_baseline',
      'b is the temporary change in the heat pump’s ROOM demand setting, in °C. It is separate from measured room-air temperature.')],
    ['Preheat requests either a moderate +2 °C or the configured increase above the saved normal ROOM setting, default +5 °C, within verified native bounds; the planner compares both over the complete cycle. ROOM changes affect predicted equipment demand and supply temperature; they do not add a direct temperature-model heat term.']),
  }[key];
}

export function validationCalculation(key) {
  if (key === 'thermal' || key === 'Temperature prediction') return calculation([
    equation('Temperature trajectory error', 'MAE_T = Σ(|T_predicted,i − T_observed,i| × Δt_i) / ΣΔt_i',
      'The result is in °C. Each genuine observed endpoint is weighted by its preceding covered duration; held copies do not create new temperature observations.'),
    equation('Largest observed error', 'error_max = max_i |T_predicted,i − T_observed,i|',
      'This maximum is over eligible later trajectory blocks. The comparison baseline holds each block’s initial indoor temperature constant.'),
  ], ['Each checked trajectory starts once and advances with recorded heat input. Eligible blocks need continuous coverage and sufficient earlier thermal warmup. This checks temperature response conditional on observed equipment use, separately from a forecast of future equipment use or cost.']);
  if (key === 'equipment' || / equipment response$/.test(key)) return calculation([
    equation('Learned treatment response', 'r = mean_j max(0, D_j / N_j)',
      'D_j is observed compressor duty-hours and N_j is the native-demand prior’s duty-hours for training episode j. Covered episodes receive equal weight. This ratio can exceed two when observed demand exceeds a small prior; only the resulting compressor duty is clamped to 0–1. The configured starting ratio applies before observed response estimates exist. Independent validation remains separate.'),
    equation('Mean episode duty error', 'MAE_d = mean_j |Σ_i(d_predicted,i − d_observed,i) × Δt_i / h_j|',
      'h_j is episode duration. Later episodes receive equal weight; intervals within each episode are duration-weighted. Multiply by 100 for percentage points.'),
    equation('Within-episode timing error', 'MAE_interval = mean_j [Σ_i |d_predicted,i − d_observed,i| × Δt_i / h_j]',
      'Taking the absolute error before summing also exposes opposing timing errors that cancel in mean episode duty.'),
  ], ['Training and later checks use covered closed episodes with the matching hydraulic treatment, including useful manual and interrupted treatments. Supported duration must be demonstrated by at least three training and three later episodes. Recent observations also update explicitly unchecked estimates. Time spent heating hot water is not attributed to a space-heating treatment. The check conditions on recorded temperatures and requested mode; it does not validate a forecast made before the cycle.']);
  if (key === 'advance' || key === 'Forecast saved before the cycle') return calculation([
    equation('Frozen temperature prediction', 'MAE_T = mean_cycles [Σ_i |T_frozen,i − T_observed,i| × Δt_i / ΣΔt_i]',
      'The result is in °C. Each eligible cycle is equally weighted; its temperature error is weighted by observation duration.'),
    equation('Frozen energy prediction', 'error_E = mean_cycles |E_frozen − E_executed| / E_executed',
      'E is space-heating electrical energy in kWh. Cycles need at least 0.1 kWh executed energy for this comparison; multiply by 100 for percent.'),
    equation('Frozen cost prediction', 'error_C = mean_cycles |C_frozen − C_executed| / max(5, |C_executed|)',
      'C is space-heating cost in cents. The 5-cent denominator floor avoids unstable percentages around zero cost.'),
  ], ['These summaries use at most 30 eligible completed episodes, with the original model, forecast and unchanged schedule. Temperature errors and minimum-temperature comparisons use matching genuine observed endpoints; missing intervals and unobserved extrema are not scored. Recorded electricity may still be estimated from equipment states and nominal powers; forecast accuracy does not establish counterfactual savings.']);
  if (key === 'uncertainty' || key === 'Forward uncertainty') return calculation([
    equation('Forward temperature allowance', 'U(h) = U_observed(h) + g × Q × ε_source × √h / 4 + U_floor + U_action + U_solar + r̄ × h × δf',
      'U is in °C and h is hours. g is hydronic response, Q is compressor thermal kW, ε_source is the source-map allowance, r̄ is fireplace release in kg/h and δf is its gain allowance in °C/kg. The square-root terms are fixed engineering growth rules.'),
  ], ['The observed component uses the largest checked trajectory error plus 0.1 °C, with at least three supporting blocks and a 0.15 °C floor. Beyond supported horizons it grows by at least 0.05 °C/h. Without checked horizons it uses the configured initial trajectory error scaled by √(h/6), with a 0.25 °C floor.',
    'When an explicit slab is configured, its allowance is 0.15√h °C in every valve mode: switching the override off does not remove stored heat or its uncertainty. An unsupported non-normal action without observed duty adds 0.10√h °C; missing solar adds 0.08√h °C. These allowances and the separate paired economic stress cases are engineering safeguards, not calibrated probabilities.']);
  return undefined;
}

export function circulationCalculation(model) {
  const power = model.energy?.circulationKw;
  return calculation([
    equation('Nominal chart circulation electricity', 'E_circulation = P_circulation × h_compressor',
      `E_circulation is electrical kWh; P_circulation is ${Number.isFinite(power) ? power.toFixed(3) : 'Unavailable'} kW in the selected model. h_compressor is covered observed compressor runtime in hours. Historical charts use their own dated configuration, not this model's current value.`),
  ], ['Historical Heat pump charts combine nominal compressor and circulation electricity with estimated electric-heater electricity. Home planning and committed learning use the manufacturer source map, which already includes circulation pumps; they add zero extra circulation power. These are separate labeled estimates, not metered electricity or quantities to add together.']);
}

export function dhwrCalculation(model) {
  const power = model.energy?.dhwrKw;
  return calculation([
    equation('Hot-water circulation electricity', 'E_DHWR = P_DHWR × h_recorded',
      `E_DHWR is electrical kWh; P_DHWR is ${Number.isFinite(power) ? power.toFixed(3) : 'Unavailable'} kW in the selected model. h_recorded is covered circulation runtime in hours. Historical intervals use their own recorded configuration revisions.`),
  ], ['This is a fixed configured electrical assumption, not fitted or metered power. It contributes to recorded electrical estimates only during recorded hot-water circulation; it does not enter the room heat balance or establish space-heating savings. Missing power remains unavailable rather than being replaced with today’s default.']);
}

export function calibrationCalculation(key) {
  const weighting = 'α = 1 / min(20, n + 2), where n counts prior useful completed-episode updates, including episodes contributing other energy diagnostics. It is not just the number of electric-heater or metered episodes. clamp(x, lo, hi) keeps x within the stated bounds.';
  if (['auxiliary', 'Electric heater exposure calibration'].includes(key)) return calculation([
    equation('Episode electric-heater correction', 'x_episode = clamp(x_frozen × E_AUX,executed / max(0.05, E_AUX,predicted), 0.2, 4)',
      'E is space-heating electric-heater electricity in kWh. x_frozen is the exposure scale saved with the cycle; recorded electric-heater output and known routing are required.'),
    equation('Updated electric-heater exposure scale', 'x_new = clamp(x_old + α × (x_episode − x_old), 0.2, 4)', weighting),
    equation('Forecast electric-heater power', 'A_predicted = min(P_rated, max(A_normal, P_rated × risk × s) + A_repay)',
      'A_predicted, A_normal and P_rated are electrical kW. A_normal is the recent recorded Normal electric-heater mean when available and heating is forecast; it is not scaled twice by recovery calibration. risk combines native threshold and shortfall readings, recovery, and preheat without native write access. s is x_new, except for assumed recovery use, where it is max(0, x_new − 1). A_repay is the withheld heat that a compressor without spare capacity cannot repay. An applicable electric-heater restriction sets the forecast to zero. Missing Normal electric-heater evidence supplies no invented baseline consumption or savings credit.'),
  ], ['This adjusts predicted electric-heater exposure, not the shared response per thermal kWh. Episode electricity remains estimated from observed stages unless separately metered. Paired stress scenarios also vary electric-heater exposure.']);
  if (['recovery', 'Recovery electricity multiplier', 'Recovery diagnostic calibration'].includes(key)) return calculation([
    equation('Recovery correction excluding the electric heater', 'm_episode = clamp(m_frozen × (E_executed − E_AUX,executed) / (E_predicted − E_AUX,predicted), 0.75, 4)',
      'All energies are recovery electricity in kWh; the predicted part without the electric heater must be at least 0.25 kWh. Subtracting the electric heater prevents attributing the same extra energy to both calibrations.'),
    equation('Updated recovery diagnostic', 'm_new = clamp(m_old + w × (m_episode − m_old), 0.75, 4)',
      `w is α for metered energy and min(α, 0.2) for estimates. ${weighting}`),
  ], ['The retained multiplier summarizes recovery-energy mismatch. It is a reporting diagnostic and is not applied as an extra heat gain or multiplier in the current trajectory predictor.']);
  if (['electricity', 'Electricity uncertainty allowance'].includes(key)) return calculation([
    equation('Measured-episode discrepancy', 'e = |E_executed − E_predicted| / E_predicted',
      'E is space-heating electricity in kWh. This update requires explicitly metered executed energy and predicted energy above 0.1 kWh.'),
    equation('Updated relative allowance', 'u_new = clamp(max(1.5e, u_old + α × (1.5e − u_old)), u_floor, 1.5)',
      `u_floor is 0.4 until six measured episodes, then 0.2. ${weighting}`),
    equation('Reported path cost uncertainty', 'U_cost = max(5, u × [Σ|C_interval| + |C_tail|] + U_unobserved_AUX)',
      'All costs are in cents. Without H66 availability, U_unobserved_AUX adds 0.5 × predicted electric-heater kWh × the nonnegative forecast-boundary tariff; otherwise that term is zero.'),
  ], ['The initial relative allowance is 0.6. Unexpected electric-heater use after a near-zero prediction raises it to at least 0.6. It supports reported path and cycle-assessment uncertainty; automatic economic admission uses its separate paired physical stress cases and configurable minimum uncertainty deduction, default zero. It is neither meter accuracy nor a confidence level.']);
  return undefined;
}

export function fittingCalculation() {
  return calculation([
    equation('Parameter-fitting objective', 'J = mean_i {[(T_predicted,i − T_observed,i) / Δt_i]²} + 0.0001 × Σ_p [(p − p_seed) / max(0.02, p_seed)]²',
      'Temperatures are in °C and Δt_i is interval duration in hours. The first term averages squared error rates across eligible observation intervals; the small second term discourages unsupported movement from the configured seeds.'),
  ], ['Only independently supported heat-loss, combined hydronic, solar and fireplace coefficients can change, within fixed bounds. The fitting objective starts each interval from its observed indoor temperature while carrying the slow states forward; later trajectory validation uses full rollouts instead.',
    'The chronological split begins near 70% training and 30% later data, then respects day and episode boundaries, preserves independent completed episodes and leaves 12 hours between training and scored validation. An accepted update must also pass later error checks. Fixed source and storage assumptions are not fitted, and acceptance alone does not establish action readiness.']);
}
