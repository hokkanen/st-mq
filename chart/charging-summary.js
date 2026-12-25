import { chargingControlReason, chargingConfirmationMissing, chargingUnconfirmedDetail, chargingRecordedDetail, chargingIdentificationInProgress, chargingTransactionWaiting } from './charging-status.js';

const finite = Number.isFinite;
const timestamp = value => value == null || value === '' || !finite(new Date(value).getTime()) ? null : new Date(value).getTime();
const nativeForecast = forecast => ['forecast', 'uncertain'].includes(forecast?.state)
  && ['automatic-current-forecast', 'vehicle-stop-unknown'].includes(forecast.reason)
  || forecast?.state === 'forecast' || forecast?.controlled === false && forecast.state !== 'planned';

/** A price opportunity is an estimate; only an unconsumed grant marks the deadline. */
export function chargingFlexibility(charger, { now = Date.now(), comparison = charger.flexibility?.preview, loading = false } = {}) {
  const state = charger.flexibility;
  loading ||= state?.comparisonPending === true;
  const connected = charger.values?.connected?.value === true && Boolean(charger.request);
  const checkpoint = timestamp(state?.checkpointAt);
  const active = connected && state?.active === true && checkpoint !== null && now < checkpoint;
  const awaitingCheckpoint = connected && state?.active === true && checkpoint !== null && now >= checkpoint;
  const remaining = charger.progress?.remainingGridKwh ?? charger.requiredGridKwh ?? charger.plan?.requiredGridKwh;
  const complete = finite(remaining) && remaining <= 0;
  const visible = connected && Boolean(state) && (active || awaitingCheckpoint || state.enabled === true && !complete);
  // The runtime retains the last successful comparison for this request. Its
  // original time stays attached; age alone does not erase a cost estimate.
  // This is the server's completed estimate, not a device observation. A status
  // tick or the browser clock can precede the HTTP response that produced it.
  const available = comparison?.available === true && finite(comparison.at);
  const savings = available && finite(comparison.savingsCents) ? comparison.savingsCents : null;
  const recommended = !active && !awaitingCheckpoint && !loading && !state?.refreshReason
    && state?.eligible === true && comparison?.recommended === true && savings > 0;
  // Recommendation controls emphasis, never whether a valid comparison is shown.
  // Round before choosing the label so sub-cent differences do not show +€0.00.
  const cents = savings === null ? null : Math.round(Math.abs(savings));
  const amount = cents === null ? null : `€${(cents / 100).toFixed(2)}`;
  const extraCost = savings < 0 && cents > 0;
  const sharedPlanChanged = active && available && comparison.sharedPlanChanged === true;
  const label = amount !== null ? extraCost ? `+${amount} est. cost` : `${amount} est. saving`
    : loading ? 'Calculating…' : 'Unavailable';
  const detail = [active ? 'Review the approved one-day allowance.' : awaitingCheckpoint ? 'Waiting for the updated charging request.' : '',
    amount !== null ? extraCost ? `${amount} estimated extra cost.` : `${amount} estimated saving.`
      : loading ? 'Calculating estimated savings.' : 'A cost estimate is not currently available.',
    available && (loading || state?.refreshReason || complete) ? 'Showing the previous estimate.' : '',
    active && available ? 'Compared with cancelling only this extra day; the other charger’s choices remain in effect.' : '',
    sharedPlanChanged ? 'Shared costs and forecast uncertainty are explained in the comparison.' : ''].filter(Boolean).join(' ');
  return { visible, active, awaitingCheckpoint, complete, eligible: state?.eligible === true && !active && !awaitingCheckpoint && !complete,
    effectiveReadyByAt: timestamp(state?.effectiveReadyByAt ?? (state?.active ? state.deferredReadyByAt : state?.normalReadyByAt)),
    title: active ? 'One extra day allowed' : 'One extra day',
    label, detail,
    tone: active ? 'deferred' : recommended ? 'saving' : 'neutral' };
}

/** A bounded summary notice; its full explanation remains available on demand. */
export function chargingNotice(charger, view, summary) {
  const notice = chargingNoticeContent(charger, view, summary);
  const paragraphs = [notice.detail, chargingRecordedDetail(charger)].filter(Boolean).flatMap(value => value.split('\n\n'));
  const normalize = value => String(value ?? '').trim().replace(/[.!]$/, '').toLowerCase();
  const hidden = [summary.roleLabel, summary.activity].some(value =>
    String(value ?? '').split(' · ').some(part => normalize(part) === normalize(notice.label)));
  return { ...notice, hidden, detail: [...new Set(paragraphs)].join('\n\n') };
}

function chargingNoticeContent(charger, view, summary) {
  const detail = [view.problem, view.priority, view.readiness, ...view.notes].filter(Boolean).join('\n\n');
  if (view.sessionPause) return { label: view.sessionPause.label, detail: view.sessionPause.detail, state: view.sessionPause.unconfirmed ? 'attention' : 'manual' };
  if (view.identification?.recovery) return { label: view.identification.label, detail: view.identification.detail, state: 'attention' };
  if (view.problem || summary.roleState === 'uncertain') return { label: 'Charger needs attention',
    detail: [...new Set([view.problem, view.risk === true ? view.readiness : '',
      summary.roleDetail, view.priority, ...view.notes].filter(Boolean))].join('\n\n'), state: 'attention' };
  if (view.target.reached) return { label: view.target.label,
    detail: [view.target.detail, ...view.notes].filter(Boolean).join('\n\n'),
    state: !view.target.reported && view.notes.length ? 'attention' : 'good' };
  if (view.deviceHoldOnly) return { label: 'Stopped by charger', detail: view.controlReason, state: 'attention' };
  if ((charger.identification?.active || charger.identification?.phase === 'observing') && view.showMetrics) return { label: view.identification?.label ?? view.vehicle.label,
    detail: view.vehicle.detail, state: 'quiet' };
  if (charger.identification?.phase === 'inconclusive' && view.showMetrics) return { label: 'Identification inconclusive',
    detail: view.vehicle.detail, state: 'attention' };
  if (charger.request?.chargeNow === true && view.showMetrics && !view.yielded) return { label: 'Charge now selected until unplugging',
    detail: `${summary.roleDetail} The activity above shows whether the vehicle is actually charging.`, state: 'manual' };
  if (view.risk) return { label: 'Target may be late', detail, state: 'attention' };
  if (view.yielded) {
    const priority = view.priority || (!view.showMetrics ? view.event : '');
    const resumption = priority.match(/^Automatic control resumes (.+?)(?: at the ready-by boundary)?\.?$/);
    return { label: resumption ? `Automatic resumes ${resumption[1]}` : 'Manual control has priority',
      detail: [...new Set([priority, detail || summary.roleDetail].filter(Boolean))].join('\n\n'), state: 'manual' };
  }
  if (view.notes.length) return { label: 'Estimate has limitations', detail, state: 'attention' };
  if (!view.showMetrics) return { label: charger.values?.connected?.value === false ? 'Ready for the next connection' : 'Waiting for a connection reading',
    detail: view.defaultsPreview ? 'Configured defaults are shown for a new connection. Live charge, progress and cost need a confirmed vehicle connection.'
      : 'Charge, progress and cost will appear when a vehicle is confirmed connected. Saved settings remain available below.', state: 'quiet' };
  if (summary.completion.detail === 'Expected on time') return { label: ['Expected on time', view.periodCount].filter(Boolean).join(' · '),
    detail: 'The current forecast reaches the target by the ready-by time. Estimates change with available power and vehicle readings.', state: charger.recorded === true ? 'quiet' : 'good' };
  if (view.deadline) return { label: 'Checking target readiness', detail: summary.completion.detail, state: 'quiet' };
  return { label: view.supported ? charger.settings?.enabled === true ? 'Automatic charging is on' : 'Automatic charging is off' : 'Vehicle controls charging',
    detail: `${summary.roleDetail} ${view.readingTime || ''}`.trim(), state: 'quiet' };
}

/** Show the durable connection total, including already delivered energy. */
export function chargingCost(charger, view, summary, { now = Date.now(), prices = [] } = {}) {
  if (view.showMetrics && finite(charger.sessionCost?.totalCents)) return {
    scope: 'session',
    value: `€${(charger.sessionCost.totalCents / 100).toFixed(2)}`,
    detail: 'Estimated total electricity cost from plugging in through the target, including charging losses. Delivered energy remains included after the target and any further charging adds to the cost.'
      + ' Electricity prices include spot price, margin, electricity tax, transfer and VAT; the forecast uncertainty allowance used for planning is excluded.'
      + (charger.sessionCost.usesForecast ? ' Remaining energy includes forecast electricity prices; savings and final cost may change.' : '')
      + (charger.sessionCost.unrecordedGridKwh > 0
        ? ` Includes ${Number(charger.sessionCost.unrecordedGridKwh.toFixed(2))} kWh inferred from charge progress during missing energy coverage; this is not recorded charger energy.` : '')
      + (charger.sessionCost.estimated && !charger.sessionCost.usesForecast ? ' Incomplete energy or price coverage is supplemented by estimates; the total is not a complete recorded bill.' : '') };
  const forecast = charger.forecast, remaining = charger.progress?.remainingGridKwh ?? charger.requiredGridKwh ?? forecast?.requiredGridKwh;
  const unavailable = { value: 'No estimate', detail: 'A current charging forecast and electricity rates covering the time to target are needed.' };
  if (!view.showMetrics || !finite(remaining)) return unavailable;
  if (remaining <= 0) return { scope: 'remaining', value: '€0.00', detail: 'No additional grid energy is needed to reach the target. The total cost since plugging in is unavailable.' };
  const finish = summary.completion.at;
  if (summary.roleState === 'uncertain' || !finite(finish) || finish <= now) return unavailable;
  const planned = view.rows.find(([label]) => label === 'Estimated cost to target');
  if (planned) return { scope: 'remaining', value: planned[1], detail: 'Estimated cost of the remaining energy during the planned charging periods. The total cost since plugging in is unavailable.' };
  const start = Math.max(now, timestamp(forecast?.startAt) ?? Infinity);
  if (!nativeForecast(forecast) || finish <= start) return unavailable;
  let cursor = start, cents = 0;
  const intervals = (Array.isArray(prices) ? prices : []).map(row => ({ start: timestamp(row.start), end: timestamp(row.end),
    price: row.allInCentsPerKWh ?? row.priceCtPerKwh ?? row.totalCtPerKwh ?? row.price }))
    .filter(row => row.start !== null && row.end !== null && row.end > row.start && finite(row.price))
    .sort((a, b) => a.start - b.start);
  for (const interval of intervals) {
    if (interval.end <= cursor) continue;
    if (interval.start > cursor) break;
    const end = Math.min(finish, interval.end);
    cents += remaining * (end - cursor) / (finish - start) * interval.price;
    cursor = end;
    if (cursor >= finish) return { scope: 'remaining', value: `€${(cents / 100).toFixed(2)}`,
      detail: 'Remaining grid energy, including charging losses, priced at the electricity rates during the forecast charging time. The total cost since plugging in is unavailable.' };
  }
  return unavailable;
}

/** Keep charger role, present activity and estimated completion separate. */
export function chargerSummary(charger, view, { now = Date.now(), formatTime = value => new Date(value).toISOString() } = {}) {
  const values = charger.values ?? {}, control = charger.control ?? {}, plan = charger.plan ?? {}, forecast = charger.forecast;
  const supported = charger.capabilities?.scheduling === true, enabled = supported && charger.settings?.enabled === true;
  const connected = values.connected?.available !== false && values.connected?.value === true;
  const charging = connected && values.charging?.available !== false && values.charging?.value === true;
  const chargeNow = connected && charger.request?.chargeNow === true;
  const identificationActive = connected && charger.identification?.active === true;
  const identificationInProgress = connected && chargingIdentificationInProgress(charger);
  const phase = control.phase ?? '', manual = enabled || chargeNow || identificationActive ? control.manual : null;
  const unknownInstruction = ['unknown', 'takeover-unconfirmed'].includes(manual?.kind);
  const takeoverUnconfirmed = manual?.kind === 'takeover-unconfirmed';
  const yielded = (enabled || chargeNow || identificationActive) && (['yielded', 'manual'].includes(phase) || Boolean(manual));
  const resumeAt = timestamp(manual?.resumeAt ?? manual?.expiresAt ?? manual?.windowEndAt ?? manual?.endsAt ?? manual?.endAt);
  const handoverPending = yielded && !unknownInstruction && resumeAt !== null && resumeAt <= now;
  const handoverUnconfirmed = supported && control.handoverConfirmed === false;
  const currentAdjustmentOnly = control.scheduleConfirmed === true && control.currentAdjustment?.pending === true;
  const uncertain = (enabled || chargeNow || identificationActive) && ((!currentAdjustmentOnly && ['uncertain', 'ownership-uncertain', 'unavailable', 'pause-unconfirmed', 'unconfirmed'].includes(phase))
    || chargingConfirmationMissing(charger) || !currentAdjustmentOnly && Boolean(control.errorCode) || unknownInstruction || Boolean(view.problem)
    || !view.sessionPause && view.state === 'Pause requested' || /update awaiting confirmation/.test(view.event ?? ''));
  let roleLabel = enabled ? 'Controlled' : 'Observed', roleState = enabled ? 'controlled' : 'observed';
  let roleDetail = enabled ? 'Automatic charging chooses charging periods for the ready-by time.'
    : supported ? 'Automatic charging is off. The charger’s own activity is observed.' : 'Charging is observed; this integration cannot set its schedule.';
  if (view.sessionPause) {
    roleLabel = view.sessionPause.confirmed ? 'Paused until unplugging' : 'Pause requested'; roleState = view.sessionPause.confirmed ? 'manual' : 'uncertain'; roleDetail = view.sessionPause.detail;
  } else if (['pending', 'blocked'].includes(control.takeover?.state)) {
    roleLabel = control.takeover.state === 'pending' ? 'Handover pending' : 'Handover blocked'; roleState = 'uncertain';
    roleDetail = chargingControlReason(control.takeover.reason) || (control.takeover.state === 'pending'
      ? 'Automatic scheduling has been requested. Waiting for the charger to confirm the handover.'
      : 'Automatic scheduling could not take over. Review the current charger status before trying again.');
  } else if (view.identification?.recovery) {
    roleLabel = view.identification.label; roleState = 'uncertain'; roleDetail = view.identification.detail;
  } else if (enabled && chargingTransactionWaiting(charger)) {
    roleLabel = 'Approval pending'; roleState = 'uncertain';
    roleDetail = 'The charging plan is available. A confirmed charger transaction is still needed before its charging profile can be applied. With local plug-and-charge, start approval waits until the plan or an allowed charging action calls for charging.';
  } else if (handoverUnconfirmed || handoverPending || uncertain) {
    roleLabel = handoverUnconfirmed || takeoverUnconfirmed ? 'Handover unconfirmed' : handoverPending ? 'Handover pending' : 'Control unconfirmed';
    roleState = 'uncertain';
    roleDetail = (view.state === 'Pause requested' ? view.problem : chargingUnconfirmedDetail(charger)) || (handoverUnconfirmed ? 'Automatic charging is off, but the charger has not confirmed the handover.'
      : handoverPending ? `Manual priority has ended. Waiting for charger confirmation.${enabled ? '' : ' Automatic charging remains off.'}`
        : chargeNow ? 'The immediate charging instruction is awaiting confirmation.' : 'The charger’s current automatic instruction is awaiting confirmation.');
  } else if ((identificationInProgress || identificationActive && !enabled && !chargeNow) && !yielded) {
    roleLabel = charger.identification.phase === 'waiting' ? 'Identification pending' : 'Identifying'; roleState = 'controlled';
    roleDetail = `${view.vehicle.detail} Automatic charging remains ${enabled ? 'on' : 'off'}.${chargeNow ? ' Charge now remains selected.' : ''}`;
  } else if (chargeNow && !yielded) {
    roleLabel = 'Charge now'; roleState = 'manual';
    roleDetail = `Charging is requested until unplugging. Automatic charging remains ${enabled ? 'on' : 'off'}. Select the “Charge now” button again to end this request and use automatic scheduling.`;
  } else if (yielded) {
    roleLabel = 'Manual override'; roleState = 'manual';
    roleDetail = view.priority || 'An external charger change has priority over automatic charging.';
  }

  const reached = view.target.reached;
  const unavailable = detail => ({ value: enabled && !yielded ? 'Checking' : 'No estimate', detail, at: null });
  let completion;
  if (!connected) completion = { value: 'No estimate', detail: values.connected?.value === false ? 'Not connected' : 'Waiting for readings', at: null };
  else if (reached) completion = { value: view.target.value, detail: view.target.detail, at: null };
  else if (view.sessionPause) completion = { value: 'No estimate', detail: 'Paused for this connection', at: null };
  else if (roleState === 'uncertain') completion = { value: 'Checking', detail: roleLabel, at: null };
  else if (identificationInProgress) completion = { value: 'Checking', detail: 'Waiting for identification', at: null };
  else {
    // A current missing forecast explicitly invalidates an older plan estimate.
    const forecastAbsent = Object.hasOwn(charger, 'forecast') && forecast === null;
    const hasForecastFinish = forecast != null && Object.hasOwn(forecast, 'finishAt');
    const source = hasForecastFinish ? forecast : forecastAbsent ? null : plan;
    const finishAt = timestamp(source?.finishAt);
    const nativeStart = timestamp(values.scheduledStartAt?.value), nativeEnd = timestamp(values.scheduledEndAt?.value);
    const endKind = charger.scheduledEndKind ?? charger.telemetry?.scheduledEndKind ?? values.scheduledEndAt?.kind;
    const stopAt = ['enforced', 'scheduled-stop'].includes(endKind) ? nativeEnd : null;
    const manualEnd = timestamp(manual?.windowEndAt ?? manual?.endsAt ?? manual?.endAt);
    const boundary = yielded ? Math.min(manualEnd ?? Infinity, resumeAt ?? Infinity, stopAt ?? Infinity) : stopAt;
    const manualStart = timestamp(manual?.startsAt ?? manual?.startAt);
    const hasNativeActivity = charging || nativeStart !== null && (nativeStart >= now || stopAt !== null && stopAt > now)
      || yielded && manualStart !== null && (manualStart >= now || manualEnd !== null && manualEnd > now);
    const automaticPlan = plan.periods?.length > 0 || ['waiting', 'release'].includes(plan.state)
      || timestamp(plan.startAt) !== null && !['observing', 'disabled', 'manual', 'released'].includes(plan.state);
    const inactiveAutomaticSource = (!enabled || yielded) && (source === forecast
      ? !nativeForecast(forecast) && (forecast?.state === 'planned' || forecast?.controlled === true || automaticPlan)
      : !['observing', 'disabled', 'manual'].includes(plan.state));
    const inactivePlan = source === plan && (enabled && !yielded && ['observing', 'disabled', 'manual', 'disconnected', 'unavailable'].includes(plan.state)
      || timestamp(plan.deadlineAt) !== null && timestamp(plan.deadlineAt) <= now);
    const noForecast = !source || finishAt === null || finishAt <= now || inactiveAutomaticSource || inactivePlan
      || ['none', 'unavailable', 'preview'].includes(source.state)
      || (!enabled || yielded) && !hasNativeActivity || yielded && manual?.kind === 'stop';
    if (noForecast) completion = unavailable(view.risk ? 'Target at risk' : 'Estimate unavailable');
    else if (boundary !== null && boundary < finishAt && (!enabled || yielded)) completion = unavailable('Scheduled stop before target');
    else {
      const deadlineAt = timestamp(plan.deadlineAt ?? charger.deadlineAt);
      completion = { value: formatTime(finishAt), at: finishAt,
        detail: view.risk || enabled && !yielded && deadlineAt !== null && finishAt > deadlineAt ? 'Target at risk'
          : enabled && !yielded && view.readiness === 'Expected on time' ? 'Expected on time' : 'Estimated completion' };
    }
  }

  // The completion column owns the ETA. Status, pauses and manual windows remain
  // in the activity line, including when the old event carried a stale ETA.
  let activity = (view.event ?? '').replace(/ · (?:[\d.]+\s*%|Unknown) estimated .+$/, '');
  if (reached) activity = activity.replace(/ · (?:estimated )?target reached$/, '');
  if (charging && !/^Charging\b/i.test(activity)) activity = `Charging${activity ? ` · ${activity}` : ''}`;
  else if (view.state === 'Paused between periods') activity = `Paused between periods${activity ? ` · ${activity}` : ''}`;
  else if (!connected && !activity.startsWith(view.state ?? '')) activity = `${view.state}${activity ? ` · ${activity}` : ''}`;
  if (['Monitoring', 'Automatic charging is off'].includes(activity)) activity = view.state || 'Waiting for readings';
  activity ||= view.state || 'Waiting for readings';
  roleDetail = [roleDetail, chargingRecordedDetail(charger)].filter(Boolean).join('\n\n');
  const compactSummary = [roleLabel, activity, reached && !/target (?:already )?(?:met|reached)/i.test(activity) ? view.target.label : ''].filter(Boolean).join(' · ');
  return { roleLabel, roleDetail, roleState, activity, completion, compactSummary };
}
