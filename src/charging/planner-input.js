const fields = (object, names) => Object.fromEntries(names.map(name => [name, object?.[name]]));

// Transport only the planner's inputs. Native readback clocks, diagnostics and
// earlier plan output do not change a numerical search or belong in its cache.
export function chargingPlannerInput(options) {
  const supply = options.supply;
  const configuredBudget = Array.isArray(supply?.configuredBudgetCurrentA)
    && supply.configuredBudgetCurrentA.length === 3 && supply.configuredBudgetCurrentA.every(value => Number.isFinite(value) && value >= 0);
  return { ...options,
    chargers: (options.chargers ?? []).map(charger => ({
      ...fields(charger, ['id', 'label', 'requiredGridKwh', 'referenceGridKwh', 'deadlineAt', 'allocationTargetAt']),
      sessionCost: fields(charger.sessionCost, ['recordedGridKwh']),
      settings: fields(charger.settings, ['enabled']),
      capabilities: fields(charger.capabilities, ['scheduling', 'currentControl', 'externalLoadBalancing', 'maxSchedulePeriods',
        'localClockSchedule', 'minimumPauseMs']),
      configuration: fields(charger.configuration, ['maximumCurrentA', 'limiterEnabled', 'fallbackCurrentA']),
      request: { ...fields(charger.request, ['chargeNow']), pause: Boolean(charger.request?.pause),
        ...(charger.request?.flexibility?.activeDefer ? { flexibility: { activeDefer:
          fields(charger.request.flexibility.activeDefer, ['checkpointAt', 'deferredReadyByAt', 'approvedAt']) } } : {}) },
      control: { ...fields(charger.control, ['released', 'provisional']),
        sessionPause: { confirmed: charger.control?.sessionPause?.confirmed === true },
        phase: ['released', 'charging'].includes(charger.control?.phase) ? charger.control.phase : null,
        errorCode: Boolean(charger.control?.errorCode),
        manual: charger.control?.manual ? fields(charger.control.manual, ['kind', 'resumeAt']) : null },
      telemetry: { ...fields(charger.telemetry, ['manualStop', 'scheduledEndKind', 'providerConnected', 'currentSharingActive']),
        ...(supply === undefined ? { supply: charger.telemetry?.supply } : {}) },
      values: Object.fromEntries(['connected', 'charging', 'currentA', 'maximumCurrentA', 'actualCurrentA',
        'voltageV', 'powerKw', 'minimumSoc', 'vehicleCeilingSoc', 'soc', 'scheduledStartAt',
        'scheduledEndAt', 'vehicleNotBefore', 'nativeCurrentA', 'vehicleCurrentA'].map(key => [key,
        key === 'soc' ? charger.values?.soc : fields(charger.values?.[key], ['value', 'available', 'assumed',
          ...(key === 'vehicleCurrentA' ? ['knownLimitA'] : [])])])),
    })),
    ...(supply === undefined ? {} : { supply: {
      ...fields(supply, ['configuredBudgetCurrentA', 'allocationA', 'voltageV',
        ...(!configuredBudget ? ['availableCurrentA', 'propertyCurrentA', 'chargerCurrentA'] : [])]),
      ...(Object.hasOwn(supply ?? {}, 'planningVoltageV') ? { planningVoltageV: supply.planningVoltageV } : {}),
      ...(!configuredBudget ? { estimate: fields(supply?.estimate, ['available', 'budgetCurrentA', 'quality']) } : {}),
    } }),
  };
}

export function chargingPlanValidUntil(options, result) {
  const boundaries = [
    ...(result.allocations ?? []).flatMap(row => [row.start, row.end]),
    ...Object.values(result.plans ?? {}).flatMap(plan => [plan.deadlineAt,
      ...(plan.periods ?? []).flatMap(row => [row.startAt, row.endAt])]),
    // Comparisons share this cache but expose their two plans directly. A
    // refresh after either proposed transition must recalculate from that time.
    result.normalReadyByAt, result.deferredReadyByAt,
    ...[...(result.normalPeriods ?? []), ...(result.deferredPeriods ?? [])]
      .flatMap(row => [row.startAt, row.endAt]),
    ...Object.values(options.committedPeriods ?? {}).map(period => period.endAt),
    ...(options.chargers ?? []).flatMap(charger => [charger.control?.manual?.resumeAt,
      charger.request?.flexibility?.activeDefer?.checkpointAt]),
  ].filter(at => Number.isFinite(at) && at > options.now);
  return Math.min(...boundaries);
}
