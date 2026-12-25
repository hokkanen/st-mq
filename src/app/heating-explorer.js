import { createHash, randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { CycleRecordReader } from './cycle-record.js';
import { heatingReasonText } from '../domain/heating-reasons.js';
import { H66_REGISTERS } from '../domain/telemetry.js';
import { validateExplorerOverrides, explorerOverrideChanges, applyExplorerOverrides } from '../control/heating-explorer.js';

const PREVIEW_MS = 5 * 60_000;
const INPUT_MAX_AGE_MS = 2 * 60_000;
// Routine compressor cycles, water temperatures, integral and counters evolve
// during review. Keep settings, protection and measured room inputs pinned;
// dispatch independently revalidates the exact schedule with current telemetry.
const NATIVE_REVIEW_SIGNALS = new Set(['room_setting', 'dhw_stop_setting', 'dhw_start_setting',
  'operating_mode', 'room_influence', 'heating_curve', 'maximum_supply_setting', 'heat_stop_setting',
  'tariff_reduction_setting', 'alarm_active', 'alarm_code']);
const ROOM_REVIEW_SIGNALS = new Set(['indoor_temperature', 'downstairs_temperature', 'bedroom_temperature']);
const ACTIVE = new Set(['pending', 'running']);
const failure = (message, statusCode = 409) => Object.assign(new Error(message), { statusCode });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
function validTrial(trial) {
  const keys = ['version', 'id', 'approvedAt', 'latestStartAt', 'expiresAt', 'limits', 'snapshotAt', 'basis', 'status',
    'binding', 'scopeBinding', 'plan', 'cycleId', 'startedAt', 'reason', 'endedAt'];
  if (!trial || trial.version !== 1 || !uuid(trial.id)
    || Object.keys(trial).some(key => !keys.includes(key)) || !trial.limits
    || !['pending', 'running', 'completed', 'cancelled', 'expired', 'interrupted', 'rejected'].includes(trial.status)
    || !Number.isSafeInteger(trial.approvedAt) || !Number.isSafeInteger(trial.snapshotAt)
    || trial.basis !== 'admin-approved-one-cycle-scenario' || !Number.isFinite(trial.latestStartAt)
    || !Number.isFinite(trial.expiresAt) || trial.latestStartAt < trial.approvedAt - INPUT_MAX_AGE_MS
    || trial.expiresAt <= trial.latestStartAt || trial.expiresAt - trial.approvedAt > (48 + 168) * 3_600_000
    || !/^[a-f0-9]{64}$/.test(trial.binding) || !/^[a-f0-9]{64}$/.test(trial.scopeBinding)) return false;
  // Trial permission is already stored in plan.config. Keep the persisted
  // limits contract unchanged; the checkbox is a preview-only input.
  if (Object.hasOwn(trial.limits, 'learningTrials')) return false;
  try { validateExplorerOverrides(trial.limits); } catch { return false; }
  if (ACTIVE.has(trial.status) && (!trial.plan?.schedule || typeof trial.plan.config?.learningTrials !== 'boolean' || trial.plan.userTrial?.id !== trial.id
    || !Number.isFinite(trial.plan.schedule.reductionEnd))) return false;
  if (trial.status === 'running' && typeof trial.cycleId !== 'string') return false;
  return true;
}
export function validateHeatingTrialState(trial) {
  if (trial != null && !validTrial(trial)) throw new Error('Unsupported heating trial state; start a fresh development database.');
}
function object(input, keys) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !keys.includes(key)))
    throw failure('Unsupported heating explorer request.', 400);
}

/** One bounded worker per installation; hypothetical work never receives a store or actuator. */
export class HeatingExplorerWorker {
  constructor() { this.active = null; this.queue = []; this.closed = false; }
  run(input, overrides) {
    if (this.closed) return Promise.reject(failure('The heating explorer is shutting down.', 503));
    if (this.queue.length >= 2) return Promise.reject(failure('The heating explorer is busy. Retry shortly.', 429));
    return new Promise((resolve, reject) => { this.queue.push({ input, overrides, resolve, reject }); this.next(); });
  }
  next() {
    if (this.active || this.closed || !this.queue.length) return;
    const job = this.queue.shift();
    const worker = new Worker(new URL('../control/heating-explorer-worker.js', import.meta.url), {
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    let done = false;
    const finish = (error, result) => {
      if (done) return;
      done = true; clearTimeout(timer); this.active = null;
      void worker.terminate();
      if (error) job.reject(error); else job.resolve(result);
      this.next();
    };
    const timer = setTimeout(() => finish(failure('The heating comparison timed out. Try fewer changes.', 503)), 30_000);
    this.active = { worker, finish };
    worker.once('error', () => finish(failure('The heating comparison could not finish.', 503)));
    worker.once('exit', code => { if (!done) finish(failure(`The heating comparison stopped (${code}).`, 503)); });
    worker.once('message', message => message.error ? finish(failure(message.error.message ?? message.error, 400)) : finish(null, message.result));
    worker.postMessage({ id: 1, input: job.input, overrides: job.overrides, options: { includePlan: true } });
  }
  async close() {
    this.closed = true;
    for (const job of this.queue.splice(0)) job.reject(failure('The heating explorer is shutting down.', 503));
    const active = this.active;
    active?.finish(failure('The heating explorer is shutting down.', 503));
    if (active) await active.worker.terminate();
  }
}

/** Explicit one-cycle intent is separate from configured defaults and physical restoration. */
export class HeatingExplorer {
  constructor(engine, { worker = new HeatingExplorerWorker(), records = new CycleRecordReader(engine.store) } = {}) {
    this.engine = engine; this.worker = worker; this.records = records; this.snapshots = new Map(); this.previews = new Map();
    this.key = `heating-explorer:trial:${engine.config.input}`;
    const trial = this.trial();
    validateHeatingTrialState(trial);
    // Approval owns the original opportunity, not the application process.
    // Native reconciliation and current authority still gate every command.

  }
  trial() { return this.engine.store.getState(this.key); }
  publicTrial() {
    const trial = this.trial();
    if (!trial) return null;
    const { binding, scopeBinding, plan, version, ...visible } = trial;
    // The cycle owns its outcome. Approval may end before the cycle's recovery
    // does, and corrections or history exclusions may revise its assessment.
    const cycle = typeof trial.cycleId === 'string'
      ? this.engine.store.cycleOutcome({ id: trial.cycleId, input: this.engine.config.input }) : null;
    return { ...visible, learningTrials: typeof plan?.config?.learningTrials === 'boolean' ? plan.config.learningTrials : null,
      cycleStatus: cycle?.status ?? null, cycleEndReason: cycle?.incompleteReason ?? null, outcome: cycle?.assessment ?? null };
  }
  binding() {
    const e = this.engine, checkpoint = e.checkpoint, native = e.h66Status?.();
    const rooms = e.control.indoorSensorWeights
      ? new Set(Object.entries(e.control.indoorSensorWeights).filter(([, weight]) => weight > 0).map(([signal]) => signal))
      : ROOM_REVIEW_SIGNALS;
    return digest({ configuration: e.config, settings: e.settings, target: e.automationTarget('home'),
      model: checkpoint?.model,
      measurementEpochAt: checkpoint?.measurementEpochAt ?? null, sensorEpochs: checkpoint?.sensorEpochs ?? {},
      fireplaceRevision: checkpoint?.fireplaceRevision ?? 0, sensorRevision: checkpoint?.sensorRevision ?? 0,
      rebuild: e.store.getState(`fireplace:rebuild:${e.config.input}`)?.status,
      market: e.store.getState('provider:market'), weather: e.store.getState('provider:weather'),
      observations: Object.fromEntries(Object.entries(e.latest ?? {}).filter(([signal]) =>
        rooms.has(signal) || NATIVE_REVIEW_SIGNALS.has(signal))
        .map(([signal, row]) => [signal, { value: row.value, quality: row.quality, source: row.source, device: row.device }])),
      native: native ? { available: native.available, connected: native.connected, controlsReady: native.controlsReady,
        phase: native.phase, externalChangeRevision: native.externalChangeRevision,
        controls: native.controls, readings: Object.fromEntries(Object.entries(native.readings ?? {})
          .filter(([key]) => !H66_REGISTERS[key] || NATIVE_REVIEW_SIGNALS.has(H66_REGISTERS[key].signal)).map(([key, row]) =>
          [key, { value: row.value, available: row.available }])) } : null,
      nativeRevision: native?.externalChangeRevision ?? this.input?.equipment?.externalChangeRevision ?? 0 });
  }
  capture(input, decision, blockedReason = null) {
    const cycle = this.engine.cycles.active();
    // The evidence recorded up to this capture, read only when a plan is viewed.
    this.recordedCycle = cycle ? { id: cycle.id, count: cycle.observationCount, fireplaceEvents: this.engine.cycles.events(cycle) } : null;
    this.input = { ...input, checkpoint: { model: input.checkpoint?.model, baselineC: input.checkpoint?.baselineC,
      health: input.checkpoint?.health }, currentPlan: decision.plan, currentDecision: { action: decision.action,
      phase: decision.phase, reasons: decision.reasons }, blockedReason };
  }
  availableReason({ replacePending = false } = {}) {
    const e = this.engine;
    if (!e.canControl() || e.suspended || e.config.input === 'offline') return 'The master computer is required to approve a cycle.';
    if (e.cycles.active()) return 'Wait for the current cycle and recovery to finish.';
    const trial = this.trial();
    if (ACTIVE.has(trial?.status) && !(replacePending && trial.status === 'pending'))
      return 'An approved cycle is already running. Wait for its recovery before selecting another.';
    if (e.dispatchPending || e.heatingTestBusy || e.automationChangePending) return 'Wait for the current heating operation to finish.';
    if (this.input?.blockedReason && this.input.blockedReason !== 'heating-paused') return `Automatic heating is held. ${heatingReasonText(this.input.blockedReason)}`;
    const executor = e.executor.status();
    if (executor.restorationPending || executor.manualRequested || executor.manualPause)
      return 'Finish manual heating and pending restoration before approving a cycle.';
    return null;
  }
  snapshot() {
    const now = this.engine.clock();
    if (!this.input || !Number.isFinite(this.input.now) || now - this.input.now > INPUT_MAX_AGE_MS || this.input.now > now)
      throw Object.assign(failure('Waiting for a fresh heating planning snapshot.', 503), { code: 'heating_snapshot_unavailable' });
    for (const [id, value] of this.snapshots) if (value.expiresAt <= now) this.snapshots.delete(id);
    for (const [id, value] of this.previews) if (value.expiresAt <= now) this.previews.delete(id);
    while (this.snapshots.size >= 8) this.snapshots.delete(this.snapshots.keys().next().value);
    const trial = this.trial();
    const id = randomUUID(), value = { id, input: structuredClone(this.input), recordedCycle: this.recordedCycle, binding: this.binding(),
      approvalId: ACTIVE.has(trial?.status) ? trial.id : null,
      expiresAt: Math.min(now + PREVIEW_MS, this.input.now + PREVIEW_MS), cache: new Map() };
    this.snapshots.set(id, value); return value;
  }
  async view() { return this.calculate(this.snapshot(), {}, false); }
  async simulate(payload) {
    object(payload, ['snapshotId', 'limits']);
    if (typeof payload.snapshotId !== 'string') throw failure('A snapshotId is required.', 400);
    const snapshot = this.snapshots.get(payload.snapshotId);
    if (!snapshot || snapshot.expiresAt <= this.engine.clock()) throw failure('This snapshot expired. Refresh conditions before comparing again.', 410);
    const limits = Object.hasOwn(payload, 'limits') ? payload.limits : {};
    validateExplorerOverrides(limits);
    return this.calculate(snapshot, limits, true);
  }
  async calculate(snapshot, limits, preview) {
    const normalized = explorerOverrideChanges(snapshot.input, limits);
    const key = JSON.stringify(normalized);
    let task = snapshot.cache.get(key);
    if (!task) {
      if (snapshot.cache.size >= 8) snapshot.cache.delete(snapshot.cache.keys().next().value);
      task = this.records.read(snapshot.recordedCycle)
        .then(cycleRecord => this.worker.run({ ...snapshot.input, cycleRecord }, normalized));
      snapshot.cache.set(key, task);
      task.catch(() => { if (snapshot.cache.get(key) === task) snapshot.cache.delete(key); });
    }
    const result = await task;
    const { executablePlan, ...visible } = result;
    const scope = this.approvalScope(executablePlan);
    const trial = this.trial(), approvalId = ACTIVE.has(trial?.status) ? trial.id : null;
    const sourceChanged = snapshot.binding !== this.binding(), approvalChanged = snapshot.approvalId !== approvalId;
    const expired = snapshot.expiresAt <= this.engine.clock();
    const reason = this.availableReason({ replacePending: true })
      ?? (approvalChanged ? 'The approved cycle changed. Refresh conditions and compare again.' : null)
      ?? (sourceChanged ? 'Configuration or source evidence changed. Refresh conditions.' : null)
      ?? (!preview ? 'Compare a scenario before applying it.' : null)
      ?? (!executablePlan ? 'This comparison has no executable cycle within current safety and evidence limits.' : null)
      ?? scope.reason
      ?? (expired ? 'This preview expired. Refresh conditions.' : null);
    const previewId = preview ? randomUUID() : null;
    if (preview) {
      while (this.previews.size >= 16) this.previews.delete(this.previews.keys().next().value);
      this.previews.set(previewId, { snapshot, plan: executablePlan, limits: normalized, approvalId,
        expiresAt: snapshot.expiresAt, allowed: !reason });
    }
    return { ...visible, snapshotId: snapshot.id, expiresAt: snapshot.expiresAt, previewId,
      application: { allowed: !reason, reason, replacesApprovalId: trial?.status === 'pending' ? trial.id : null,
        needsRefresh: sourceChanged || approvalChanged || expired,
        latestStartAt: scope.latestStartAt, expiresAt: scope.expiresAt }, activeTrial: this.publicTrial() };
  }
  approvalScope(plan) {
    if (!plan?.schedule) return { reason: null, latestStartAt: null, expiresAt: null };
    const now = this.engine.clock(), firstActionAt = Math.min(plan.schedule.preheatStart, plan.schedule.reductionStart);
    return { latestStartAt: plan.schedule.reductionEnd - 1,
      expiresAt: plan.schedule.reductionEnd + this.engine.control.recoveryTimeoutHours * 3_600_000,
      reason: firstActionAt < now - INPUT_MAX_AGE_MS
        ? 'The proposed start is outside the approval window. Refresh conditions.' : null };
  }
  apply(payload) {
    object(payload, ['previewId']);
    const preview = this.previews.get(payload.previewId);
    const now = this.engine.clock();
    if (!preview || preview.expiresAt <= now) throw failure('This preview expired. Refresh conditions and compare before approving.', 410);
    if (preview.snapshot.binding !== this.binding()) throw failure('Configuration or source evidence changed. Refresh conditions.');
    const previous = this.trial(), approvalId = ACTIVE.has(previous?.status) ? previous.id : null;
    if (preview.approvalId !== approvalId) throw failure('The approved cycle changed. Refresh conditions and compare again.');
    const unavailable = this.availableReason({ replacePending: true });
    if (unavailable) throw failure(unavailable);
    if (!preview.allowed || !preview.plan) throw failure('This scenario cannot be applied within current safety and evidence limits.');
    if (!this.input || now - this.input.now > INPUT_MAX_AGE_MS) throw failure('A fresh controller snapshot is required.');
    const { reason, latestStartAt, expiresAt } = this.approvalScope(preview.plan);
    if (reason) throw failure(reason);
    const id = randomUUID();
    const persistedLimits = { ...preview.limits };
    delete persistedLimits.learningTrials;
    const context = { id, approvedAt: now, latestStartAt, expiresAt, limits: persistedLimits,
      snapshotAt: preview.snapshot.input.now, basis: 'admin-approved-one-cycle-scenario' };
    const reviewed = applyExplorerOverrides(preview.snapshot.input, preview.limits);
    const permission = reviewed.config.learningTrials;
    if (typeof permission !== 'boolean') throw failure('Captured learning trial permission is unavailable. Refresh conditions.');
    const plan = structuredClone({ ...preview.plan, config: { ...preview.plan.config, ...reviewed.config }, userTrial: context });
    const trial = { version: 1, ...context, status: 'pending', binding: preview.snapshot.binding,
      scopeBinding: this.scopeBinding(), plan };
    this.engine.store.transaction(() => {
      if (approvalId) this.finish('cancelled', 'Replaced by a newly approved cycle.');
      this.engine.store.setState(this.key, trial);
      this.engine.store.setState(`pending-plan:${this.engine.config.input}`, plan);
      this.engine.store.event('heating-scenario-approved', context, now);
      this.engine.store.afterCommit(() => {
        this.engine.pendingPlan = plan;
        // Publish accepted intent without inventing a new observation clock or
        // claiming that the scheduled treatment has already been dispatched.
        const selected = applyExplorerOverrides(this.input, preview.limits);
        const comfort = { ...this.input.settings.comfort, targetC: plan.targetC };
        this.capture({ ...this.input, settings: { ...this.input.settings, comfort },
          normalReferenceSource: this.input.normalReferenceSource === 'configured' ? 'configured' : 'retained',
          currentSettings: { ...selected.settings, comfort: { ...selected.settings.comfort, targetC: plan.targetC } },
          currentConfig: selected.config },
        { plan, action: 'normal', phase: 'normal', reasons: ['accepted-cycle-scheduled'] });
        this.previews.clear();
        this.engine.requestUpdate?.();
      });
    });
    return { activeTrial: this.publicTrial() };
  }
  finish(status, reason, additions = {}) {
    const trial = this.trial();
    if (!trial || !ACTIVE.has(trial.status)) return;
    const now = this.engine.clock();
    const next = { ...trial, status, reason, endedAt: now, ...additions };
    delete next.plan;
    this.engine.store.transaction(() => {
      this.engine.store.setState(this.key, next);
      this.engine.store.event(`heating-scenario-${status}`, { id: trial.id, reason, cycleId: trial.cycleId ?? null }, now);
      if (this.engine.pendingPlan?.userTrial?.id === trial.id) this.engine.store.setState(`pending-plan:${this.engine.config.input}`, null);
      this.engine.store.afterCommit(() => {
        if (this.engine.pendingPlan?.userTrial?.id === trial.id) this.engine.pendingPlan = null;
        this.engine.heatingPlanning?.invalidate();
        if (!this.engine.cycles.active() && this.input?.currentPlan?.userTrial?.id === trial.id)
          this.capture({ ...this.input, currentConfig: this.input.config, currentSettings: this.input.settings },
            { plan: null, action: 'normal', phase: 'normal', reasons: ['admin-cancelled-scenario'] });
        this.previews.clear();
      });
    });
  }
  cancel(payload) {
    object(payload, ['approvalId']);
    if (typeof payload.approvalId !== 'string') throw failure('The approval to cancel is required.', 400);
    const trial = this.trial();
    if (!trial || payload.approvalId !== trial.id) throw failure('The approved cycle changed. Refresh conditions before cancelling.');
    if (trial && ACTIVE.has(trial.status)) {
      if (this.engine.cycles.active()?.plan.userTrial?.id === trial.id) this.engine.cycles.shorten(this.engine.clock(), 'admin-cancelled-scenario');
      this.finish('cancelled', 'Cancelled by admin; ordinary restoration and recovery remain active.');
      this.engine.store.afterCommit(() => this.engine.requestUpdate?.());
    }
    return { activeTrial: this.publicTrial() };
  }
  reconcile(now) {
    const trial = this.trial();
    if (!trial || !ACTIVE.has(trial.status)) return null;
    const active = this.engine.cycles.active();
    if (trial.status === 'running' && active?.id !== trial.cycleId) {
      const cycle = this.engine.store.cycleOutcome({ id: trial.cycleId, input: this.engine.config.input });
      this.finish(cycle?.status === 'completed' ? 'completed' : 'interrupted', cycle?.incompleteReason ?? 'Cycle and recovery ended.');
      return null;
    }
    const reason = now >= trial.expiresAt ? 'The approved cycle expired.'
      : trial.status === 'pending' && now > trial.latestStartAt ? 'The approved start window expired.' : null;
    if (reason) {
      if (active?.plan.userTrial?.id === trial.id) this.engine.cycles.shorten(now, 'scenario-scope-ended');
      this.finish(reason.includes('expired') ? 'expired' : 'interrupted', reason); return null;
    }
    if (trial.status === 'pending' && !this.engine.pendingPlan && !active && !this.engine.dispatchPending)
      this.engine.pendingPlan = structuredClone(trial.plan);
    return trial;
  }
  scopeBinding() {
    const e = this.engine;
    return digest({ target: e.automationTarget('home'), input: e.config.input });
  }
  retains(plan) {
    const trial=this.trial(),now=this.engine.clock();
    return Boolean(plan?.userTrial?.id && trial?.id===plan.userTrial.id && ACTIVE.has(trial.status)
      && plan.schedule && trial.plan?.schedule
      && digest(plan.schedule)===digest(trial.plan?.schedule)
      && digest(plan.userTrial)===digest(trial.plan?.userTrial)
      && plan.trial===trial.plan.trial
      && plan.config?.learningTrials===trial.plan.config.learningTrials
      && plan.config?.maxTrialCostCents===trial.plan.config.maxTrialCostCents
      && now<trial.expiresAt && (trial.status==='running'||now<=trial.latestStartAt));
  }
  authorizes(plan) {
    return this.retains(plan) && this.engine.canControl() && !this.engine.suspended && this.engine.config.input!=='offline'
      && this.scopeBinding()===this.trial().scopeBinding;
  }
  started(cycle) {
    if (!cycle.plan.userTrial) return;
    // A native acknowledgement may arrive after the last controller tick. It
    // records physical exposure, but cannot renew expired or revoked consent.
    const trial = this.reconcile(this.engine.clock());
    if (trial?.status !== 'pending' || cycle.plan.userTrial.id !== trial.id) {
      if (!(cycle.executionSchedule?.reductionEnd <= this.engine.clock()))
        this.engine.cycles.shorten(this.engine.clock(), 'scenario-approval-ended-before-confirmation');
      return;
    }
    this.engine.store.setState(this.key, { ...trial, status: 'running', cycleId: cycle.id, startedAt: cycle.startedAt });
  }
  reject(reason) { this.finish('rejected', reason); }
  async close() { await Promise.all([this.worker.close(), this.records.close()]); }
}
