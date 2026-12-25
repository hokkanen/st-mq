import { randomUUID } from 'node:crypto';
import { HEATING_COMMANDS } from '../control/mqtt.js';
import { validateExecutorState } from '../domain/heating-control-state.js';
import { planRecoveryStart, RECOVERY_START_POLICY } from '../domain/recovery-start.js';
import { createWriteScope } from '../storage/write-scope.js';

const REFRESH_MS = 600_000;
/** When a timed DHW hold follows a recovery hold, the native lease outlasts the hold
 * by this much. The controller update after the deadline then releases AUX and keeps
 * the reduced DHW pair; restoring the native DHW start even briefly would begin
 * heating the tank. A stopped controller still restores everything this much later. */
const DHW_HOLD_HANDOVER_MS = 150_000;
const copy = value => structuredClone(value);
const time = value => typeof value === 'number' ? value : Date.parse(value);
const failure = (code, message) => Object.assign(new Error(message), { code });

// The tariff relay and H66 are separate transports. Broker acknowledgements
// prove delivery to MQTT, not physical relay or compressor operation.
export class Executor {
  constructor({ input, store, plant, commandTransport = null, h66 = null, floorOverride = null, validateAutomaticPreheat = () => {}, config = {}, clock = Date.now, monotonicClock = () => performance.now(), deliveryBoundMs = 10_000, closeWriteTimeoutMs = 5000 }) {
    if (!Number.isFinite(deliveryBoundMs) || deliveryBoundMs <= 0) throw new Error('A positive command delivery bound is required');
    Object.assign(this, { input, store, plant, commandTransport, h66, floorOverride, clock, monotonicClock, deliveryBoundMs });
    this.validateAutomaticPreheat = validateAutomaticPreheat;
    this.writes = createWriteScope({ runWrite: (operation, options) => store.runWrite(operation, options), closeTimeoutMs: closeWriteTimeoutMs });
    this.elapsedDeadlines = new Map();
    const minutes = config.dhwrPulseMinutes ?? 10;
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 60) throw new Error('Hot-water circulation duration must be 1–60 minutes');
    this.pulseMs = minutes * 60_000;
    this.preheatRoomBoostC = config.preheatRoomBoostC ?? 5;
    this.recoveryHoldMinutes = config.recoveryHoldMinutes ?? 60;
    this.recoveryCompressorOnly = config.recoveryCompressorOnly ?? true;
    this.nativeStart = { hysteresisC: config.compressorHysteresisC ?? null, auxHysteresisC: config.auxHysteresisC ?? null };
    this.key = input === 'simulated' ? 'executor:simulated' : 'executor:home';
    // Read failures must not turn durable OFF/restore obligations into absence.
    const saved = store.getState(this.key);
    validateExecutorState(saved);
    this.state = saved != null ? copy(saved) : { version: 2, targetBindings: {}, phase: 'normal',
      pulseUntil: 0, expiresAt: null, legacyOutstanding: false, requested: null, acknowledgedAt: null, lastResult: null };
    this.restartManualPause = Boolean(this.state.manualPause?.id && this.state.manualRequested?.phase === 'reduction'
      && this.state.manualRequested.confirmed && (this.state.manualPause.expiresAt === null || this.state.manualPause.expiresAt > clock()));
    this.restartRestore = !this.restartManualPause && Boolean(this.state.legacyOutstanding || this.state.dhwrOutstanding || this.state.manualPause || this.state.manualTemporary || this.state.manualBaseline);
    this.manualRestorePending = false;
    this.dhwrRecoveryPending = false;
    this.pending = null; this.timer = null; this.closed = false; this.closing = false;
    this.durableState = saved == null ? null : copy(saved);
    this.dhwrDeadlineTimer = null; this.expiryDhwr = null;
  }
  persist() {
    this.remaining('temporary', this.state.manualTemporary?.expiresAt);
    this.remaining('pause', this.state.manualPause?.expiresAt);
    this.remaining('manual-preheat', this.state.manualRequested?.phase === 'preheat' ? this.state.manualRequested.expiresAt : undefined);
    this.remaining('dhwr', this.state.dhwrOutstanding ? this.state.pulseUntil : undefined);
    this.remaining('tariff', this.state.legacyOutstanding ? time(this.state.expiresAt) : undefined);
    this.commitState(copy(this.state));
  }
  commitState(saved, onCommit = () => {}) {
    validateExecutorState(saved);
    this.store.setState(this.key, saved);
    const committed = () => { this.durableState = saved; onCommit(); this.armDhwrDeadline(); };
    if (this.store.afterCommit) this.store.afterCommit(committed); else committed();
  }
  persistAsync(event = null) {
    return this.writes.run(() => { this.persist(); if (event) this.store.event(event.type, event.detail, event.at); }, { priority: 'control' });
  }
  armDhwrDeadline() {
    clearTimeout(this.dhwrDeadlineTimer);
    const durable = this.durableState, binding = durable?.targetBindings?.dhwr;
    if (this.closed || !durable?.dhwrOutstanding || !binding
      || this.state.targetBindings.dhwr?.generation !== binding.generation) return;
    // A confirmed delivery can shorten the conservative pre-delivery bound.
    // An uncommitted extension cannot postpone the already committed OFF duty.
    const end = Math.min(durable.pulseUntil, this.state.pulseUntil || Infinity);
    const remaining = this.remaining('dhwr', end);
    const check = () => {
      if (this.closed) return;
      // The normal executor owns ordinary expiry, including failed saves. This
      // independent path handles a save that is still waiting for the writer.
      if (!this.pending || !(this.store.writeQueueStatus?.().pending > 0)) {
        // Ordinary expiry can discover contention after this timer runs.
        if (this.store.writeQueueStatus) {
          this.dhwrDeadlineTimer = setTimeout(check, 100);
          this.dhwrDeadlineTimer.unref?.();
        }
        return;
      }
      if (!this.expired('dhwr', end)) { this.armDhwrDeadline(); return; }
      if (this.durableState?.targetBindings?.dhwr?.generation !== binding.generation
        || !this.durableState.dhwrOutstanding || this.state.targetBindings.dhwr?.generation !== binding.generation) return;
      this.dhwrRecoveryPending = true;
      void this.dispatchDhwrOff(binding, end).promise.catch(() => {
        if (!this.closed) {
          this.dhwrDeadlineTimer = setTimeout(() => this.armDhwrDeadline(), 1000);
          this.dhwrDeadlineTimer.unref?.();
        }
      });
    };
    this.dhwrDeadlineTimer = setTimeout(check, Math.min(2_147_483_647, Math.max(1, remaining)));
    this.dhwrDeadlineTimer.unref?.();
  }
  dispatchDhwrOff(binding, end) {
    const previous = this.expiryDhwr;
    if (previous?.generation === binding.generation && end <= previous.end) return previous;
    const duty = { generation: binding.generation, end, result: null, completedAt: null, promise: null };
    this.expiryDhwr = duty;
    duty.promise = (async () => {
      // Only the original committed duty can survive bookkeeping failure.
      // Transport checks still own current authority, identity and readiness.
      const result = await this.commandTransport.publishDhwr(false, { expectedTarget: binding.identity });
      if (result?.sent !== true) throw failure('EXECUTOR_UNCONFIRMED', 'Stopping hot-water circulation is unconfirmed.');
      duty.result = result; duty.completedAt = this.clock();
      return result;
    })();
    void duty.promise.catch(() => { if (this.expiryDhwr === duty) this.expiryDhwr = null; });
    return duty;
  }
  target(kind, { acquire = false } = {}) {
    const identity = this.commandTransport?.targetIdentity?.[kind];
    const saved = this.state.targetBindings[kind];
    if (typeof identity !== 'string' || !/^[a-f0-9]{64}$/.test(identity) || saved && saved.identity !== identity)
      throw failure('EXECUTOR_TARGET_CHANGED', 'The original heating target is unavailable or changed; its restoration obligation remains pending.');
    if (!saved && acquire) this.state.targetBindings[kind] = { identity, generation: randomUUID() };
    return identity;
  }
  remaining(name, wallEnd) {
    if (!Number.isFinite(wallEnd)) { this.elapsedDeadlines.delete(name); return Infinity; }
    let saved = this.elapsedDeadlines.get(name);
    if (saved?.wallEnd !== wallEnd) {
      saved = { wallEnd, end: this.monotonicClock() + Math.max(0, wallEnd - this.clock()) };
      this.elapsedDeadlines.set(name, saved);
    }
    return Math.min(wallEnd - this.clock(), saved.end - this.monotonicClock());
  }
  expired(name, wallEnd) { return this.remaining(name, wallEnd) <= 0; }
  status() { return { ...copy(this.state), restartManualPause: this.restartManualPause, manualPreheatReport: this.state.manualPreheatReport?.expiresAt > this.clock() ? copy(this.state.manualPreheatReport) : null, busy: Boolean(this.pending), restorationPending: this.restartRestore || this.dhwrRecoveryPending }; }
  recoveryStartAvailable(readiness) {
    return readiness?.controlsReady === true && readiness.writesEnabled === true
      && Number.isFinite(this.nativeStart.hysteresisC) && Number.isFinite(this.nativeStart.auxHysteresisC);
  }
  /** One immediate start per recovery: ROOM is raised only while the native
   * hysteresis would otherwise delay the compressor, and returns as soon as
   * the compressor runs for space heating or the bounded hold ends. */
  async recoveryStartRequest(owner, readiness, holdUntil) {
    const start = this.state.recoveryStart, now = this.clock();
    if (!start || start.owner !== owner || start.status === 'ended') return null;
    const reading = index => readiness.readings?.[index]?.available === true ? readiness.readings[index].value : null;
    if (start.status === 'active') {
      const compressor = readiness.compressorState;
      const heating = compressor?.value === 1 && compressor.since >= start.startedAt && reading('1A07') === 0;
      if (heating || now >= start.until) {
        await this.endRecoveryStart(owner, heating ? 'compressor-started' : 'time-limit');
        return null;
      }
      return { request: { roomBoostC: start.roomBoostC, expiresAt: start.expiresAt } };
    }
    if (now >= (this.state.recoveryStartedAt ?? now) + RECOVERY_START_POLICY.windowMs) {
      await this.endRecoveryStart(owner, 'window-elapsed');
      return null;
    }
    const binary = value => value === 1 ? true : value === 0 ? false : null;
    const plan = readiness.normalRoomReady !== true ? { action: 'wait', reason: 'normal-room-unconfirmed' }
      : planRecoveryStart({ roomC: reading('0203'), setpointC: reading('0107'), supplyC: reading('0002'),
        compressorOn: binary(reading('1A01')), dhwActive: binary(reading('1A07')),
        hysteresisC: this.nativeStart.hysteresisC, auxHysteresisC: this.nativeStart.auxHysteresisC });
    if (plan.action === 'skip') { await this.endRecoveryStart(owner, plan.reason, plan.gapC); return null; }
    if (plan.action === 'wait') {
      if (start.reason !== plan.reason) { start.reason = plan.reason; await this.persistAsync(); }
      return null;
    }
    const expiresAt = Math.min(now + RECOVERY_START_POLICY.holdMs + RECOVERY_START_POLICY.expiryGraceMs, holdUntil);
    if (expiresAt <= now) { await this.endRecoveryStart(owner, 'recovery-hold-ended'); return null; }
    return { plan, at: now, request: { roomBoostC: plan.roomBoostC, expiresAt } };
  }
  async recordRecoveryStart(owner, { plan, at, request }, result, holdUntil) {
    const start = this.state.recoveryStart;
    if (start?.owner !== owner || start.status !== 'pending') return;
    if (result?.applied) {
      Object.assign(start, { status: 'active', reason: null, startedAt: at, until: Math.min(at + RECOVERY_START_POLICY.holdMs, holdUntil),
        expiresAt: request.expiresAt, roomBoostC: result.roomBoostC, gapC: plan.gapC });
      await this.persistAsync({ type: 'heating-recovery-start', at, detail: { owner, outcome: 'started',
        roomBoostC: result.roomBoostC, roomSettingC: result.roomSettingC, gapC: plan.gapC, expectedGapC: plan.expectedGapC } });
    } else if (result?.reason === 'command-failed') await this.endRecoveryStart(owner, 'command-failed');
    else if (result?.reason && start.reason !== result.reason) { start.reason = result.reason; await this.persistAsync(); }
  }
  async endRecoveryStart(owner, reason, gapC = null) {
    const start = this.state.recoveryStart;
    if (start?.owner !== owner || start.status === 'ended') return;
    const wasActive = start.status === 'active', now = this.clock();
    Object.assign(start, { status: 'ended', reason, endedAt: now, ...(Number.isFinite(gapC) ? { gapC } : {}) });
    await this.persistAsync({ type: 'heating-recovery-start', at: now, detail: { owner, outcome: wasActive ? 'ended' : 'not-started', reason,
      ...(wasActive ? { roomBoostC: start.roomBoostC, startedAt: start.startedAt } : {}),
      ...(Number.isFinite(start.gapC) ? { gapC: start.gapC } : {}) } });
  }
  requireActivation() {
    if (this.closed || this.closing) throw failure('EXECUTOR_CLOSED', 'Heating control is closing.');
    if (this.cycleAuthorization && !this.cycleAuthorization())
      throw failure('EXECUTOR_CYCLE_AUTHORITY', 'The approved cycle is no longer authorized.');
  }
  execute(decision, { automationEnabled = false, now = this.clock(), manualTest = false, pause = null, authorizeCycle = null }) {
    this.requireActivation();
    if (typeof automationEnabled !== 'boolean') throw new Error('Invalid heating automation permission');
    if (manualTest) {
      if (!['mqtt', 'providers'].includes(this.input) || !this.commandTransport) throw new Error('Manual heating override needs live input and a configured MQTT broker.');
      this.validateCommands(decision.commands);
      return this.exclusive(() => this.manual(decision.commands, now, pause, decision));
    }
    if (authorizeCycle !== null && typeof authorizeCycle !== 'function') throw new Error('Invalid heating cycle permission');
    if (authorizeCycle ? !authorizeCycle() : !automationEnabled) return { status: 'paused', sent: false, actual: null };
    if (this.input === 'simulated') {
      this.plant.state.phase = decision.phase ?? decision.action;
      this.plant.state.roomBoostC = decision.roomBoostC ?? 0;
      this.plant.state.recoveryCompressorOnly = decision.recoveryCompressorOnly === true;
      this.plant.state.recoveryHoldActive = decision.recoveryHoldActive === true;
      return this.sendCommands(decision.commands, { now });
    }
    if (!['mqtt', 'providers'].includes(this.input) || !this.commandTransport)
      throw failure('EXECUTOR_UNAVAILABLE', 'Automatic heating requires live input and a configured heating-command transport.');
    this.validateCommands(decision.commands);
    return this.exclusive(async () => {
      this.cycleAuthorization=authorizeCycle;
      try { this.requireActivation();return await this.executePhysical(decision, now); }
      finally { this.cycleAuthorization=null; }
    });
  }
  validateCommands(commands) {
    if (!Array.isArray(commands) || !commands.length || commands.some(command => !HEATING_COMMANDS.includes(command))) throw new Error('Invalid heating command');
  }
  async exclusive(operation) {
    if (this.closed) throw failure('EXECUTOR_CLOSED', 'Heating control is closed.');
    if (this.pending) throw failure('EXECUTOR_BUSY', 'A heating transition or test is already in progress.');
    // Shutdown must wait for failure bookkeeping and finalization as well as
    // the command body; otherwise it can race the still-owned control lane.
    const promise = Promise.resolve().then(async () => {
      try { return await operation(); }
      catch (error) {
        this.state.lastResult = { status: 'failed', code: error.code ?? 'EXECUTOR_UNCONFIRMED', at: this.clock(), actual: null };
        this.restartRestore = Boolean(this.state.legacyOutstanding || this.state.dhwrOutstanding || this.state.manualBaseline);
        this.manualRestorePending = false;
        await this.persistAsync(); throw error;
      } finally { this.pending = null; this.armExpiry(); }
    });
    this.pending = promise;
    return await promise;
  }
  armExpiry() {
    clearTimeout(this.timer);
    const ends = [this.state.legacyOutstanding && !this.state.manualBaseline ? this.remaining('tariff', time(this.state.expiresAt)) : NaN,
      this.remaining('pause', this.state.manualPause?.expiresAt),
      this.remaining('temporary', this.state.manualTemporary?.expiresAt),
      this.state.manualRequested?.phase === 'preheat' ? this.remaining('manual-preheat', this.state.manualRequested.expiresAt) : NaN,
      this.manualRestorePending ? 1000 : NaN,
      this.state.dhwrOutstanding ? this.remaining('dhwr', this.state.pulseUntil) : NaN,
      this.restartRestore && (this.state.dhwrOutstanding || this.state.legacyOutstanding || this.state.manualBaseline)
        ? 10_000 : NaN].filter(Number.isFinite);
    const end = Math.min(...ends);
    if (!this.closed && Number.isFinite(end)) {
      // Long owner-selected pauses must not overflow Node's timer delay.
      this.timer = setTimeout(() => this.exclusive(async () => {
        const now = this.clock();
        if (this.restartRestore)
          return this.manualRestorePending ? this.restoreManualInternal({ now, reason: 'manual-expiry-retry' })
            : this.restoreInternal({ now, reason: 'expiry' });
        if (this.state.manualRequested?.phase === 'preheat' && this.expired('manual-preheat', this.state.manualRequested.expiresAt))
          return this.finishManualPreheat(now);
        if (this.expired('pause', this.state.manualPause?.expiresAt) || this.expired('temporary', this.state.manualTemporary?.expiresAt))
          return this.restoreManualInternal({ now, reason: 'manual-expiry' });
        if (!this.state.manualBaseline && this.state.legacyOutstanding && this.expired('tariff', time(this.state.expiresAt))) {
          const recovery = this.state.recoveryOnExpiry;
          const native = this.h66?.status(now);
          if (this.state.phase === 'reduction' && recovery
            && recovery.externalChangeRevision === (native?.externalChangeRevision ?? 0))
            return this.executePhysical({ phase: 'recovery', commands: ['normal'], owner: recovery.owner,
              recoveryHoldActive: true,
              recoveryCompressorOnly: recovery.compressorOnly,
              recoveryFallbackReason: !recovery.compressorOnly ? 'recovery-comfort-or-native-permission' : null,
              expiresAt: now + this.recoveryHoldMinutes * 60_000 }, now);
          return this.restoreInternal({ now, reason: 'expiry', preserveManualDhwr: true });
        }
        // Circulation ending must not cancel separately held heating parameters.
        if (this.state.dhwrOutstanding && this.expired('dhwr', this.state.pulseUntil)) await this.stopDhwr(now);
      }).catch(() => this.armExpiry()), Math.min(2_147_483_647, Math.max(1000, end)));
      this.timer.unref?.();
    }
  }
  async publish(commands, now, { manualCirculation = false, validUntil = Infinity } = {}) {
    this.validateCommands(commands);
    if (commands.includes('circulation') || commands.includes('reduction')) this.requireActivation();
    if (commands.includes('reduction') && now < this.state.pulseUntil)
      throw failure('DHWR_ACTIVE', 'Reduced heating is waiting for the hot-water circulation run to end.');
    const pulse = commands.includes('circulation');
    if (commands.includes('reduction')) this.target('tariff', { acquire: true });
    if (pulse) this.target('dhwr', { acquire: true });
    if ((pulse || commands.includes('reduction')) && this.state.dhwrOutstanding && now >= this.state.pulseUntil)
      await this.stopDhwr(now);
    if (pulse && typeof this.commandTransport.publishDhwr !== 'function')
      throw failure('DHWR_UNAVAILABLE', 'MQTT switch control is required for hot-water circulation.');
    // Lost acknowledgement/readback may still mean ON delivery. Save OFF first.
    if (pulse) {
      // Expired-run cleanup above releases the old binding; bind this new run
      // before persisting its independently restorable OFF obligation.
      this.target('dhwr', { acquire: true });
      this.state.dhwrOutstanding = true;
      this.state.dhwrRequested = { on: true, at: now };
      this.state.pulseUntil = now + this.pulseMs + this.deliveryBoundMs;
      this.state.manualDhwrUntil = manualCirculation ? this.state.pulseUntil : null;
      this.remaining('dhwr', this.state.pulseUntil);
    }
    this.state.requested = { commands: [...commands], at: now }; await this.persistAsync();
    let result, acknowledgedAt;
    try {
      if (pulse) {
        this.requireActivation();
        if (this.expired('dhwr', this.state.pulseUntil) || this.clock() >= validUntil)
          throw failure('EXECUTOR_EXPIRED', 'Circulation expired while waiting for durable intent.');
        try {
          // A new ON attempt makes any earlier OFF confirmation insufficient,
          // even when a wall-clock adjustment gives both runs the same deadline.
          this.expiryDhwr = null;
          result = await this.commandTransport.publishDhwr(true, { expectedTarget: this.target('dhwr'), validUntil: Math.min(validUntil, this.state.pulseUntil), clock: this.clock });
          acknowledgedAt = this.clock();
        }
        finally {
          this.state.pulseUntil = this.clock() + this.pulseMs;
          this.state.manualDhwrUntil = manualCirculation ? this.state.pulseUntil : null;
          this.remaining('dhwr', this.state.pulseUntil);
          this.armDhwrDeadline();
          await this.persistAsync();
        }
        if (result?.sent !== true) throw failure('EXECUTOR_UNCONFIRMED', 'The hot-water circulation switch is unconfirmed.');
      }
      const heating = commands.filter(command => command !== 'circulation');
      if (heating.length) {
        const identity = this.target('tariff', { acquire: heating.includes('reduction') });
        if (this.clock() >= validUntil) throw failure('EXECUTOR_EXPIRED', 'Heating action expired before tariff dispatch.');
        if (heating.includes('reduction')) {
          this.requireActivation();
          // The pending Reduction request invalidates older relay confirmation.
          // Capture Normal while its existing feedback still has authority.
          await this.h66?.captureTariffReduction({ identity });
        }
        this.state.tariffRequested = { mode: heating.at(-1), at: this.clock() }; await this.persistAsync();
        if (heating.includes('reduction')) this.requireActivation();
        result = await this.commandTransport.publish(heating, { validUntil, clock: this.clock, expectedTarget: identity });
        acknowledgedAt = this.clock();
        // Keep an outstanding episode bound through every durable transition.
        // Its caller releases the binding together with the restoration flag.
        if (result?.sent === true && heating.at(-1) === 'normal' && !this.state.legacyOutstanding)
          delete this.state.targetBindings.tariff;
      }
    }
    finally { await this.persistAsync(); }
    if (result?.sent !== true) throw failure('EXECUTOR_UNCONFIRMED', 'Heating-command delivery is unconfirmed.');
    this.state.acknowledgedAt = acknowledgedAt; await this.persistAsync();
    return result;
  }
  async stopDhwr(now = this.clock(), { force = false } = {}) {
    this.target('dhwr', { acquire: force });
    if (!this.state.dhwrOutstanding) {
      if (!force) return false;
      // An explicit stop can also address a pump started outside ST-MQ. Save
      // its OFF obligation before attempting delivery, just like a timed run.
      this.state.dhwrOutstanding = true; this.state.pulseUntil = now;
      await this.persistAsync();
    }
    if (typeof this.commandTransport?.publishDhwr !== 'function')
      throw failure('DHWR_UNAVAILABLE', 'Stopping hot-water circulation is pending until MQTT switch control is available.');
    this.state.dhwrRequested = { on: false, at: now };
    try { await this.persistAsync(); }
    catch (error) {
      const durable = this.durableState;
      if (this.closed || this.writes.signal.aborted || !durable?.dhwrOutstanding
        || durable.targetBindings.dhwr?.generation !== this.state.targetBindings.dhwr?.generation
        || durable.targetBindings.dhwr?.identity !== this.target('dhwr')) throw error;
      // The OFF duty is already durable. Failing to record its dispatch attempt
      // cannot require leaving that original relay ON; clearing still commits.
      this.dhwrRecoveryPending = true;
    }
    const binding = this.state.targetBindings.dhwr;
    const duty = this.dispatchDhwrOff(binding, this.state.pulseUntil);
    const result = await duty.promise;
    await this.writes.run(() => {
      if (this.state.targetBindings.dhwr?.generation !== binding.generation || this.state.pulseUntil > duty.end)
        throw failure('EXECUTOR_TARGET_CHANGED', 'The circulation obligation changed before its clearing commit.');
      const saved = copy(this.state);
      delete saved.targetBindings.dhwr;
      saved.dhwrOutstanding = false; saved.pulseUntil = 0; saved.manualDhwrUntil = null;
      saved.dhwrStoppedAt = duty.completedAt;
      // Publication follows commit. Failed COMMIT leaves both runtime and disk
      // obligated, with the original confirmation available for a later retry.
      this.commitState(saved, () => {
        this.state = copy(saved); this.elapsedDeadlines.delete('dhwr'); this.expiryDhwr = null;
        this.dhwrRecoveryPending = false;
        // OFF reconciliation releases only its own fence. A failed earlier
        // operation may also have set the general recovery flag; retain it
        // whenever another physical or manual restoration duty remains.
        if (!saved.legacyOutstanding && !saved.manualBaseline && !saved.manualPause && !saved.manualTemporary
          && !this.h66?.status(this.clock()).restorationPending && !this.floorOverride?.status(this.clock()).restorationPending) {
          this.restartRestore = false;
          this.manualRestorePending = false;
        }
      });
    }, { priority: 'control' });
    await this.writes.run(() => this.store.observation?.({ source: 'controller', device: this.input, signal: 'dhwr_request', value: 0,
      unit: 'state', sourceTime: this.state.dhwrStoppedAt, receivedAt: this.state.dhwrStoppedAt,
      quality: ['requested'], raw: { verified: false, basis: result.confirmed === true ? 'Native relay OFF confirmed; pump operation is recorded separately'
        : 'OFF delivery acknowledged; physical pump state is not observed' } }), { priority: 'control' });
    return true;
  }
  async beginManual(now, pause) {
    if (pause && (typeof pause.id !== 'string' || !pause.id || pause.expiresAt !== null
      && (!Number.isFinite(pause.expiresAt) || pause.expiresAt <= now || pause.expiresAt - now > 366 * 86_400_000)))
      throw failure('EXECUTOR_PAUSE_INVALID', 'Choose a current heating pause.');
    if (this.restartRestore || this.dhwrRecoveryPending || this.h66?.status(now).restorationPending)
      throw failure('EXECUTOR_RESTORATION_PENDING', 'Wait for the previous heating settings to be restored.');
    const currentEnd = this.state.manualPause ? this.state.manualPause.expiresAt : this.state.manualTemporary?.expiresAt;
    if (this.state.manualBaseline && (Number.isFinite(currentEnd) && currentEnd <= now
      || (this.state.manualPause?.id ?? null) !== (pause?.id ?? null))) {
      const restored = await this.restoreManualInternal({ now, reason: 'manual-owner-changed' });
      if (restored.restorationPending) throw failure('EXECUTOR_RESTORATION_PENDING', 'The previous manual selection is still being restored.');
    }
    if (!this.state.manualBaseline) {
      // A direct mode selection ends the admitted automatic episode. Its native
      // baselines must be restored before acquiring a new manual episode.
      const restored = await this.restoreInternal({ now, reason: 'manual-selection', preserveManualDhwr: true });
      if (restored.restorationPending) throw failure('EXECUTOR_RESTORATION_PENDING', 'The previous heating mode is still being restored.');
      this.state.manualBaseline = { phase: 'normal', expiresAt: null, legacyOutstanding: false, at: now };
      this.state.manualRequested = null;
      this.state.manualPause = pause ? { id: pause.id, expiresAt: pause.expiresAt } : null;
    }
    // A new explicit selection owns its own reassessment window. Reusing the
    // preceding button's deadline can expire Reduced while native writes are
    // still being confirmed. Pause and an already active Preheat keep their
    // original scope; repeated Preheat returns before entering this method.
    this.state.manualTemporary = pause ? null : { expiresAt: now + 60_000 };
    await this.persistAsync();
    return this.state.manualPause ? this.state.manualPause.expiresAt : this.state.manualTemporary.expiresAt;
  }
  async manual(commands, now, pause = null, decision = {}) {
    if (commands.every(command => command === 'circulation')) return this.publish(commands, now, { manualCirculation: true });
    const phase = decision.phase === 'preheat' ? 'preheat' : commands.at(-1) === 'reduction' ? 'reduction' : 'normal';
    if (phase === 'preheat' && this.state.manualRequested?.phase === 'preheat'
      && !this.expired('manual-preheat', this.state.manualRequested.expiresAt))
      return this.result('preheat', false, { status: 'already-active', confirmed: this.state.manualRequested.confirmed,
        requestedAt: this.state.manualRequested.at, holdUntil: this.state.manualRequested.expiresAt,
        roomBoostC: this.state.manualRequested.roomBoostC });
    if (this.state.manualRequested?.phase === 'preheat') await this.finishManualPreheat(now, 'manual-supersession');
    let end = await this.beginManual(now, pause);
    if (phase === 'preheat') {
      const status = this.floorOverride?.status(now);
      // One local circulation lease is deliberately left unrenewed. The ROOM
      // deadline is the same even if the floor cannot confirm its release.
      end = Math.floor((now + (status?.leaseSeconds ?? 900) * 1000) / 1000) * 1000;
      if (!pause) this.state.manualTemporary.expiresAt = end;
    }
    this.state.manualRequested = { phase, at: now, expiresAt: end, confirmed: false,
      floorOwner: phase === 'preheat' ? `manual:${randomUUID()}` : null,
      roomBoostC: phase === 'preheat' ? decision.roomBoostC ?? this.preheatRoomBoostC : 0 };
    this.state.expiresAt = end; await this.persistAsync();
    return this.applyManualChoice(now);
  }
  async applyManualChoice(now) {
    const choice = this.state.manualRequested;
    const { phase } = choice;
    const end = choice.expiresAt;
    const nativeOptions = { now, expiresAt: end, manual: true, pauseId: this.state.manualPause?.id ?? null };
    let native = null, floor = null;
    if (phase !== 'preheat') {
      floor = await this.floorOverride?.release({ scope: 'all', reason: 'manual-supersession', now });
      if (floor?.restorationPending) throw failure('FLOOR_PENDING', 'Floor restoration must finish before another heating mode.');
    }
    if (phase === 'reduction' && now < this.state.pulseUntil) {
      // The same service rule applies to automatic and direct Reduced requests:
      // complete a circulation pulse already promised before reducing heating.
      return this.result(this.state.phase, false, { status: 'waiting', requestedPhase: phase,
        reason: 'Waiting for the hot-water circulation run to end.', resumeAt: this.state.pulseUntil, holdUntil: end });
    }
    if (phase === 'preheat') {
      const status = this.h66?.status(this.clock());
      if (!status?.controlsReady || status.writesEnabled !== true)
        throw failure('H66_UNAVAILABLE', 'Preheat needs fresh heat-pump settings that can be changed.');
      native = await this.h66.restore({ now: this.clock(), reason: 'manual-preheat-baseline' });
      if (native.restorationPending) throw failure('H66_RESTORATION_PENDING', 'Restore native settings before preheating.');
      try {
        const validatePreheat = () => {
          this.requireActivation(); this.target('tariff');
          if (this.expired('manual-preheat', choice.expiresAt)) throw failure('EXECUTOR_EXPIRED', 'Preheat expired during preparation.');
        };
        const prepared = await this.h66.preparePreheat({ expiresAt: end,
          releaseTariff: () => this.publish(['normal'], this.clock(), { validUntil: end }),
          validate: validatePreheat });
        if (this.floorOverride?.status(this.clock()).enabled) {
          floor = await this.floorOverride.lease({ owner: choice.floorOwner, until: end, now: this.clock(), renew: false });
          if (Number.isFinite(floor?.leaseUntil)) {
            choice.expiresAt = floor.leaseUntil;
            nativeOptions.expiresAt = floor.leaseUntil;
            this.state.expiresAt = floor.leaseUntil;
            if (this.state.manualTemporary) this.state.manualTemporary.expiresAt = floor.leaseUntil;
            await this.persistAsync();
          }
        }
        native = await this.h66.setPhase({ phase, roomBoostC: choice.roomBoostC,
          normalRoomC: prepared.roomSettingC, validateActivation: validatePreheat, ...nativeOptions, now: this.clock() });
        choice.roomBoostC = native.roomBoostC ?? choice.roomBoostC;
      } catch (error) {
        // Cancel the request before recovery; a later normal report must not
        // cause maintainPause() to restart a failed Preheat selection.
        this.state.manualRequested = { ...choice, phase: 'normal', roomBoostC: 0, floorOwner: null, confirmed: false };
        await this.persistAsync();
        try { await this.restoreManualInternal({ now: this.clock(), reason: 'manual-preheat-failed' }); }
        catch { /* Durable obligations retain their existing restoration owner. */ }
        throw error;
      }
    } else if (phase === 'reduction') {
      const nativeStatus = this.h66?.status(this.clock());
      if (nativeStatus?.controlsReady && nativeStatus.writesEnabled === true)
        native = await this.h66.setPhase({ phase, ...nativeOptions, now: this.clock() });
      this.target('tariff', { acquire: true });
      this.state.legacyOutstanding = true; await this.persistAsync();
      await this.publish(['reduction'], this.clock(), { validUntil: end ?? Infinity });
    } else {
      native = this.h66 ? await this.h66.setPhase({ phase: 'normal', now: this.clock() }) : null;
      if (native?.restorationPending) throw failure('H66_RESTORATION_PENDING', 'Native settings are still being restored.');
      await this.publish(['normal'], now);
    }
    this.state.phase = phase; choice.confirmed = true;
    this.state.legacyOutstanding = phase === 'reduction';
    if (!this.state.legacyOutstanding) delete this.state.targetBindings.tariff;
    await this.persistAsync();
    return this.result(phase, true, { native, floor, holdUntil: choice.expiresAt,
      roomBoostC: choice.roomBoostC, ...(phase === 'reduction' && !native ? { nativeSettings: 'unavailable; base tariff reduction only' } : {}) });
  }
  async finishManualPreheat(now = this.clock(), reason = 'lease-ended') {
    const choice = this.state.manualRequested;
    if (choice?.phase !== 'preheat') return this.result(this.state.phase, false);
    const elapsed = this.expired('manual-preheat', choice.expiresAt);
    const floorEnabled = this.floorOverride?.status(now).enabled === true;
    // ROOM restoration starts immediately and does not wait for floor feedback.
    const results = await Promise.allSettled([
      this.h66?.restore({ now, reason: 'manual-preheat-ended' }),
      elapsed && floorEnabled && typeof this.floorOverride.finishLease === 'function'
        ? this.floorOverride.finishLease({ owner: choice.floorOwner, now })
        : this.floorOverride?.release({ scope: 'heating', now, reason }),
    ]);
    const native = results[0].status === 'fulfilled' ? results[0].value : null;
    const floor = results[1].status === 'fulfilled' ? results[1].value : null;
    const roomPending = results[0].status === 'rejected' || native?.restorationPending === true;
    const floorPending = results[1].status === 'rejected' || floor?.restorationPending === true;
    const floorOutcome = !elapsed ? 'cancelled' : !floorEnabled ? 'not-configured' : floor?.outcome ?? 'unverified';
    const message = ({ 'device-local': 'The floor timer ended on the device; all four floor outputs reported off before release was requested.',
      fallback: 'Floor outputs were still on after the end time; their release was requested.',
      unverified: 'The end of the floor timer could not be verified; release was requested.',
      'not-configured': 'Preheat ended at its timed deadline; floor override was not configured.',
      cancelled: 'Preheat ended before its end time.' })[floorOutcome];
    this.state.manualPreheatReport = { at: now, expiresAt: now + 86_400_000, leaseUntil: choice.expiresAt,
      floorOutcome, roomOutcome: roomPending ? 'pending' : 'restored',
      message: `${message} ${roomPending ? 'ROOM restoration is pending.' : 'The ROOM increase was restored.'}` };
    this.state.manualRequested = { phase: 'normal', at: now, expiresAt: this.state.manualPause?.expiresAt ?? null,
      roomBoostC: 0, confirmed: !roomPending && !floorPending };
    this.state.phase = roomPending || floorPending ? 'restoration-pending' : 'normal';
    this.state.expiresAt = null;
    if (!this.state.manualPause && !roomPending && !floorPending) this.clearManual();
    this.restartRestore = roomPending || floorPending;
    this.manualRestorePending = this.restartRestore;
    return this.result(this.state.phase, native?.changed?.length > 0, { native, floor, restorationPending: this.restartRestore });
  }
  async reconcileManualPreheat(now = this.clock()) {
    if (this.state.manualRequested?.phase !== 'preheat' || this.h66?.status(now).manualPreheat
      || this.expired('manual-preheat', this.state.manualRequested.expiresAt)) return false;
    this.state.manualRequested = { ...this.state.manualRequested, phase: 'normal', roomBoostC: 0 };
    this.state.phase = 'normal'; await this.persistAsync();
    return true;
  }
  maintainPause(now = this.clock(), pause = undefined) {
    return this.exclusive(async () => {
      if (this.restartManualPause) {
        if (!pause || pause.id !== this.state.manualPause?.id) return this.restoreInternal({ now, reason: 'pause-owner-changed' });
        if (!this.commandTransport?.targetIdentity?.tariff)
          return this.result(this.state.phase, false, { status: 'waiting', requestedPhase: 'reduction',
            reason: 'Waiting for the current heating equipment identity.' });
        this.target('tariff');
        this.restartManualPause = false;
      }
      if (pause && this.state.manualPause?.id === pause.id) {
        this.state.manualPause.expiresAt = pause.expiresAt;
        if (this.state.manualRequested && this.state.manualRequested.phase !== 'preheat') {
          this.state.manualRequested.expiresAt = pause.expiresAt;
          this.state.expiresAt = pause.expiresAt;
        }
        await this.h66?.updatePause?.({ ...pause, now });
        await this.persistAsync();
      }
      if (this.restartRestore) return this.manualRestorePending ? this.restoreManualInternal({ now, reason: 'manual-restoration-pending' })
        : this.restoreInternal({ now, reason: 'manual-restoration-pending' });
      if (this.state.manualRequested?.phase === 'preheat' && this.expired('manual-preheat', this.state.manualRequested.expiresAt))
        return this.finishManualPreheat(now);
      if (this.expired('pause', this.state.manualPause?.expiresAt) || this.expired('temporary', this.state.manualTemporary?.expiresAt))
        return this.restoreManualInternal({ now, reason: 'pause-ended' });
      if (this.state.dhwrOutstanding && this.expired('dhwr', this.state.pulseUntil)) await this.stopDhwr(now);
      await this.reconcileManualPreheat(now);
      // Never renew a manual preheat lease: its first local expiry is the test.
      if (this.state.manualRequested?.phase !== 'preheat') await this.floorOverride?.release({ scope: 'heating', reason: 'manual-preheat-ended', now });
      if (this.state.manualRequested && !this.state.manualRequested.confirmed) return this.applyManualChoice(now);
      const refresh = this.state.manualPause && this.state.manualRequested?.confirmed
        && (this.state.acknowledgedAt == null || now - this.state.acknowledgedAt >= REFRESH_MS);
      if (refresh) await this.publish([this.state.manualRequested.phase === 'reduction' ? 'reduction' : 'normal'], now);
      return this.result(this.state.phase, refresh, { status: 'manual-hold', holdUntil: this.state.manualRequested?.expiresAt ?? null,
        roomBoostC: this.state.manualRequested?.roomBoostC ?? 0 });
    });
  }
  async result(phase, sent, detail = {}) {
    const report = this.state.manualPreheatReport;
    if (report?.roomOutcome === 'pending' && detail.native && detail.native.restorationPending !== true
      && !this.h66?.status(this.clock()).obligations?.['0203']) {
      report.roomOutcome = 'restored';
      report.message = report.message.replace('ROOM restoration is pending.', 'The ROOM increase was restored.');
    }
    const result = { status: 'mqtt', sent: Boolean(sent), actual: null, phase, appliedPhase: phase,
      delivery: 'broker-acknowledged', physicalStateVerified: false,
      pulseUntil: this.state.pulseUntil, expiresAt: this.state.expiresAt, ...detail };
    this.state.lastResult = { ...result, at: this.clock() }; await this.persistAsync();
    return result;
  }
  async executePhysical(decision, now) {
    if (!Number.isFinite(now)) throw new Error('A valid execution timestamp is required');
    const phase = decision.phase ?? decision.action ?? (decision.commands.includes('reduction') ? 'reduction' : 'normal');
    if (!['normal', 'recovery', 'preheat', 'reduction'].includes(phase)) throw new Error('Invalid heating phase');
    const requestedExpiry = decision.expiresAt == null ? now + 1_800_000 : time(decision.expiresAt);
    if (!Number.isFinite(requestedExpiry) || requestedExpiry <= now || requestedExpiry - now > 48 * 3_600_000)
      throw failure('EXECUTOR_EXPIRY', 'Automatic heating actions require a future bounded expiry.');
    // Longer reviewed schedules use the existing one-day native lease and
    // renew it only while current control authority and the plan remain valid.
    const expiresAt=Math.min(requestedExpiry,now+86_400_000);
    const actionElapsedEnd = this.monotonicClock() + Math.max(0, expiresAt - Math.max(now, this.clock()));
    const actionExpired = () => this.clock() >= expiresAt || this.monotonicClock() >= actionElapsedEnd;
    if (this.restartRestore || this.h66?.status(now).restorationPending) {
      const restored = this.manualRestorePending ? await this.restoreManualInternal({ now, reason: 'manual-restoration-retry' })
        : await this.restoreInternal({ now, reason: 'restart-or-interrupted-transition' });
      if (restored.restorationPending) return restored;
    }
    if (this.state.dhwrOutstanding && now >= this.state.pulseUntil) await this.stopDhwr(now);
    if (phase !== 'preheat') {
      const floor = await this.floorOverride?.release({ scope: 'heating', reason: phase, now });
      if (floor?.restorationPending) return this.result('restoration-pending', false, { restorationPending: true, floor });
    }
    if (['preheat', 'reduction'].includes(phase) && actionExpired())
      return this.restoreInternal({ now: this.clock(), reason: 'expired-before-activation' });
    // A dated planning view must not borrow later observations. Physical
    // dispatch instead needs the current view after its preceding awaits.
    const phaseReadiness = this.h66?.status(this.clock());
    if (phase === 'recovery' && decision.recoveryHoldActive === true) {
      const refresh = this.state.phase !== phase || this.state.legacyOutstanding
        || this.state.acknowledgedAt == null || now - this.state.acknowledgedAt >= REFRESH_MS;
      if (refresh) await this.publish(['normal'], now);
      // Capture the actual tariff release once. Retries and process restarts use
      // the persisted deadline; ordinary control refreshes cannot extend it.
      if (this.state.recoveryOwner !== decision.owner || !Number.isFinite(this.state.recoveryHoldUntil)) {
        this.state.recoveryOwner = decision.owner;
        this.state.recoveryStartedAt = decision.recoveryStartedAt ?? this.clock();
        this.state.recoveryHoldUntil = decision.recoveryStartedAt != null ? decision.recoveryHoldUntil
          : this.state.recoveryStartedAt + this.recoveryHoldMinutes * 60_000;
        this.state.recoveryAuxReleasedAt = null;
        this.state.recoveryFallbackReason = null;
        const policy = typeof decision.owner === 'string' && decision.owner.length > 0 && this.recoveryStartAvailable(phaseReadiness);
        this.state.recoveryStart = typeof decision.owner === 'string' && decision.owner.length > 0
          ? { owner: decision.owner, policy, status: policy ? 'pending' : 'ended', reason: policy ? null : 'unavailable' } : null;
        await this.persistAsync();
      }
      const recoveryHoldUntil = this.state.recoveryHoldUntil;
      if (recoveryHoldUntil <= this.clock()) {
        await this.endRecoveryStart(decision.owner, 'recovery-hold-ended');
        return this.normal(this.clock(), phase,
          { recoveryHoldActive: false, recoveryHoldUntil, recoveryCompressorOnly: false }, decision.commands,
          // The hold can end while this update refreshes the relay. An older
          // decision cannot continue it.
          { dhwPriceHoldUntil: decision.dhwHoldFollows === true && this.clock() - now < DHW_HOLD_HANDOVER_MS
            && this.clock() < recoveryHoldUntil + DHW_HOLD_HANDOVER_MS ? recoveryHoldUntil + DHW_HOLD_HANDOVER_MS : null });
      }
      if (decision.recoveryCompressorOnly !== true && this.state.recoveryAuxReleasedAt == null) {
        this.state.recoveryAuxReleasedAt = this.clock();
        this.state.recoveryFallbackReason = decision.recoveryFallbackReason ?? 'native-recovery-permitted';
        await this.persistAsync();
      }
      const recoveryCompressorOnly = this.state.recoveryAuxReleasedAt == null && decision.recoveryCompressorOnly === true;
      const writable = phaseReadiness?.controlsReady && phaseReadiness.writesEnabled === true;
      const recoveryStart = writable ? await this.recoveryStartRequest(decision.owner, phaseReadiness, recoveryHoldUntil) : null;
      const native = writable
        ? await this.h66.setPhase({ phase, compressorOnly: recoveryCompressorOnly,
          holdDhwReduced: true, recoveryStart: recoveryStart?.request ?? null, now: this.clock(),
          expiresAt: recoveryHoldUntil + (decision.dhwHoldFollows === true ? DHW_HOLD_HANDOVER_MS : 0) })
        : { status: 'unavailable', reason: 'native-settings-unavailable' };
      if (recoveryStart?.plan) await this.recordRecoveryStart(decision.owner, recoveryStart, native.recoveryStart, recoveryHoldUntil);
      this.state.phase = phase; await this.releaseTariff(); this.state.expiresAt = recoveryHoldUntil;
      this.restartRestore = false;
      return this.result(phase, refresh || native.changed?.length > 0, { native,
        recoveryStartedAt: this.state.recoveryStartedAt, recoveryHoldActive: true, recoveryHoldUntil,
        recoveryCompressorOnly, recoveryFallbackReason: this.state.recoveryFallbackReason ?? decision.recoveryFallbackReason });
    }
    if (phase === 'normal' || phase === 'recovery') return this.normal(now, phase, {
      ...(phase === 'recovery' ? { recoveryHoldActive: false, recoveryHoldUntil: decision.recoveryHoldUntil,
        recoveryCompressorOnly: false, recoveryFallbackReason: decision.recoveryFallbackReason
        ?? (decision.recoveryCompressorOnly ? 'native-settings-unavailable' : null) } : {}),
    }, decision.commands, { dhwPriceHoldUntil: decision.dhwPriceHold?.active === true
      && actionExpired() === false ? expiresAt : null });
    if (phase === 'preheat') {
      const status = phaseReadiness;
      if (!status?.controlsReady || status.writesEnabled !== true)
        return this.normal(now, 'normal', { reason: 'Coupled preheat requires fresh writable H66 native settings.' });
      if (this.state.phase === 'reduction') {
        const restored = await this.restoreInternal({ now, reason: 'reduction-to-preheat', preserveManualDhwr: true });
        if (restored.restorationPending) return restored;
      }
      const needsPulse = decision.commands.includes('circulation') && now >= this.state.pulseUntil;
      this.target('tariff', { acquire: true });
      this.state.legacyOutstanding = true;
      this.state.expiresAt = expiresAt;
      await this.persistAsync();
      let sent = false;
      try {
        const alreadyActive = this.state.phase === 'preheat' && this.h66.status(this.clock()).phase === 'preheat';
        const prepared = alreadyActive ? null : await this.h66.preparePreheat({ expiresAt,
          releaseTariff: () => this.publish(['normal'], this.clock(), { validUntil: expiresAt }),
          validate: () => { this.requireActivation(); this.target('tariff'); if (actionExpired()) throw failure('EXECUTOR_EXPIRED', 'Preheat expired during preparation.'); } });
        sent = !alreadyActive;
        const validatePreheat = () => {
          this.requireActivation(); this.validateAutomaticPreheat(decision);
          if (prepared && Number.isFinite(decision.roomSettingC)
            && decision.roomSettingC !== Math.min(35, prepared.roomSettingC + (decision.roomBoostC ?? this.preheatRoomBoostC)))
            throw failure('H66_PREHEAT_PLAN_CHANGED', 'The normal ROOM baseline changed; Preheat needs a new plan.');
        };
        validatePreheat();
        if (decision.floorOverride === true) {
          if (!this.floorOverride?.status(this.clock()).enabled) throw failure('FLOOR_UNAVAILABLE', 'Floor preheat is unavailable.');
          const owner = decision.preheatOwner ?? decision.owner ?? `automatic:${expiresAt}`;
          const floor = this.floorOverride.status(this.clock());
          if (floor.mode === 'automatic' && (floor.owner !== owner || floor.leaseUntil !== expiresAt)) {
            const released = await this.floorOverride.release({ scope: 'heating', reason: 'preheat-window-revised', now: this.clock() });
            if (released.restorationPending) throw failure('FLOOR_PENDING', 'The previous preheat window is waiting for the floor outputs to turn off.');
          }
          await this.floorOverride.lease({ owner, until: expiresAt, now: this.clock() });
        } else {
          const floor = await this.floorOverride?.release({ scope: 'heating', reason: 'room-only-preheat', now });
          if (floor?.restorationPending) throw failure('FLOOR_PENDING', 'Floor restoration must finish before ROOM-only preheat.');
        }
        if (actionExpired()) return this.restoreInternal({ now: this.clock(), reason: 'expired-during-preheat' });
        const refresh = needsPulse || this.state.phase !== phase || this.state.acknowledgedAt == null || now - this.state.acknowledgedAt >= REFRESH_MS;
        if (refresh && (alreadyActive || needsPulse)) { await this.publish(needsPulse ? ['circulation', 'normal'] : ['normal'], this.clock(), { validUntil: expiresAt }); sent = true; }
        const native = await this.h66.setPhase({ phase, roomBoostC: decision.roomBoostC ?? this.preheatRoomBoostC,
          normalRoomC: prepared?.roomSettingC, validateActivation: validatePreheat, now: this.clock(), expiresAt });
        this.state.phase = phase; this.restartRestore = false;
        return this.result(phase, sent || native.changed?.length > 0, { native, roomBoostC: native.roomBoostC ?? decision.roomBoostC ?? this.preheatRoomBoostC,
          floor: this.floorOverride?.status(this.clock()),
          coupling: 'ROOM and floor override use the preheat deadline; circulation retains its independent pulse timer.' });
      } catch (error) {
        try { await this.restoreInternal({ now: this.clock(), reason: 'preheat-activation-failed', preserveManualDhwr: true }); } catch { /* Retain restoration obligation. */ }
        throw error;
      }
    }
    // ROOM restoration precedes tariff reduction; an already requested pulse runs to its end.
    let restoredBeforeReduction = null;
    const roomOwned = Boolean(this.h66?.status(now).obligations?.['0203']);
    if (this.state.phase === 'preheat' || roomOwned) {
      const restored = await this.restoreInternal({ now, reason: 'preheat-complete', preserveManualDhwr: true });
      if (restored.restorationPending) return restored;
      restoredBeforeReduction = restored;
    }
    if (now < this.state.pulseUntil) return this.result('normal', restoredBeforeReduction?.sent ?? false, { status: 'waiting',
      requestedPhase: 'reduction', reason: 'Waiting for the hot-water circulation run to end.', resumeAt: this.state.pulseUntil });
    if (actionExpired()) return this.restoreInternal({ now: this.clock(), reason: 'expired-before-native-reduction' });
    const nativeStatus = this.h66?.status(this.clock());
    let native = null;
    if (nativeStatus?.controlsReady && nativeStatus.writesEnabled === true)
      // The tariff timer ends reduction; native DHW/AUX obligations continue
      // through the bounded recovery hold without a restore/reapply gap.
      try { native = await this.h66.setPhase({ phase, now: this.clock(), activationExpiresAt: expiresAt,
        validateActivation:()=>this.requireActivation(),
        expiresAt: Math.min(expiresAt + this.recoveryHoldMinutes * 60_000, now + 86_400_000) }); }
      catch (error) {
        if (error.code === 'H66_EXPIRED') return this.restoreInternal({ now: this.clock(), reason: 'expired-during-native-reduction' });
        throw error;
      }
    if (actionExpired()) return this.restoreInternal({ now: this.clock(), reason: 'expired-before-reduction' });
    const refresh = this.state.phase !== phase || this.state.acknowledgedAt == null || now - this.state.acknowledgedAt >= REFRESH_MS;
    this.state.recoveryOnExpiry = { owner: decision.owner,
      compressorOnly: decision.recoveryAuxRestrictionAllowed ?? this.recoveryCompressorOnly,
      temperatureValidUntil: now + 300_000, externalChangeRevision: nativeStatus?.externalChangeRevision ?? 0 };
    this.target('tariff', { acquire: true });
    this.state.legacyOutstanding = true; this.state.expiresAt = expiresAt; await this.persistAsync();
    if (refresh) {
      try { await this.publish(['reduction'], this.clock(), { validUntil: expiresAt }); }
      catch (error) {
        if (error.code === 'EXECUTOR_EXPIRED') return this.restoreInternal({ now: this.clock(), reason: 'expired-before-reduction' });
        throw error;
      }
    }
    this.state.phase = phase; this.restartRestore = false;
    return this.result(phase, refresh || native?.changed?.length > 0, { native,
      ...(native ? {} : { nativeSettings: 'unavailable; base tariff reduction only' }) });
  }
  async normal(now, phase = 'normal', detail = {}, commands = [], { dhwPriceHoldUntil = null } = {}) {
    // A timed DHW hold keeps only its own reduced DHW thresholds; any
    // other native ownership is returned with it. The hold renews its bounded
    // lease each update and lapses to native thresholds if updates stop.
    // Readiness is read at dispatch time, like the other phases: a periodic
    // report that arrived after the tick captured its time is current evidence,
    // not a reason to restore and reapply the hold.
    const native0 = this.h66?.status(this.clock());
    const holdDhw = Number.isFinite(dhwPriceHoldUntil) && native0?.controlsReady === true
      && native0.writesEnabled === true && native0.restorationPending !== true;
    // The hold itself returns ROOM and AUX, so it never needs a full restoration.
    const owned = !holdDhw && Object.keys(native0?.obligations ?? {}).length > 0;
    if (this.state.legacyOutstanding || owned) {
      const restored = await this.restoreInternal({ now, phase, reason: phase, detail, preserveManualDhwr: true });
      if (restored.restorationPending || !commands.includes('circulation') && !holdDhw) return restored;
    }
    let native = null;
    if (holdDhw) {
      try { native = await this.h66.setPhase({ phase, holdDhwReduced: true, now, expiresAt: dhwPriceHoldUntil }); }
      catch (error) { native = { status: 'failed', code: error.code ?? 'H66_WRITE_FAILED', dhwPriceHold: true }; }
    } else if (this.h66) native = await this.h66.setPhase({ phase, now });
    const pulse = commands.includes('circulation') && now >= this.state.pulseUntil;
    const refresh = pulse || this.state.phase !== phase || this.state.acknowledgedAt == null || now - this.state.acknowledgedAt >= REFRESH_MS;
    if (refresh) await this.publish(pulse ? ['circulation', 'normal'] : ['normal'], now);
    this.state.phase = phase; this.state.expiresAt = null;
    return this.result(phase, refresh, { native, ...detail });
  }
  clearManual() {
    this.restartManualPause = false;
    this.state.manualPause = null; this.state.manualTemporary = null;
    this.state.manualBaseline = null; this.state.manualRequested = null;
  }
  async releaseTariff() {
    await this.writes.run(() => {
      const saved = copy(this.state);
      saved.legacyOutstanding = false;
      delete saved.targetBindings.tariff;
      this.commitState(saved, () => { this.state = copy(saved); });
    }, { priority: 'control' });
  }
  async beginManualRestoration() {
    if (this.state.manualRequested?.phase === 'reduction' && this.state.manualRequested.confirmed) {
      // An interrupted restore must not resume the choice it was releasing.
      this.state.manualRequested.confirmed = false;
      await this.persistAsync();
    }
  }
  async restoreManualInternal({ now = this.clock(), reason = 'manual-ended' } = {}) {
    await this.beginManualRestoration();
    if (this.state.manualRequested?.phase === 'preheat') {
      const finished = await this.finishManualPreheat(now, reason);
      if (finished.restorationPending) return finished;
    }
    if (this.restartRestore && !this.manualRestorePending) return this.restoreInternal({ now, reason: 'manual-recovery' });
    const baseline = this.state.manualBaseline;
    let native = null, nativeError = null, dhwrError = null, floor = null, sent = false;
    try { floor = await this.floorOverride?.release({ scope: 'heating', reason, now }); }
    catch { floor = { restorationPending: true }; }
    // Circulation keeps its independent original end. Restoring settings neither
    // cancels a current pulse nor recreates one that has already finished.
    try { if (this.state.dhwrOutstanding && this.expired('dhwr', this.state.pulseUntil)) sent = await this.stopDhwr(now); }
    catch (error) { dhwrError = error.code ?? 'DHWR_OFF_FAILED'; }
    try { if (this.h66) native = await this.h66.restore({ now, reason, phase: 'normal' }); }
    catch (error) { nativeError = error.code ?? 'H66_RESTORATION_FAILED'; }
    const phase = baseline ? 'normal'
      : ['normal', 'recovery', 'reduction', 'preheat'].includes(this.state.phase) ? this.state.phase : 'normal';
    if (baseline && this.state.manualRequested) {
      await this.publish(['normal'], this.clock());
      sent = true;
      await this.releaseTariff();
      this.state.expiresAt = null;
    }
    const restorationPending = Boolean(floor?.restorationPending || nativeError || native?.restorationPending || dhwrError);
    if (!restorationPending) this.clearManual();
    // H66 may already be restoring on its own expiry timer. That overlap is a
    // pending setting restore, not a failed circulation operation.
    this.manualRestorePending = restorationPending && !dhwrError && (!nativeError || nativeError === 'H66_BUSY');
    this.restartRestore = restorationPending;
    this.state.phase = restorationPending ? 'restoration-pending' : phase;
    return this.result(this.state.phase, sent || native?.changed?.length > 0, {
      status: restorationPending ? 'pending' : 'mqtt', restorationPending, native, nativeError,
      ...(dhwrError ? { dhwrError } : {}), roomBoostC: 0 });
  }
  restoreManual({ now = this.clock(), reason = 'manual-ended', decision = null, automationEnabled = false } = {}) {
    return this.exclusive(async () => {
      const restored = await this.restoreManualInternal({ now, reason });
      if (restored.restorationPending || !decision || !automationEnabled) return restored;
      return this.executePhysical(decision, this.clock());
    });
  }
  async restoreInternal({ now = this.clock(), reason = 'restore-normal', phase = 'normal', detail = {}, preserveManualDhwr = false } = {}) {
    await this.beginManualRestoration();
    if (this.state.manualRequested?.phase === 'preheat') {
      const finished = await this.finishManualPreheat(now, reason);
      if (finished.restorationPending) return finished;
    }
    this.manualRestorePending = false;
    let native = null, nativeError = null, dhwrError = null, floor = null, sent = false;
    try { floor = await this.floorOverride?.release({ scope: 'heating', reason, now }); }
    catch { floor = { restorationPending: true }; }
    const keepCirculation = preserveManualDhwr && this.state.pulseUntil > now && this.state.dhwrOutstanding;
    try { if (this.state.dhwrOutstanding && !keepCirculation) sent = await this.stopDhwr(now); }
    catch (error) { dhwrError = error.code ?? 'DHWR_OFF_FAILED'; }
    try { if (this.h66) native = await this.h66.restore({ now, reason, phase }); }
    catch (error) { nativeError = error.code ?? 'H66_RESTORATION_FAILED'; }
    // Restore the tariff relay even if native-setting restoration is temporarily offline.
    if (this.state.legacyOutstanding || this.state.phase === 'reduction' || this.state.phase === 'preheat') {
      try { await this.publish(['normal'], now); sent = true; await this.releaseTariff(); }
      catch (error) { nativeError ??= error.code ?? 'TARIFF_RESTORATION_FAILED'; }
    }
    const restorationPending = Boolean(floor?.restorationPending || dhwrError || this.state.dhwrOutstanding && !keepCirculation || nativeError || native?.restorationPending);
    if (!restorationPending) this.clearManual();
    this.restartRestore = restorationPending;
    this.state.phase = restorationPending ? 'restoration-pending' : phase; this.state.expiresAt = null;
    return this.result(this.state.phase, sent || native?.changed?.length > 0, {
      status: restorationPending ? 'pending' : 'mqtt', restorationPending, native, nativeError,
      ...(dhwrError ? { dhwrError } : {}), ...detail });
  }
  restore(options = {}) { return this.exclusive(() => this.restoreInternal(options)); }
  beginShutdown({ restore = true } = {}) {
    this.closing = true;
    this.writes.beginShutdown({ restore });
    this.h66?.beginShutdown?.({ restore });
  }
  async close({ restore = true } = {}) {
    if (this.closed) return;
    this.beginShutdown({ restore });
    if (!restore) {
      this.closed = true; clearTimeout(this.timer); clearTimeout(this.dhwrDeadlineTimer);
      await this.commandTransport?.close();
      await this.pending?.catch(() => {});
      return;
    }
    await this.pending?.catch(() => {});
    const pause = this.state.manualPause;
    if (!this.restartRestore && pause && (pause.expiresAt === null || pause.expiresAt > this.clock())
      && this.state.manualRequested?.phase === 'reduction' && this.state.manualRequested.confirmed) {
      // A durable paused Reduced choice survives an orderly application restart,
      // just as it survives an interruption. Stop separately timed circulation.
      try { if (this.state.dhwrOutstanding) await this.stopDhwr(this.clock()); }
      finally {
        try { await this.persistAsync(); }
        finally { this.closed = true; this.writes.close(); clearTimeout(this.timer); clearTimeout(this.dhwrDeadlineTimer); }
      }
      return;
    }
    try { await this.restore({ reason: 'application-shutdown' }); }
    finally { this.closed = true; this.writes.close(); clearTimeout(this.timer); clearTimeout(this.dhwrDeadlineTimer); }
  }
  sendCommands(commands, { now, physical = false }) {
    this.requireActivation();
    this.validateCommands(commands);
    if (physical) return this.exclusive(() => this.manual(commands, now));
    const actual = this.plant.apply(commands, now, this.pulseMs);
    this.store.event('simulated-command-readback', { commands, actual }, now);
    return { status: 'simulated', sent: true, actual };
  }
}
