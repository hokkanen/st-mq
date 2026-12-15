const HOUR = 3_600_000;

/** An invented whole-cycle total as `cycleTotal` returns it. With `through` the
 * first part is recorded; `recoveredAt: null` means beyond the forecast. */
export function cycleTotalFixture({ schedule, savingCents = 43, lowCents = savingCents - 27, highCents = savingCents + 45,
  through = null, soFarCents = through === null ? null : savingCents + 12, recoveredAt = schedule.reductionEnd + 2 * HOUR,
  forecastEndAt = schedule.reductionEnd + 12 * HOUR, settled = false, drop = .6, startIndoorC = 21.6, normalKwh = 12,
  extraKwh = .2, savingWithHeaterCents = null, ...overrides }) {
  const startAt = schedule.preheatEnd > schedule.preheatStart ? schedule.preheatStart : schedule.reductionStart;
  const endAt = recoveredAt ?? forecastEndAt, normalCostCents = 180, minimumAt = schedule.reductionEnd;
  const points = Array.from({ length: 25 }, (_, index) => {
    const at = startAt + (forecastEndAt - startAt) * index / 24, measured = through !== null && at <= through;
    const depth = at <= minimumAt ? (at - startAt) / (minimumAt - startAt) : Math.max(0, 1 - (at - minimumAt) / Math.max(HOUR, endAt - minimumAt));
    const normalC = startIndoorC - .1 * index / 24;
    return { at, indoorC: normalC - drop * depth, uncertaintyC: measured ? 0 : .02 * index, measured, normalC };
  });
  return { available: true, reason: null, startAt, endAt, through, forecastEndAt, savingCents,
    rangeCents: { lowCents, highCents }, soFarCents, comingCents: soFarCents === null ? null : savingCents - soFarCents,
    savingWithHeaterCents, heaterKwh: savingWithHeaterCents === null ? null : .9, normalCostCents, costCents: normalCostCents - savingCents,
    normalKwh, kwh: normalKwh + extraKwh, extraKwh, recordedKwh: through === null ? null : 5.1, recordedNormalKwh: through === null ? null : 6.4,
    auxiliaryKwh: 0, minimum: { at: minimumAt, valueC: startIndoorC - drop, measured: through !== null && minimumAt <= through },
    maximum: { at: startAt, valueC: startIndoorC, measured: through !== null }, startIndoorC, targetC: 21.4,
    owedKwh: through === null || settled ? null : 1.8, driftC: null, missingHours: 0,
    recovery: { status: recoveredAt === null ? 'beyond-forecast' : settled ? 'reached' : 'estimated', at: recoveredAt },
    trajectory: points.map(({ normalC, ...point }) => point), normalTrajectory: points.map(point => ({ at: point.at, indoorC: point.normalC })), ...overrides };
}
