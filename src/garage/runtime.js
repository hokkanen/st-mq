import { recordGarageIntent } from './intent-history.js';
import { createHash } from 'node:crypto';
import { garageSettings } from './settings.js';
import { validateGarageNativeSetting } from './native-settings.js';
import { validateGarageModeState, validGarageTarget, GARAGE_WARMING_WARNING } from './room-temperature.js';
import { confirmedGarageDoor, GARAGE_DOOR_SIGNALS } from './door-state.js';
import { garageSelectionReceipt } from './selection-receipt.js';
import { garageCommandFeedbackKey, validateGarageCommandFeedback } from './command-feedback.js';
import { garageTargetIdentity } from './contract.js';
import { temperatureReportMaxAge } from '../domain/temperature-reports.js';
import { mqttSourceIdentity } from '../pairing/mqtt-source-context.js';
import { observationTimeAdmitted } from '../domain/time-evidence.js';
import { outdoorReadingStatus } from '../app/temperature-status.js';

const finite = Number.isFinite;
const copy = value => structuredClone(value);
const observationView = (row, now, maxAge) => ({ value: finite(row?.value) ? row.value : null,
  observedAt: row?.sourceTime ?? null, source: row?.source ?? null,
  stale: !observationTimeAdmitted(row, now)
    || now - Math.min(row.sourceTime, row.receivedAt) >= Math.min(maxAge, temperatureReportMaxAge(row) ?? maxAge)
    || row.raw?.retained === true || row.raw?.auditOnly === true
    || (row.quality ?? []).some(flag => !['good', 'simulated', 'historical', 'converted_fahrenheit', 'estimated'].includes(flag)) });

/** Manual, equipment-bound intent. Heat-pump controller readback describes actual
 * regulation; neither a saved mode nor a reconnect grants permission to send commands. */
export class GarageRuntime {
  constructor({ engine, store, config, clock = Date.now, canControl = () => true }) {
    this.engine = engine; this.store = store; this.config = config; this.clock = clock; this.canControl = canControl;
    const { adapter: _adapter, sender: _sender, ...settings } = config.garage ?? {};
    this.settings = garageSettings(settings); this.input = config.input;
    this.keys = { mode: `garage:mode:${this.input}`, adapter: `garage:adapter:${this.input}`, sender: `garage:sender:${this.input}` };
    this.keys.feedback = garageCommandFeedbackKey(this.input);
    const source = mqttSourceIdentity(config, 'primary');
    this.adapterKey = createHash('sha256').update(JSON.stringify({ adapter: Object.fromEntries(
      ['driver', 'stateTopic', 'telemetryTopic', 'commandTopic'].map(key => [key, config.garage?.adapter?.[key] ?? null])),
      broker: { address: source.address ?? null, user: source.username ?? null } })).digest('hex');
    const saved = validateGarageModeState(store.getState(this.keys.mode));
    const feedback = validateGarageCommandFeedback(store.getState(this.keys.feedback));
    this.selection = saved?.adapterKey === this.adapterKey ? saved : null;
    const recorded = store.getState(this.keys.adapter);
    // An older snapshot can seed history only if saved evidence identifies
    // its installed route and device before any new baseline is adopted.
    if (recorded?.lastCommand && !(feedback?.adapterKey === this.adapterKey && feedback.deviceId === recorded.deviceId)
      && this.selection?.targetIdentity !== garageTargetIdentity(config.garage?.adapter ?? {}, recorded.deviceId))
      this.unscopedCommandId = recorded.lastCommand.commandId;
    this.closed = false; this.busy = false; this.writeLifetime = new AbortController();
    store.transaction(() => {
      store.setState(`garage:configuration:${this.input}`, this.settings);
      this.recordIntent();
    });
  }
  recordIntent(targetIdentity, basis, now = this.clock()) {
    return recordGarageIntent({ store: this.store, input: this.input, enabled: this.settings.enabled,
      adapterKey: this.adapterKey, targetIdentity, selection: this.selection, basis, now });
  }
  setAdapter(adapter) { this.adapter = adapter; this.sync(); }
  setSender(sender) { this.sender = sender; }
  adapterChanged(snapshot) {
    this.store.transaction(() => {
      this.store.setState(this.keys.adapter, snapshot);
      const receipt = snapshot.lastCommand;
      if (receipt && snapshot.deviceId && receipt.commandId !== this.unscopedCommandId) {
        const feedback = this.commandFeedback(snapshot.deviceId);
        if (JSON.stringify(feedback?.[receipt.action]) !== JSON.stringify(receipt))
          this.store.setState(this.keys.feedback, { adapterKey: this.adapterKey, deviceId: snapshot.deviceId,
            control: feedback?.control ?? null, set: feedback?.set ?? null, [receipt.action]: receipt });
      }
      this.sync();
    });
  }
  commandFeedback(deviceId = this.store.getState(this.keys.adapter)?.deviceId) {
    const saved = this.store.getState(this.keys.feedback);
    return saved?.adapterKey === this.adapterKey && saved.deviceId === deviceId ? saved : null;
  }
  senderChanged(snapshot) { this.store.setState(this.keys.sender, snapshot); }
  sync(now = this.clock()) {
    // Detachment only removes live evidence. With no adapter there is no
    // readback or intent to persist, including while another save is settling.
    if (!this.adapter) return;
    return this.store.transaction(() => {
      const selection = this.selection, changed = this.identityChanged;
      this.store.afterRollback(() => { this.selection = selection; this.identityChanged = changed; });
      return this.syncIntent(now);
    });
  }
  syncIntent(now) {
    const adapter = this.adapter?.status(now), control = adapter?.control;
    if (adapter?.targetIdentity) this.recordIntent(adapter.targetIdentity, undefined, now);
    if (!adapter?.targetIdentity || !control || !validGarageTarget(control.targetC)) return;
    if (this.selection && this.selection.targetIdentity !== adapter.targetIdentity) {
      // Keep the earlier record until an explicit selection replaces it. It is
      // history belonging to other equipment, never this device's intent.
      this.identityChanged = true; return;
    }
    this.identityChanged = false;
    if (!this.selection) {
      this.selection = { version: 1, adapterKey: this.adapterKey, targetIdentity: adapter.targetIdentity,
        mode: 'normal', normalTargetC: control.targetC, awayTargetC: this.settings.awayTargetC,
        changedAt: now, warmingWarning: null };
      this.store.setState(this.keys.mode, this.selection);
      this.recordIntent(adapter.targetIdentity, 'adopted-readback', now);
    }
    if (this.lastEffectiveTargetC !== undefined && control.effectiveTargetC > this.lastEffectiveTargetC)
      this.warn(this.lastEffectiveTargetC, control.effectiveTargetC, now);
    this.lastEffectiveTargetC = control.effectiveTargetC;
  }
  warn(fromC, toC, now) {
    if (!this.selection || !validGarageTarget(fromC) || !validGarageTarget(toC) || toC <= fromC) return;
    this.selection = { ...this.selection, warmingWarning: { fromC, toC, since: now,
      until: now + 86_400_000, message: GARAGE_WARMING_WARNING } };
    this.store.setState(this.keys.mode, this.selection);
  }
  controlReason(now) {
    if (!this.settings.enabled) return 'Garage control is disabled in configuration.';
    if (!this.canControl() || this.input === 'offline') return 'This instance is read-only.';
    if (this.closed) return 'Garage control is closed.';
    if (this.busy) return 'Wait for the current garage request to finish.';
    if (!this.adapter) return 'Waiting for the heat-pump controller connection.';
    const view = this.adapter.status(now);
    return view.waitingForChallenge ? null : view.blockedReasons[0] ?? null;
  }
  commandRequest(adapter, request) {
    return { signal: request ? AbortSignal.any([this.writeLifetime.signal, request.signal]) : this.writeLifetime.signal,
      isAuthorized: () => this.adapter === adapter && this.canControl() && (!request || request.isAuthorized()) };
  }
  async setHeating(input, request) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !['mode', 'targetC'].includes(key))
      || !['normal', 'away'].includes(input.mode)
      || Object.hasOwn(input, 'targetC') && (input.mode !== 'normal' || !validGarageTarget(input.targetC)))
      throw new Error('Choose Normal or Away, with an optional Normal target between 0 and 31°C in half-degree steps.');
    await this.runWrite(() => this.sync(this.clock()), { priority: 'control' });
    const now = this.clock();
    const reason = this.controlReason(now);
    if (reason) throw Object.assign(new Error(reason), { statusCode: 409 });
    const adapter = this.adapter, view = adapter.status(now), previous = this.identityChanged ? null : this.selection;
    const normalTargetC = input.targetC ?? previous?.normalTargetC ?? view.control?.targetC;
    if (!validGarageTarget(normalTargetC)) throw new Error('Wait for the saved room target to be reported or choose a Normal temperature.');
    const targetC = input.mode === 'away' ? this.settings.awayTargetC : normalTargetC;
    const fromC = view.control?.effectiveTargetC ?? (previous?.mode === 'away' ? previous.awayTargetC : previous?.normalTargetC);
    this.busy = true;
    try {
      const result = await adapter.setControl({ targetC, externalEnabled: true }, now, this.commandRequest(adapter, request));
      // A device result can arrive before publication finishes. A resolved
      // transport promise does not turn a failed or uncertain edit into intent.
      if (['rejected', 'failed', 'uncertain'].includes(result.status))
        throw Object.assign(new Error(result.status === 'rejected'
          ? 'The heat-pump controller rejected the room target.'
          : 'The room target change is unconfirmed. Check the controller status before trying again.'),
        { statusCode: result.status === 'rejected' ? 409 : 503 });
      const at = result.requestedAt;
      const next = { version: 1, adapterKey: this.adapterKey, targetIdentity: view.targetIdentity,
        mode: input.mode, normalTargetC, awayTargetC: this.settings.awayTargetC, changedAt: at,
        warmingWarning: previous?.warmingWarning ?? null };
      await this.runWrite(() => {
        const previousSelection = structuredClone(this.selection), previousIdentityChanged = this.identityChanged;
        this.store.afterRollback(() => {
          this.selection = previousSelection; this.identityChanged = previousIdentityChanged;
        });
        this.store.setState(this.keys.mode, next);
        this.store.event('garage-mode-changed', { mode: input.mode, targetC, previousTargetC: fromC ?? null,
          commandId: result.commandId, status: result.status }, at);
        this.selection = next; this.identityChanged = false;
        this.recordIntent(view.targetIdentity, 'dashboard-selection', at);
        this.warn(fromC, targetC, at);
      }, { priority: 'control' });

      return this.status();
    } finally { this.busy = false; }
  }
  nativeControls(now = this.clock(), feedback = this.commandFeedback()) {
    const controls = this.adapter?.nativeControls(now, true) ?? { available: false, settings: {}, reason: 'Waiting for the heat-pump controller connection.' };
    const reason = this.controlReason(now);
    return { ...controls, result: feedback?.set ? { ...feedback.set, setting: feedback.set.field } : null,
      available: !reason && controls.available, busy: this.busy || controls.busy,
      reason: reason ?? controls.reason,
      settings: Object.fromEntries(Object.entries(controls.settings).map(([key, value]) => [key,
        reason ? { ...value, available: false, reason } : value])) };
  }
  async setNativeSettings(input, request) {
    const fields = validateGarageNativeSetting(input, .5), now = this.clock();
    const reason = this.controlReason(now);
    if (reason) throw Object.assign(new Error(reason), { statusCode: 409 });
    this.busy = true;
    try {
      const adapter = this.adapter, prior = adapter.status(now).native;
      const result = await adapter.setNativeSetting(fields, now, this.commandRequest(adapter, request));
      await this.runWrite(() => {
        this.store.event('garage-native-setting-requested', { ...fields, commandId: result.commandId, status: result.status }, result.requestedAt);
        if (fields.setting === 'targetC') this.warn(prior.targetC, fields.value, result.requestedAt);
      }, { priority: 'control' });

      return result;
    } finally { this.busy = false; }
  }
  tick({ now = this.clock() } = {}) {
    this.sync(now);
    if (!this.closed) void this.sender?.reconcile(now).catch(() => {});
  }
  ingestEnergy(observation) { return this.engine.recorder.recordEnergy(observation); }
  fail(reason) { this.lastError = reason; }
  status(now = this.clock()) {
    const adapter = this.adapter?.status(now), control = adapter?.control;
    const changed = this.selection && adapter?.targetIdentity && adapter.targetIdentity !== this.selection.targetIdentity;
    const selection = changed ? null : this.selection;
    const requestedTargetC = selection ? selection.mode === 'away' ? selection.awayTargetC : selection.normalTargetC : null;
    const feedback = this.commandFeedback();
    const selectionReceipt = garageSelectionReceipt(this.store, selection);
    if (selectionReceipt && selectionReceipt.commandId === feedback?.control?.commandId) selectionReceipt.result = feedback.control;
    const reason = this.controlReason(now);
    const row = signal => observationView(this.engine.latest[signal] ?? this.engine.lastKnownTemperatures?.[signal], now, this.settings.maxSensorAgeMs);
    const regulationReason = {
      starting: 'The heat-pump controller is initializing local temperature regulation.',
      disabled: 'Local room regulation is disabled on the heat-pump controller.',
      'sensor-stale': 'The Bluetooth temperature is unavailable. The heat-pump controller has selected its native 16°C fallback; the saved room target is unchanged.',
      'sensor-range': 'The Bluetooth temperature cannot be used for local regulation. The heat-pump controller has selected its native 16°C fallback.',
      'frost-unavailable': 'The configured frost-protection feed is unavailable. The heat-pump controller has selected its native 16°C fallback.',
      'native-stale': 'The heat-pump controller is waiting for fresh heat-pump readback.',
      'suspended-mode': 'Local room regulation is suspended by the heat pump’s native operating mode.',
      'setting-native-target': 'The heat-pump controller is preparing the native thermostat for local room regulation.',
      'frost-rescue': 'Local frost rescue is selecting heating and a protective target.',
    }[control?.status] ?? null;
    const sender = this.sender?.status(now);
    const protection = { available: control?.frostAvailable === true, active: control?.frostActive === true,
      status: !control?.frostAvailable ? 'unavailable' : control.frostActive ? 'active' : 'ready',
      reason: !control?.frostAvailable ? 'Local frost protection is unavailable. A commissioned local frost-protection unit and fresh protection feed are required.'
        : control.frostActive ? 'The heat-pump controller is applying the local frost-protection demand.' : 'Local frost protection is ready.',
      locations: sender?.protection?.locations ?? null, settings: sender?.settings ?? null,
      configuration: sender?.configuration ?? { status: 'unknown', reason: 'Waiting for fresh local frost-protection unit status.', attempts: 0 },
      configuredSettings: copy(this.settings.protection), sender: sender ?? null };
    return { settings: copy(this.settings), status: control?.status ?? 'unavailable', reason: this.lastError ?? reason,
      mode: selection?.mode ?? null, normalTargetC: selection?.normalTargetC ?? null,
      awayTargetC: this.settings.awayTargetC,
      doorTravelSeconds: this.settings.door_travel_seconds,
      requestedTargetC, effectiveTargetC: control?.effectiveTargetC ?? null,
      targetConfirmed: Boolean(control && control.externalEnabled && control.targetC === requestedTargetC),
      changedAt: selection?.changedAt ?? null,
      selectionReceipt,
      warmingWarning: selection?.warmingWarning?.until > now ? copy(selection.warmingWarning) : null,
      controlAvailable: !reason, controlReason: reason, regulationReason,
      nativeControls: this.nativeControls(now, feedback), protection,
      // Outdoor weather arrives every ~10 minutes; it uses the shared outdoor
      // freshness rule (as the slave view does), not the local-sensor age limit.
      // Read-only: the engine keeps its selected outdoor reading in `latest`.
      observations: { rear: row('garage_temperature'), front: row('garage_temperature_2'),
        outdoor: outdoorReadingStatus(this.engine.latest.outdoor_temperature, now) },
      doors: Object.fromEntries(GARAGE_DOOR_SIGNALS.map(signal => { const observed = this.engine.latest[signal];
        return [signal, { open: confirmedGarageDoor(observed, now) ? observed.value === 1 : null,
          observedAt: observed?.sourceTime ?? null }]; })),
      adapter: adapter ?? { phase: 'unavailable', contractStatus: 'missing', connected: false, blockedReasons: ['Waiting for the heat-pump controller connection.'] } };
  }
  runWrite(operation, options = {}) {
    return this.store.runWrite(operation, { ...options, signal: this.writeLifetime.signal });
  }
  beginShutdown() { this.closed = true; this.writeLifetime.abort(); }
  async close() { this.beginShutdown(); await this.sender?.close(); }
}
