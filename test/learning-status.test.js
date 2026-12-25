import test from 'node:test';
import assert from 'node:assert/strict';
import { learningDisplay, modelCoefficientDescriptions, h66Control, h66ReadingValue, h66ReadingStatus, h66HomeSummary, h66EquipmentSummary } from '../chart/learning-status.js';
import { initialAdaptiveModel, thermalEvidenceReady } from '../src/control/adaptive-learning.js';

test('learning disclosures describe accepted continuation and unfunded exposure without revoking intent', () => {
  const display = learningDisplay({ parameters: { learningTrials: true, maxTrialCostCents: 150 } },
    { settings: { savingsStrategy: 'gentle', comfort: { maxDropC: 1, maxRiseC: 1 } } });
  const continuation = display.policyRows.find(row => row.key === 'Accepted cycle continuation');
  assert.match(continuation.detail, /last valid estimates.*unavailable planning data or model rebuilding/);
  assert.match(JSON.stringify(continuation.calculation), /no forecast-uncertainty padding.*trial-allowance overrun alone retain.*timeout cannot extend/);
  const budget = display.policyRows.find(row => row.key === 'Learning trial allowance');
  assert.match(JSON.stringify(budget), /existing trial retains its accepted schedule.*overrun alone does not establish/);
  assert.doesNotMatch(JSON.stringify(budget), /Unknown exposure does not grant continuation/);
});

test('unreported model evidence is not presented as zero assessments or failed checks', () => {
  const display = learningDisplay({ adaptive: { health: { usableSamples: 12 } }, readiness: {} });
  assert.match(display.message, /current model is unavailable/);
  assert.match(display.metrics[0].evidence, /Assessment count is unavailable/);
  assert.doesNotMatch(display.metrics[0].evidence, /0 assessed/);
  const readiness = display.evidenceRows.find(row => row.key === 'Action readiness');
  assert.equal(readiness.value, 'Readiness not reported');
  assert.match(readiness.detail, /Temperature prediction: not reported.*input prerequisites: not reported/);
  assert.doesNotMatch(readiness.detail, /prerequisites: not met/);
  assert.match(display.evidenceRows.find(row => row.key === 'Retained observations').detail, /— accepted model updates/);
});

test('pending floor release stays visible when floor control is disabled', () => {
  const display = learningDisplay({}, { preheatValves: { enabled: false, active: true, restorationPending: true } });
  const row = display.policyRows.find(row => row.key === 'Valve override end time');
  assert.equal(row.value, 'Release pending');
  assert.match(JSON.stringify(row.calculation), /a fresh output report is still needed to confirm OFF/);
});

test('readiness and planner decisions share authored explanations instead of raw codes', () => {
  const display = learningDisplay({ readiness: { reasons: ['awaiting-held-out-thermal-trajectories', 'model-rebuilding'] },
    trials: { blockingReason: 'normal-operation-preferred' } });
  const readiness = display.evidenceRows.find(row => row.key === 'Readiness conditions');
  assert.match(readiness.detail, /Temperature response needs independent checks.*Accepted cycles keep their schedule/);
  assert.doesNotMatch(readiness.detail, /awaiting-held|model-rebuilding/);
  assert.match(display.evidenceRows.find(row => row.key === 'Daily learning trials').detail, /Normal heating is preferred/);
});

test('every thermal parameter and additional numeric initial assumption has a coefficient disclosure', () => {
  const model = initialAdaptiveModel({ homeModel: { internalCPerHour: .0275, dutyPerDegree: .0123456,
    balanceTemperatureC: 16.75, reductionRatio: .3, preheatRatio: 1.2, trajectoryErrorC: .45 },
    floorThermalPriors: { capacityKwhPerC: 2.5 } });
  const display = learningDisplay({ adaptive: { model } }), rows = new Map(display.coefficients.map(row => [row.key, row]));
  const additional = Object.entries(model.initialModel).filter(([key, value]) => typeof value === 'number'
    && !Object.hasOwn(model.parameters, key) && key !== 'trainingSamples').map(([key]) => key);
  for (const key of [...Object.keys(model.parameters), ...additional]) {
    const row = rows.get(key);
    assert(row, `${key} must be visible`);
    assert(row.available, `${key} has a current value`);
    assert(row.unit && row.provenance && row.detail && row.calculation?.equations.length, `${key} has its meaning and calculation`);
  }
  assert.equal(rows.get('internalCPerHour').value, '0.0275 °C/h');
  assert.equal(rows.get('internalCPerHour').provenance, 'Fixed configured assumption');
  assert.match(JSON.stringify(rows.get('internalCPerHour').calculation), /0.0275.*retained during thermal fitting, not fitted separately/);
  assert.equal(rows.get('dutyPerDegree').value, '0.0123456 1/°C');
  assert.equal(rows.get('balanceTemperatureC').value, '16.7500 °C');
  assert.equal(rows.get('reductionRatio').value, '0.300 × normal demand');
  assert.equal(rows.get('preheatRatio').value, '1.200 × normal demand');
  assert.equal(rows.get('trajectoryErrorC').value, '0.4500 °C');
  assert.match(display.coefficientEvidenceRows.find(row => row.key === 'heat-balance').detail, /configured background heat/);
  assert.match(display.coefficientEvidence.join(' '), /additional quantities listed separately from this thermal-parameter count/);
  for (const key of ['capacityKwhPerC', 'nativeCapacityKwhPerC', 'exchangeKwPerC', 'groundLossKwPerC',
    'groundC', 'openAllocationFraction', 'closedAllocationFraction']) assert(rows.has(`floor-${key}`));
});

test('DHWR electrical assumptions show the retained model power, including zero and unavailable values', () => {
  for (const value of [.025, .05, 0, undefined, null]) {
    const model = initialAdaptiveModel({ dhwrKw: .025 });
    if (value === undefined) delete model.energy.dhwrKw;
    else model.energy.dhwrKw = value;
    const display = learningDisplay({ adaptive: { model }, parameters: { dhwrKw: .1 } });
    const row = display.coefficientEvidenceRows.find(row => row.key === 'Hot-water circulation electrical power');
    const available = Number.isFinite(value);
    assert.equal(row.group, 'Energy estimates'); assert.equal(row.unit, 'kW');
    assert.equal(row.available, available);
    assert.equal(row.value, available ? `${value.toFixed(3)} kW` : 'Unavailable');
    assert.equal(row.provenance, available ? 'Fixed configured assumption' : 'Unavailable');
    assert.match(row.detail, /not measured power, a fitted coefficient or room heat/);
    assert.match(row.calculation.equations[0].expression, /E_DHWR = P_DHWR × h_recorded/);
    assert.match(row.calculation.equations[0].legend, /own recorded configuration revisions/);
    assert.match(row.calculation.equations[0].legend, available ? new RegExp(value.toFixed(3).replace('.', '\\.')) : /Unavailable/);
    assert.doesNotMatch(row.calculation.equations[0].legend, /0\.100 kW/);
    assert(!display.policyRows.some(item => item.key === row.key), 'An electrical assumption is not a household policy');
  }
});

test('nominal circulation power distinguishes dated chart assumptions from the source-map boundary', () => {
  for (const value of [.08, 0, undefined, null]) {
    const model = initialAdaptiveModel({ circulationKw: .08 });
    if (value === undefined) delete model.energy.circulationKw;
    else model.energy.circulationKw = value;
    const display = learningDisplay({ adaptive: { model }, parameters: { circulationKw: .9 } });
    const row = display.coefficientEvidenceRows.find(row => row.key === 'Nominal circulation pump power');
    const available = Number.isFinite(value);
    assert.equal(row.group, 'Energy estimates'); assert.equal(row.unit, 'kW');
    assert.equal(row.available, available);
    assert.equal(row.value, available ? `${value.toFixed(3)} kW` : 'Unavailable');
    assert.equal(row.provenance, available ? 'Fixed configured assumption' : 'Unavailable');
    assert.match(row.detail, /add zero extra circulation power/);
    assert.match(row.calculation.equations[0].expression, /P_circulation × h_compressor/);
    assert.match(row.calculation.equations[0].legend, /own dated configuration/);
    assert.doesNotMatch(row.calculation.equations[0].legend, /0\.900 kW/);
    assert.match(display.coefficientEvidenceRows.find(row => row.key === 'Electricity assumptions').detail,
      /dated configuration's nominal compressor and circulation powers/);
  }
});

test('fixed initial assumptions preserve valid zero and distinguish missing values from configured zero', () => {
  const model = initialAdaptiveModel({ homeModel: { internalCPerHour: 0, dutyPerDegree: 0, reductionRatio: 0 } });
  const rows = () => new Map(modelCoefficientDescriptions({ adaptive: { model } }).map(row => [row.key, row]));
  assert.equal(rows().get('internalCPerHour').value, '0.0000 °C/h');
  assert.equal(rows().get('dutyPerDegree').value, '0.0000000 1/°C');
  assert.equal(rows().get('reductionRatio').value, '0.000 × normal demand');
  assert.match(JSON.stringify(rows().get('dutyPerDegree').calculation), /q = 0.*without a weather correction/);
  delete model.initialModel.internalCPerHour;
  const missing = rows().get('internalCPerHour');
  assert.equal(missing.available, false); assert.equal(missing.value, 'Unavailable');
  assert.equal(missing.provenance, 'Unavailable');
  assert.match(JSON.stringify(missing.calculation), /Unavailable °C\/h/);
  assert.doesNotMatch(JSON.stringify(missing.calculation), /value: 0/);
});

test('current initial-model assumptions and unbounded response ratios match the implemented predictor', () => {
  const model = initialAdaptiveModel({ homeModel: { calibrationId: 'synthetic-calibration', dutyPerDegree: .03,
    balanceTemperatureC: 15, trajectoryErrorC: .8, internalCPerHour: .02, reductionRatio: .4, preheatRatio: 1.4 } });
  model.equipmentResponse.phases.reduction = { ratio: 3, trainingEpisodes: 4, treatmentKey: 'reduction-only-v1' };
  const display = learningDisplay({ adaptive: { model } });
  const initial = display.coefficientEvidenceRows.find(row => row.key === 'Initial model');
  assert.equal(initial.value, 'Calibrated starting estimates');
  assert.match(JSON.stringify(initial.calculation), /0.03.*15.*0.02.*0.8/);
  assert.match(JSON.stringify(initial.calculation), /starting ratios: reduction 0.4, preheat 1.4/);
  assert.match(JSON.stringify(initial.calculation), /not a passed local.*check/);
  const response = display.coefficientEvidenceRows.find(row => row.key === 'Reduced heating duty response');
  assert.equal(response.value, '3.00 × normal demand');
  assert.match(response.detail, /Treatment: reduced heating/);
  assert.match(JSON.stringify(response.calculation), /reduction 0.4, preheat 1.4/);
  const check = learningDisplay({ adaptive: { model: { ...model, equipmentResponse: { validation: {
    phases: { reduction: { accepted: true, episodes: 3, treatmentKey: 'reduction-only-v1' } } } } } } })
    .evidenceRows.find(row => row.key === 'Reduced heating equipment response');
  assert.match(check.calculation.equations[0].expression, /mean_j max\(0, D_j \/ N_j\)/);
  assert.match(check.calculation.equations[0].legend, /ratio can exceed two.*duty is clamped to 0–1/);
});

test('trial input readiness, allowance and accepted learning remain separate with zero and missing data', () => {
  const show = remainingCents => learningDisplay({ readiness: { initialReady: true, trialReady: true },
    parameters: { learningTrials: true, maxTrialCostCents: 150, trialBudgetCentsPerDay: 300 },
    trials: { attempted: 0, target: 4, completed: 0, incomplete: 0, assessed: 0, observedCompressorRunHours: 0, remainingCents } });
  const unknown = show(null);
  const row = unknown.evidenceRows.find(item => item.key === 'Daily learning trials');
  assert.match(row.detail, /allowance is unavailable/);
  assert.doesNotMatch(row.detail, /€0.00|undefined|null/);
  assert.match(show(0).evidenceRows.find(item => item.key === row.key).detail, /Available allowance for a new automatic trial: €0.00/);
  assert.match(unknown.evidenceRows.find(item => item.key === 'Action readiness').detail, /input prerequisites: met.*Available allowance/);
  assert.match(row.detail, /one continuous observed Normal hour.*does not establish accepted model learning/);
  const budget = unknown.policyRows.find(item => item.key === 'Learning trial allowance');
  assert.equal(budget.value, '150.00 ct per-cycle cap');
  assert.match(JSON.stringify(budget.calculation), /D_s = C_actual,s,prefix.*R_new = max\(R_old, X_total\).*Finnish start day.*unchanged allowance/);
});

test('economic disclosures keep fractional independent hurdles, negative benefits and unknown current policy honest', () => {
  const display = learningDisplay({ parameters: { minimumHomeBenefitCents: -.25, cycleStartCostCents: 1.25,
    economicUncertaintyFloorCents: .5 } }, { settings: { savingsStrategy: 'gentle' } });
  const row = display.policyRows.find(item => item.key === 'Worthwhile cycle threshold');
  assert.equal(row.value, '-0.25 ct minimum + 1.25 ct start');
  assert.match(JSON.stringify(row.calculation), /cost_floor = 0.5 ct/);
  assert.match(JSON.stringify(row.calculation), /best_N −.*\|best_N\|/);
  assert.match(JSON.stringify(row.calculation), /positive minimum.*omitted.*negative minimum remains in force/);
  const missing = learningDisplay({}, { settings: { savingsStrategy: 'gentle' } })
    .policyRows.find(item => item.key === row.key);
  assert.equal(missing.value, 'Current monetary settings unavailable');
  assert.match(JSON.stringify(missing.calculation), /numeric defaults.*shared defaults/);
  const copied = learningDisplay({ reconstruction: 'snapshot', parameters: { maxPreheatHours: 4 } }, { settings: { savingsStrategy: 'gentle' } })
    .policyRows.find(item => item.key === row.key);
  assert.equal(copied.value, 'Not in this snapshot');
  assert.doesNotMatch(copied.detail, /\b0(\.0)? cents/, 'Settings missing from a copy are never shown as zero');
  assert.match(JSON.stringify(copied.calculation), /cost_floor = not in this snapshot/);
  assert.doesNotMatch(JSON.stringify(copied.calculation), /shared defaults/);
});

test('daily trials distinguish attempts, completion and assessed evidence without claiming learned savings', () => {
  const display = learningDisplay({ trials: { attempted: 2, target: 2, completed: 1,
    incomplete: 1, assessed: 0, observedCompressorRunHours: .5, remainingCents: 150,
    blockingReason: 'normal-operation-preferred' } });
  const row = display.evidenceRows.find(item => item.key === 'Daily learning trials');
  assert.equal(row.value, '2 attempted / 2 maximum');
  assert.match(row.detail, /1 completed, 1 incomplete, 0 with a comparable/);
  assert.match(row.detail, /includes recovery and is not proof of displaced heating/);
  assert.match(row.detail, /does not establish accepted model learning/);
});

test('unfinished reconstruction displays its readiness limit without inventing learned coefficients',()=>{
  const reason='The heating model is rebuilding from recorded inputs. Automatic heat optimisation waits for the complete model.';
  const learning={status:'rebuilding',adaptive:null,reconstruction:{status:'rebuilding',reason}};
  const display=learningDisplay(learning);
  assert.equal(display.title,'Rebuilding the heating model');
  assert(display.evidenceRows.some(row=>row.key==='Model reconstruction' && /waits for the complete model/.test(row.detail)));
  assert.deepEqual(modelCoefficientDescriptions(learning),[]);
  const failed=learningDisplay({...learning,status:'reconstruction-failed'});
  assert.equal(failed.title,'Heating model rebuild needs attention');
});

test('a failed model cache save is distinct from stopped recording and stays quiet when healthy', () => {
  const failed = learningDisplay({ checkpointCache: { status: 'failed', error: 'Save failed' } });
  const row = failed.evidenceRows.find(item => item.key === 'Model restart cache');
  assert.equal(row.value, 'Save needs attention');
  assert.match(row.detail, /Recorded learning inputs remain available/);
  assert.match(row.detail, /control continues with the current model/);
  for (const status of ['saving', 'idle'])
    assert(learningDisplay({ checkpointCache: { status, error: 'Save failed' } }).evidenceRows
      .some(item => item.key === 'Model restart cache'), 'retry or stale work cannot clear failure evidence');
  for (const status of ['idle', 'saving', 'current'])
    assert(!learningDisplay({ checkpointCache: { status } }).evidenceRows.some(item => item.key === 'Model restart cache'));
});

test('heat-pump equipment shows observed run duration and qualified hot water and room settings', () => {
  const now = Date.parse('2026-09-14T12:00:00Z');
  const reading = value => ({ value, available: true, observedAt: now });
  const status = { now, h66: { connected: true,
    compressorState: { value: 1, since: now - 75 * 60_000, transitionObserved: true },
    readings: { '1A01': reading(1), '0009': reading(48), '0007': reading(-3),
      '0203': reading(21), '0212': reading(44), '0208': reading(60) } } };
  assert.deepEqual(h66EquipmentSummary(status).map(row => [row.key, row.value]),
    [['state', 'Running for 1 h 15 min'], ['dhw', '44–60 °C'], ['room', '21 °C']]);
  status.h66.compressorState.transitionObserved = false;
  assert.equal(h66EquipmentSummary(status)[0].value, 'Running for at least 1 h 15 min');
  status.h66.compressorState = null;
  assert.equal(h66EquipmentSummary(status)[0].value, 'Running');
  status.h66.readings['1A01'] = reading(0);
  status.h66.compressorState = { value: 0, since: now - 30_000, transitionObserved: true };
  assert.equal(h66EquipmentSummary(status)[0].value, 'Idle for <1 min');
  status.h66.readings['0208'].stale = true;
  assert.equal(h66EquipmentSummary(status)[1].available, false);
  status.h66.readings['0203'].stale = true;
  assert.equal(h66EquipmentSummary(status)[2].available, false);
  status.h66.connected = false;
  assert(h66EquipmentSummary(status).every(row => row.available === false));
});

test('learning explanations distinguish missing evidence, genuine zero and unfavorable completed cycles', () => {
  const display = learningDisplay({ metrics: { profit: { value: -1.5, count: 2 }, auxProfit: { value: 0, count: 0 },
    recoveryError: { value: 0, count: 2 } }, adaptive: { baselineC: 21.3, health: { status: 'prior-estimates' } } });
  assert.equal(display.metrics[0].value, '-1.50 €/cycle');
  assert.equal(display.metrics[1].value, 'Not available yet');
  assert.equal(display.metrics[2].value, '0.00 €/cycle');
  assert.equal(display.metrics[3].value, '21.3 °C');
  assert.match(display.title, /initial estimates/);
  assert.match(display.metrics[1].detail, /Unknown electric-heater history is excluded/);
  assert.match(display.history, /later model updates do not rewrite/);
});

test('temperature validation does not imply validated cycle savings or measured equipment parameters', () => {
  const display = learningDisplay({ adaptive: { health: { usableSamples: 100, phaseSamples: { normal: 100, reduction: 0 }, evidence: 'includes-requested-modes' },
    model: { validation: { accepted: true, samples: 10, maeC: 0.1, persistenceMaeC: 0.2 },
      parameters: { lossPerHour: 0.02, reserveTimeHours: 12 }, energy: { compressorKw: 3, auxiliaryKw: 9, basis: 'estimated' } } } });
  const text = display.evidence.join(' ');
  const coefficients = display.coefficientEvidence.join(' ');
  assert.match(text, /does not validate full-cycle cost/);
  assert.match(display.coefficients.find(row => row.key === 'reserveTimeHours').detail, /not a measured floor temperature/);
  assert.match(coefficients, /0.20 °C\/h before heating/);
  assert.match(display.inputs.find(row => row.key === 'model_solar_radiation').sources, /FMI radiation forecast, with Open-Meteo as backup/);
  assert.match(text, /requested operation/);
  assert.doesNotMatch(text, /Current model:|Thermal coefficients:/);
});

test('H66 controls require a connected writable register and mode readbacks remain categorical', () => {
  assert.equal(h66Control({ connected: false, controls: { '0208': { available: true } } }, '0208').available, false);
  assert.equal(h66Control({ connected: true, controls: { '0208': { available: false } } }, '0208').available, false);
  assert.equal(h66Control({ connected: true, controls: { '0208': { available: true, max: 60 } } }, '0208').max, 60);
  assert.equal(h66ReadingValue('2201', { value: 4 }), 'Hot water only');
  assert.equal(h66ReadingValue('1A07', { value: 0 }), 'Space heating');
  assert.equal(h66ReadingValue('3104', { value: null }), 'Unavailable');
  assert.equal(h66ReadingValue('0001', { value: 32, unit: '°C' }), '32 °C');
});

test('learning status separates conditional temperature skill from action evidence and all attempted outcomes', () => {
  const display = learningDisplay({ readiness: { thermalValidated: true, responseValidated: true, advanceValidated: false, actionValidated: false, trialReady: false,
    reasons: ['collecting-independent-equipment-episodes'] },
    outcomes: { attempted: 5, completed: 2, incomplete: 2, inProgress: 1, assessed: 1, observedCostCents: 345, basis: 'estimated' },
    adaptive: { model: { parameters: { lossPerHour: 0.02, hydronicCPerKwh: 0.7, reserveTimeHours: 12 },
      validation: { accepted: true, kind: 'conditional-thermal', maeC: 0.25, maxErrorC: 0.8,
        persistenceMaeC: 0.6, samples: 4, horizonHours: 6, maximumHorizonHours: 12,
        fittedParameters: ['lossPerHour', 'hydronicCPerKwh'] },
      equipmentResponse: { validation: { phases: { reduction: { episodes: 1, accepted: false, maeDuty: 0.2 } } } },
      forecastValidation: { accepted: false, episodes: 2, temperatureMaeC: 0.35, energyRelativeError: 0.25, costRelativeError: 0.15 } } } });
  const text = display.evidence.join(' ');
  assert.match(text, /0.25 °C mean absolute trajectory error/);
  assert.match(text, /4 later blocks of 6.0–12.0 hours/);
  assert(!text.includes('one-hour'));
  assert.match(display.coefficientEvidence.join(' '), /2 fitted in current model; 0 retained from an earlier validated fit; 1 fixed assumptions; 0 estimates without independent validation/);
  assert.match(text, /Action prediction: awaiting independent episode evidence/);
  assert.match(text, /Equipment response: validated on later episodes/);
  assert.match(text, /Frozen advance forecast: awaiting independent outcome evidence/);
  assert.match(text, /Frozen advance forecast: not established over 2 completed episodes; temperature error 0.35 °C; energy error 25.0%/);
  assert.match(text, /space-heating cost error 15.0%/);
  assert.match(text, /Recent attempted cycles \(latest 100\): 5; completed 2, incomplete 2, in progress 1/);
  assert.match(text, /€3.45/);
  assert.match(text, /20.0 percentage points/);
  assert.equal(display.inputs.length, 12);
  assert(display.inputs.every(row => row.sources && row.detail));
});

test('current coefficient values retain units and separate fitted values from fixed assumptions', () => {
  const learning = { adaptive: { health: { status: 'retained-previous', parameterEvidence: {
    lossPerHour: { status: 'fixed', reason: 'confounded-with-other-heat-inputs' } } },
  model: { parameters: { lossPerHour: 0.018, hydronicCPerKwh: 0.75, solarCPerHourPerKwM2: 0,
    fireplaceCPerKg: 0.15, memoryExchangePerHour: 0.08, reserveTimeHours: 12 },
  validation: { accepted: true, fittedParameters: ['lossPerHour', 'hydronicCPerKwh'], parameterEvidence: {
    lossPerHour: { status: 'identified' }, solarCPerHourPerKwM2: { status: 'fixed', reason: 'fewer-than-three-sunlit-days' } } } } } };
  const rows = Object.fromEntries(modelCoefficientDescriptions(learning).map(row => [row.key, row]));
  assert.equal(rows.lossPerHour.value, '0.0180 1/h');
  assert.equal(rows.lossPerHour.provenance, 'Fitted in current model');
  assert.match(rows.lossPerHour.evidence, /Independent input evidence established/);
  assert.match(rows.lossPerHour.evidence, /Latest unaccepted update: Available observations cannot separate this response/);
  assert.equal(rows.hydronicCPerKwh.value, '0.7500 °C/kWh thermal');
  assert.equal(rows.solarCPerHourPerKwM2.value, '0.000 °C/h per kW/m²');
  assert.equal(rows.solarCPerHourPerKwM2.provenance, 'Estimate — not independently identified');
  assert.match(rows.solarCPerHourPerKwM2.evidence, /Needs at least three sunlit days/);
  assert.equal(rows.hydronicCPerKwh.unit, '°C/kWh thermal');
  assert.equal(rows.memoryExchangePerHour.provenance, 'Fixed assumption');
  assert.equal(rows.reserveTimeHours.value, '12.0 h');
  const display = learningDisplay(learning);
  assert.equal(display.metrics.length, 4);
  assert.equal(display.inputs.length, 12);
  assert.equal(display.coefficients.length, 7);
  assert.match(display.coefficientHistory, /today’s values are not applied to earlier intervals/);
  assert.match(display.coefficientHistory, /four histories recorded with committed learning in the main database/);
  assert.match(display.coefficientHistory, /charts do not require a verification run/);
  assert.doesNotMatch(display.coefficientHistory, /creates no additional stored history|Reconstruction stays in memory/);
});

test('a fireplace-only fit preserves the visible validation of unchanged identified house coefficients', () => {
  const learning = { adaptive: { model: { parameters: { lossPerHour: 0.02, hydronicCPerKwh: 0.7,
    fireplaceCPerKg: 0.12, reserveTimeHours: 12 }, validation: { accepted: true,
    fittedParameters: ['fireplaceCPerKg'], parameterEvidence: {
      lossPerHour: { status: 'identified', fitStatus: 'retained-unchanged',
        currentWindowEvidence: { status: 'fixed', reason: 'insufficient-clean-intervals' } },
      hydronicCPerKwh: { status: 'identified', fitStatus: 'retained-unchanged' },
      fireplaceCPerKg: { status: 'identified' } } } } } };
  const display = learningDisplay(learning);
  const rows = Object.fromEntries(display.coefficients.map(row => [row.key, row]));
  assert.equal(rows.lossPerHour.provenance, 'Retained from an earlier validated fit');
  assert.equal(rows.hydronicCPerKwh.provenance, 'Retained from an earlier validated fit');
  assert.match(rows.lossPerHour.evidence, /Independent input evidence established · Current fitting window: /);
  assert.equal(rows.fireplaceCPerKg.provenance, 'Fitted in current model');
  assert.equal(rows.reserveTimeHours.provenance, 'Fixed assumption');
  assert.match(display.coefficientEvidence.join(' '), /1 fitted in current model; 2 retained from an earlier validated fit; 1 fixed assumptions; 0 estimates without independent validation/);
  learning.adaptive.model.validation.accepted = false;
  assert.equal(modelCoefficientDescriptions(learning)[0].provenance, 'Initial estimate — not validated');
});

test('accumulating coefficient evidence explains what is missing and its current uncertainty', () => {
  const learning = { adaptive: { model: { parameters: { lossPerHour: 0.006, hydronicCPerKwh: 0.04 },
    validation: { accepted: true, fittedParameters: ['lossPerHour', 'hydronicCPerKwh'], parameterEvidence: {
      lossPerHour: { status: 'identified', basis: 'cumulative-posterior', relativeSd: 0.21 },
      hydronicCPerKwh: { status: 'accumulating', reason: 'awaiting-independent-input-variation',
        basis: 'cumulative-posterior', relativeSd: 0.3 } } } } } };
  const rows = Object.fromEntries(modelCoefficientDescriptions(learning).map(row => [row.key, row]));
  assert.match(rows.lossPerHour.evidence, /Independent input evidence established · Uncertainty about ±21%/);
  assert.match(rows.hydronicCPerKwh.evidence,
    /Evidence accumulating · Needs a period in which this input varies independently of other heating inputs · Uncertainty about ±30%/);
});

test('unavailable and rejected coefficients are never presented as learned values', () => {
  assert.deepEqual(modelCoefficientDescriptions({}), []);
  const rows = modelCoefficientDescriptions({ adaptive: { model: { parameters: { lossPerHour: null,
    hydronicCPerKwh: 0.7, reducedHeatCPerHour: 0.2, unrelatedValue: 1 },
  validation: { accepted: false, fittedParameters: ['lossPerHour', 'hydronicCPerKwh'] } } } });
  assert.equal(rows.length, 3);
  assert.equal(rows[0].available, false);
  assert.equal(rows[0].value, 'Unavailable');
  assert.equal(rows[1].provenance, 'Initial estimate — not validated');
  assert(!rows.some(row => ['reducedHeatCPerHour', 'unrelatedValue'].includes(row.key)));
  assert.doesNotMatch(JSON.stringify(rows), /Legacy|Archived/);
});

test('initial and partially fitted models do not claim overall temperature readiness', () => {
  const model = initialAdaptiveModel({});
  const prior = learningDisplay({ adaptive: { model } });
  assert.equal(prior.coefficients.filter(row => row.provenance === 'Initial estimate — not validated').length, 4);
  assert.equal(prior.coefficients.filter(row => row.provenance === 'Fixed assumption').length, 2);
  assert.match(prior.coefficientEvidence.join(' '), /0 fitted in current model.*2 fixed assumptions; 4 estimates without independent validation/);
  model.validation = { accepted: true, kind: 'conditional-thermal', samples: 4, maeC: 0.2,
    fittedParameters: ['solarCPerHourPerKwM2'], parameterEvidence: {
      solarCPerHourPerKwM2: { status: 'identified' }, lossPerHour: { status: 'fixed' }, hydronicCPerKwh: { status: 'fixed' } } };
  assert.equal(thermalEvidenceReady(model), false);
  const partial = learningDisplay({ adaptive: { model } });
  assert.match(partial.message, /Independent heat-loss and heating-response evidence is required.*Initial estimates remain usable for bounded planning/);
  assert.doesNotMatch(partial.message, /Temperature prediction has passed/);
  assert.match(partial.coefficients.find(row => row.key === 'hydronicCPerKwh').detail, /slow reserve before it reaches indoor air/);
});

test('normal-reference pause explanations have one prefix and sentence ending', () => {
  for (const reason of ['Learning paused: a contributing observation is unavailable.', 'a contributing observation is unavailable']) {
    const display = learningDisplay({ adaptive: { baselineC: 21.4,
      comfortLearning: { status: 'waiting-for-observations', reason } } });
    assert.match(display.metrics[3].evidence, /Learning paused: a contributing observation is unavailable\.$/);
    assert.doesNotMatch(display.metrics[3].evidence, /paused: Learning paused|\.\./);
  }
});

test('Home explains retained intervals, held sensor readings and provisional normal temperature', () => {
  const display = learningDisplay({ adaptive: { baselineC: 21.2, health: { usableSamples: 96, phaseSamples: { normal: 96 } },
    comfortReference: { confidence: 'provisional-heating-demand-baseline' } } });
  assert.match(display.evidence.join(' '), /96 retained usable temperature intervals/);
  assert.match(display.evidence.join(' '), /not lifetime sensor reports/);
  assert.match(display.evidence.join(' '), /counts do not establish independent completed-cycle evidence/);
  assert.match(display.inputs.find(row => row.key === 'model_indoor_temperature').sources,
    /latest genuine readings can be held between reports; freshness and report coverage/);
  assert.equal(display.metrics[3].value, '21.2 °C');
  assert.match(display.metrics[3].evidence, /Provisional reference.*heating activity was not verified/);
  const verified = learningDisplay({ adaptive: { baselineC: 21.2,
    comfortReference: { confidence: 'observed-heating-baseline' } } });
  assert.match(verified.metrics[3].evidence, /verified space-heating activity/);
  assert.match(learningDisplay({}).metrics[3].evidence, /Waiting for one supported hour of occupied Normal heating/);
});

test('cycle costs use bounded assessment windows and disclose uncovered periods', () => {
  const display = learningDisplay({ metrics: { profit: { value: 0, count: 3, uncertainty: 0.2 } },
    outcomes: { attempted: 100, completed: 80, incomplete: 20, assessed: 50, observedCostCents: 100, missingHours: 2.5 },
    parameters: { auxIntegralA2: 600, a2Basis: 'offset', auxHysteresisC: 10, compressorIntegralA1: -60, compressorHysteresisC: 7 } });
  assert.equal(display.metrics[0].value, '0.00 €/cycle');
  assert.match(display.metrics[0].evidence, /3 assessed cycles among the latest 30 completed cycles/);
  assert.match(display.metrics[0].evidence, /not a statistical confidence interval/);
  const text = display.evidence.join(' ');
  assert.match(text, /Recent attempted cycles \(latest 100\): 100/);
  assert.match(text, /Covered cycle electricity cost estimate: €1.00; source-map or nominal-power estimates are used unless metered/);
  assert.match(text, /2.5 hours without cost coverage are excluded/);
  assert.ok(!display.evidenceRows.some(row=>row.key==='Automatic cycle hold'));
  assert.match(display.coefficientEvidence.join(' '), /A2 600 °min \(relative to A1\).*A1 -60 °min/);
});

test('equipment and frozen forecast checks disclose different inputs and supported durations', () => {
  const display = learningDisplay({ readiness: { thermalValidated: true, responseValidated: true,
    advanceValidated: true, actionValidated: true, trialReady: true }, adaptive: { model: {
      equipmentResponse: { validation: { phases: { reduction: { accepted: true, episodes: 3,
        maeDuty: 0.05, maxDurationHours: 4, fitStatus: 'retained-unchanged' },
      preheat: { accepted: true, episodes: 3, maxDurationHours: 2, maxRoomBoostC: 1 } } } },
      forecastValidation: { accepted: true, episodes: 3, maxReductionHours: 2 } } } });
  const text = display.evidence.join(' ');
  assert.match(text, /retained earlier validation over 3 held-out closed episodes/);
  assert.match(text, /error in mean episode compressor duty 5.0 percentage points; supported phase duration up to 4.0 hours/);
  assert.match(text, /uses recorded indoor and outdoor temperatures and requested control context/);
  assert.match(text, /supported reduction duration up to 2.0 hours/);
  assert.match(text, /supported phase duration up to 2.0 hours; supported ROOM increase up to 1.0 °C/);
  assert.match(text, /Electricity can still use source-map and nominal electric-heater estimates unless the episode was metered/);
  assert.match(text, /validation requirements met within demonstrated durations/);
  assert.match(text, /Learning-trial input prerequisites: met.*Available allowance, useful heating demand/);
  assert.match(text, /current comfort, authority and duration checks still determine whether a trial can run/);
});

test('replica snapshots keep saved model evidence separate from unavailable live assessments', () => {
  const model = initialAdaptiveModel({});
  model.validation = { accepted: true, fittedParameters: ['fireplaceCPerKg'],
    fireplace: { accepted: true, trainingBurns: 3, validationBurns: 3 },
    parameterEvidence: { fireplaceCPerKg: { status: 'identified' } } };
  const display = learningDisplay({ reconstruction: 'snapshot', readOnly: true,
    metrics: null, readiness: null, outcomes: null, adaptive: { model } });
  assert(display.metrics.slice(0, 3).every(row => row.value === 'Not available yet'
    && row.evidence === 'Completed-cycle assessments are unavailable in this snapshot.'));
  assert.equal(display.metrics[3].evidence, 'No Normal reference is available in this snapshot.');
  assert.match(display.evidence.join(' '), /saved firing-period check passed; live readiness is unavailable/);
  assert.doesNotMatch(display.evidence.join(' '), /provisional; independent firing evidence is still required|Learning trial:/);
  assert.equal(display.coefficients.find(row => row.key === 'fireplaceCPerKg').provenance, 'Fitted in current model');
});

test('home H66 summary combines current DHW bounds without treating tariff requests as readback', () => {
  const reading = value => ({ value, available: true, stale: false, usableForControl: true });
  const status = { h66: { connected: true, readings: { '2201': reading(2), '0203': reading(21),
    '0212': reading(40), '0208': reading(50), '1A01': reading(1), '1A07': reading(0),
    '3104': reading(0), '1A20': reading(0), '0233': reading(2) } },
  observations: { actual: { mode: 'reduction', verified: false, source: 'mqtt-request' } } };
  const rows = Object.fromEntries(h66HomeSummary(status).map(row => [row.key, row]));
  assert.equal(rows.mode.value, 'Compressor only');
  assert.equal(rows.room.value, '21 °C');
  assert.equal(rows.dhw.value, '40–50 °C');
  assert.equal(rows.tariff.value, 'Reduced heating requested · unverified');
  assert.equal(rows.tariff.available, false);
  assert.equal(rows.tariff.summaryValue, 'Reduced requested');
  assert.equal(rows.tariff.summaryNote, 'Not confirmed');
  status.observations.actual.verified = true;
  const confirmed = h66HomeSummary(status).find(row => row.key === 'tariff');
  assert.equal(confirmed.summaryValue, 'Reduced heating');
  assert.equal(confirmed.summaryNote, 'Device confirmed');
  assert.equal(h66HomeSummary({ ...status, input: 'simulated' }).find(row => row.key === 'tariff').summaryNote, 'Simulated');
  assert.equal(rows.tariffSetting.value, '2 °C');
  assert.equal(rows.compressor.value, 'On');
  assert.equal(rows.destination.value, 'Space heating');
  assert.equal(rows.aux.value, '0 %');
  assert.equal(rows.alarm.value, 'No active alarm');
  status.h66.readings['0208'].stale = true;
  assert.match(h66HomeSummary(status).find(row => row.key === 'dhw').value, /Unavailable · Stop setting: the time of the value is missing or invalid/);
  status.h66.connected = false;
  assert.equal(h66HomeSummary(status).find(row => row.key === 'mode').available, false);
  assert.match(h66HomeSummary(status).find(row => row.key === 'mode').value, /Unavailable · H66 disconnected/);
});

test('H66 age details use the exact limit and distinguish quiet telemetry from MQTT disconnection', () => {
  const now = Date.parse('2026-01-01T12:00:00Z'), limit = 5 * 60_000;
  const h66 = { connected: true, brokerConnected: true, maxAgeMs: limit };
  const reading = { value: 21, observedAt: now - limit, receivedAt: now - limit, available: true, usableForControl: true,
    timeBasis: 'mqtt-received' };
  assert.equal(h66ReadingStatus(h66, reading, { now }).usable, true);
  assert.match(h66ReadingStatus(h66, reading, { now }).detail, /Age 5 min; limit 5 min/);
  const expired = h66ReadingStatus({ ...h66, connected: false, lastPublicationAt: reading.receivedAt },
    { ...reading, stale: true, available: false }, { now: now + 1 });
  assert.equal(expired.usable, false);
  assert.match(expired.detail, /value is 5 min 1 s old; limit 5 min/);
  assert.match(expired.detail, /MQTT receipt time/);
  assert.doesNotMatch(expired.detail, /disconnected/);
  const disconnected = h66ReadingStatus({ ...h66, connected: false, brokerConnected: false }, reading, { now });
  assert.match(disconnected.detail, /H66 disconnected/);
});

test('H66 invalid, retained, future and reconnect readbacks expose safe, distinct reasons', () => {
  const now = Date.parse('2026-01-01T12:00:00Z');
  const h66 = { connected: true, brokerConnected: true };
  const reading = { value: 21, observedAt: now, receivedAt: now, available: false, usableForControl: false, stale: true };
  assert.match(h66ReadingStatus(h66, { ...reading, retained: true }, { now }).detail, /retained; a live report is required/);
  assert.match(h66ReadingStatus(h66, { ...reading, value: null, issues: ['invalid-value'] }, { now }).detail,
    /outside the accepted register range/);
  assert.match(h66ReadingStatus(h66, { ...reading, value: null, issues: ['invalid-payload'] }, { now }).detail,
    /does not contain a valid numeric value/);
  assert.match(h66ReadingStatus(h66, { ...reading, unavailableReasons: ['awaiting-live-report'] }, { now }).detail,
    /waiting for a live report since reconnection/);
  const future = h66ReadingStatus(h66, { ...reading, observedAt: now + 1000, sourceAt: now + 1000, timeBasis: 'source-measured' }, { now });
  assert.match(future.detail, /measurement time is 1 s in the future/);
  assert.match(future.detail, /Age uses the source measurement time/);
  const unknown = h66ReadingStatus(h66, { ...reading, issues: ['invented-private-value'] }, { now });
  assert.match(unknown.detail, /without reporting a specific reason/);
  assert.doesNotMatch(unknown.detail, /invented-private-value/);
});

test('DHW range reports the failing bound and its actual reason', () => {
  const now = Date.parse('2026-01-01T12:00:00Z');
  const valid = { value: 50, observedAt: now, receivedAt: now, available: true, usableForControl: true };
  const status = { now, h66: { connected: true, brokerConnected: true,
    readings: { '0212': { ...valid, value: 40, available: false, unavailableReasons: ['awaiting-live-report'] }, '0208': valid } } };
  const row = h66HomeSummary(status).find(row => row.key === 'dhw');
  assert.equal(row.available, false);
  assert.match(row.value, /Start setting: waiting for a live report since reconnection/);
  assert.doesNotMatch(row.value, /Stop setting/);
});

test('missing, stale and invalid H66 summary readings remain unknown', () => {
  const status = { h66: { connected: true, readings: { '2201': { value: 1, available: false },
    '0203': { value: 21, available: true, usableForControl: false },
    '0212': { value: 40, available: true }, '0208': { value: null, available: true } } },
  observations: { actual: { mode: 'normal', verified: true, stale: true } } };
  const rows = Object.fromEntries(h66HomeSummary(status).map(row => [row.key, row]));
  for (const key of ['mode', 'room', 'dhw']) {
    assert.equal(rows[key].available, false);
    assert.match(rows[key].value, /Unavailable/);
  }
  assert.equal(rows.tariff.value, 'Unknown · no device report');
  assert.equal(rows.tariff.summaryValue, 'Unknown');
  assert.equal(rows.tariff.summaryNote, 'No device report');
  assert.equal(h66HomeSummary({}).find(row => row.key === 'tariff').value, 'Unknown · no device report');
});

test('combined hydronic parameter explains the source conversion and separates fixed slab assumptions from learned evidence', () => {
  const model = initialAdaptiveModel({ floorThermalPriors: { enabled: true, capacityKwhPerC: 2.4,
    exchangeKwPerC: 0.2, groundLossKwPerC: 0.01, groundC: 9, openAllocationFraction: 0.3,
    closedAllocationFraction: 0.04 } });
  const display = learningDisplay({ adaptive: { model }, parameters: { recoveryHoldMinutes: 60 } }, { settings: {
    savingsStrategy: 'balanced', preheatRoomBoostC: 5,
    comfort: { maxDropC: 1.5, maxRiseC: 1.5 } }, preheatValves: {} });
  const combined = display.coefficients.find(row => row.key === 'hydronicCPerKwh');
  assert.equal(combined.value, `${model.parameters.hydronicCPerKwh.toFixed(4)} °C/kWh thermal`);
  const source = display.coefficients.find(row => row.key === 'source-model-confirmed');
  const sourceNotes = source.calculation.paragraphs.join(' ');
  assert.match(combined.calculation.equations[0].expression, /d × Q/);
  assert.doesNotMatch(combined.detail, /9\.40|COP 4\.24/);
  assert.match(sourceNotes, /9\.40 kW heat and COP 4\.24/);
  assert.match(sourceNotes, /9\.24 kW heat and COP 3\.51/);
  assert.match(sourceNotes, /7\.66 kW thermal/);
  assert.match(sourceNotes, /cannot identify a brine correction/);
  assert.match(sourceNotes, /30–50 °C/);
  assert.match(sourceNotes, /Missing brine stays unknown/);
  assert.doesNotMatch(display.evidence.join(' '), /Room comfort projection|room-offset proxy/);
  assert.match(display.evidence.join(' '), /assumes zero room heating from the hot-water tank/);
  assert.match(display.evidence.join(' '), /original treatment identity through reduction and recovery/);
  assert.match(display.coefficientEvidence.join(' '), /no annual savings guarantee/);
  assert.match(source.calculation.equations.find(row => row.label === 'Space-heating electricity').expression, /d × P/);
  assert.match(source.calculation.reference.href, /^https:\/\/assets\.danfoss\.com\//);
  assert.equal(display.coefficients.filter(row => row.group === 'Thermal responses').length, 4);
  const capacity = display.coefficients.find(row => row.key === 'floor-capacityKwhPerC');
  assert.equal(capacity.value, '2.40 kWh/K');
  assert.match(capacity.provenance, /Fixed assumption/);
  assert.match(capacity.detail, /rather than added twice/);
  assert.match(display.coefficients.find(row => row.key === 'floor-state-validation').detail, /No extra storage-response coefficient is fitted/);
  assert.match(display.coefficientEvidence.join(' '), /15-minute expiry renewed every 5 minutes/);
  assert.match(display.coefficientEvidence.join(' '), /H66 ROOM has no such timer/);
  assert.match(display.coefficientEvidence.join(' '), /increases the saved normal ROOM setting by up to 5\.0 °C/);
  assert.match(display.coefficientEvidence.join(' '), /1\.5 °C below and 1\.5 °C above the Normal reference/);
  assert.doesNotMatch(JSON.stringify(display), /absolute ROOM setting|Final DHW refill|older algorithms|archival gaps/);
  const recovery = display.policyRows.find(row => row.key === 'Recovery hold');
  assert.equal(recovery.value, '60 min shared deadline');
  assert.match(recovery.calculation.paragraphs.join(' '), /release the electric heater early while the reduced hot-water settings and the circulation hold keep their original deadline/);
  assert.match(recovery.calculation.paragraphs.join(' '), /electric-heater restriction applies when enabled/);
  assert.match(recovery.calculation.paragraphs.join(' '), /scheduled circulation resumes.*does not force an immediate circulation pulse or end the thermal recovery assessment/);
  const heatBalance = display.coefficientEvidenceRows.find(row => row.key === 'heat-balance');
  assert(heatBalance.calculation.equations.some(row => row.expression === 'H_DHW→rooms = 0'));
  const uncertainty = display.policyRows.find(row => row.key === 'Forward uncertainty');
  assert.match(uncertainty.calculation.paragraphs.join(' '), /0\.15√h °C in every valve mode/);
});

test('Home separates outcomes, model equations and planning without repeating grouped rows', () => {
  const model = initialAdaptiveModel({});
  const display = learningDisplay({ adaptive: { model, health: { usableSamples: 96 } }, parameters: {},
    readiness: { thermalValidated: false, actionValidated: false }, outcomes: { attempted: 2, completed: 0 },
  }, { settings: { savingsStrategy: 'gentle' }, preheatValves: {} });
  const groups = [display.metrics, display.inputs, display.coefficients, display.evidenceRows,
    display.coefficientEvidenceRows, display.policyRows];
  for (const rows of groups) {
    assert.equal(new Set(rows.map(row => row.key)).size, rows.length);
    const runs = rows.filter((row, i) => row.group !== rows[i - 1]?.group).map(row => row.group);
    assert.equal(new Set(runs).size, runs.length, 'Group headings must remain contiguous during reconciliation');
  }
  assert(display.metrics.every(row => row.calculation?.equations.length));
  assert(display.coefficients.filter(row => row.group === 'Thermal responses').every(row => row.calculation?.equations.length));
  assert(display.coefficientEvidenceRows.some(row => row.key === 'heat-balance' && row.calculation.equations.length));
  assert(display.coefficientEvidenceRows.some(row => row.key === 'model-fitting' && row.calculation.equations.length));
  assert(!display.coefficientEvidenceRows.some(row => row.key === 'Valve override end time'));
  assert(display.policyRows.some(row => row.key === 'Valve override end time'));
  assert(!display.evidenceRows.some(row => row.key === 'Room comfort projection'));
  const economics = display.policyRows.find(row => row.key === 'Worthwhile cycle threshold');
  assert.match(economics.value, /0 ct/);
  assert.match(economics.calculation.paragraphs.join(' '), /not an off switch/);
  assert.doesNotMatch(JSON.stringify(display), /savings preference \/ 100|50 − 40a|0–100/);
  assert.equal(display.policyRows.find(row => row.key === 'Savings strategy').value, 'Gentle (60%)');
  assert.match(economics.calculation.equations.find(row => row.label === 'Starting hurdle').legend, /minimum_benefit = 0 ct.*discomfort_weight = 0 ct/);
});


test('Recovery policy uses the configured control duration and preserves an unknown duration', () => {
  const row = learning => learningDisplay(learning, { settings: { savingsStrategy: 'balanced' } })
    .policyRows.find(item => item.key === 'Recovery hold');
  assert.equal(row({ parameters: { recoveryHoldMinutes: 35 } }).value, '35 min shared deadline');
  assert.equal(row({ parameters: { recoveryHoldMinutes: 35 } }).calculation.equations
    .find(item => item.label === 'Reduced hot-water settings').expression,
  'start_hold = min(start_normal, 45 °C); stop_hold = 50 °C');
  assert.equal(row({}).value, 'Duration unavailable');
});
