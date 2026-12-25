import { validateSettings } from './config.js';
import { unavailableElectricityForecast } from '../acquisition/electricity-forecast.js';
import { validateHeatingAutomationState } from './automation.js';
import { assembleOutlook, configuredRatesDiffer } from './contract.js';
import { Recorder } from '../storage/recorder.js';
import { H66_DOCUMENTATION, H66_REGISTERS } from '../domain/telemetry.js';
import { GARAGE_FIELDS } from '../garage/contract.js';
import { GARAGE_NATIVE_SETTINGS } from '../garage/native-settings.js';
import { validateGarageModeState } from '../garage/room-temperature.js';
import { garageSettings } from '../garage/settings.js';
import { garageSelectionReceipt } from '../garage/selection-receipt.js';
import { validateGarageSenderSnapshot } from '../garage/sender.js';
import { validateGarageAdapterSnapshot } from '../garage/contract.js';
import { TEMPERATURE_SENSORS } from '../domain/indoor-sensors.js';
import { CARAVAN_DEHUMIDIFIER_STATES } from '../domain/history-series.js';
import { FLOOR_PREHEAT_CIRCUITS, FLOOR_PREHEAT_DEVICE } from '../domain/floor-circuits.js';
import { canonicalEquipmentTemperature } from '../acquisition/equipment-config.js';
import { recordedCaravanEnergy } from '../acquisition/shelly-energy.js';
import { caravanTargetHumidityKey, validateCaravanTargetHumidity } from '../domain/caravan-target-humidity.js';
import { validCaravanTemperatureControl } from '../domain/caravan-temperature-control.js';

const reason = 'Read-only view. Recorded values are available; live equipment state and controls are unavailable.';
const copy = value => structuredClone(value);

/** Reject a malformed saved section without turning it into another format or
 * hiding independent history. Callers must expose the unavailable section. */
export function snapshotState(snapshot, key) {
  try { return { value: snapshot?.store.getState(key) ?? null, error: null }; }
  catch { return { value: null, error: 'The saved data in this section is unavailable in this snapshot.' }; }
}

/** Read persisted evidence only. Receipt and source time must both precede the
 * publication boundary; incomplete imports never become dashboard evidence. */
function observationReader(snapshot) {
  if (!snapshot) return () => null;
  const db = snapshot.store.db;
  const equipmentSources = ['mqtt-equipment', 'mqtt-temperature', 'shelly-mqtt'];
  const equipmentScope = "source IN ('mqtt-equipment','mqtt-temperature','shelly-mqtt')";
  const physical = snapshot.store.journalSource !== true;
  const equipment = physical && db.prepare(`SELECT o.* FROM observations candidate INDEXED BY observations_equipment_time
    CROSS JOIN active_observations o ON o.id=candidate.id LEFT JOIN active_imports i ON i.id=o.import_id
    WHERE candidate.${equipmentScope} AND candidate.source=? AND candidate.device=? AND candidate.signal=?
    AND candidate.source_time<=? AND o.received_at<=? AND (o.import_id IS NULL OR i.status='complete')
    ORDER BY candidate.source_time DESC,candidate.id DESC LIMIT 1`);
  const firstDevice = db.prepare('SELECT device FROM observations WHERE source=? ORDER BY device LIMIT 1');
  const nextDevice = db.prepare('SELECT device FROM observations WHERE source=? AND device>? ORDER BY device LIMIT 1');
  const present = db.prepare('SELECT 1 FROM observations WHERE source=? AND device=? AND signal=? LIMIT 1');
  // A missing provider signal cannot require walking another source's archive.
  // Physical presence grants no evidence: selection and both clocks remain on
  // the actual lookup, including incomplete imports and excluded rows.
  const hasScopedSignal = (signal, source, device) => {
    if (device !== null) return Boolean(present.get(source, device, signal));
    for (let prefix = firstDevice.get(source); prefix; prefix = nextDevice.get(source, prefix.device))
      if (present.get(source, prefix.device, signal)) return true;
    return false;
  };
  const query = db.prepare(`SELECT o.* FROM active_observations o
    LEFT JOIN active_imports i ON i.id=o.import_id WHERE o.signal=? AND o.source_time<=? AND o.received_at<=?
    AND (? IS NULL OR o.source=?) AND (? IS NULL OR o.device=?)
    AND (o.import_id IS NULL OR i.status='complete') ORDER BY o.source_time DESC,o.id DESC LIMIT 1`);
  // An unchanged value keeps one row while its coverage span follows later
  // reports. The bound keeps rows without coverage from walking the stream.
  const latestReport = db.prepare(`SELECT source_time FROM active_recorder_coverage
    WHERE source=? AND device=? AND signal=? AND start_at>=? AND start_at<=? AND observation_id=?
    AND status='fresh' AND end_at<=? AND source_time<=end_at ORDER BY start_at DESC,id DESC LIMIT 1`);
  // A door's last contact stays its last recorded position after the connection
  // was lost. The reading carries that loss instead of claiming the state held.
  const lastContact = db.prepare(`SELECT o.* FROM active_observations o LEFT JOIN active_imports i ON i.id=o.import_id
    WHERE o.source=? AND o.device=? AND o.signal=? AND o.source_time<=? AND o.received_at<=? AND o.value IN (0,1)
    AND (o.import_id IS NULL OR i.status='complete') ORDER BY o.source_time DESC,o.id DESC LIMIT 1`);
  return (signal, source = null, device = null, { contact = false } = {}) => {
    const at = snapshot.publication.sourceAt;
    let row, unavailableSince = null;
    if (physical && equipmentSources.includes(source)) {
      if (device !== null) row = equipment.get(source, device, signal, at, at);
      else {
        // Canonical temperature mappings preserve the actual historical device
        // identity. Merge one candidate per indexed prefix instead of scanning
        // other protocols or assigning the configured equipment's ID to it.
        for (let prefix = firstDevice.get(source); prefix; prefix = nextDevice.get(source, prefix.device)) {
          const candidate = equipment.get(source, prefix.device, signal, at, at);
          if (candidate && (!row || candidate.source_time > row.source_time
            || candidate.source_time === row.source_time && candidate.id > row.id)) row = candidate;
        }
      }
    } else if (!physical || source === null || hasScopedSignal(signal, source, device))
      row = query.get(signal, at, at, source, source, device, device);
    if (contact && row && row.value === null) {
      const last = lastContact.get(row.source, row.device, row.signal, at, at);
      if (last) { unavailableSince = row.received_at; row = last; }
    }
    if (!row) return null;
    const raw = JSON.parse(row.raw ?? '{}');
    const reportAt = latestReport.get(row.source, row.device, row.signal,
      Math.min(row.source_time, row.received_at), at, row.id, at)?.source_time;
    return { value: row.value, signal, source: row.source, unit: row.unit,
      observedAt: row.source_time, sourceTime: row.source_time, measuredAt: row.source_time,
      receivedAt: row.received_at, quality: JSON.parse(row.quality),
      ...(reportAt > row.source_time ? { lastReportAt: reportAt } : {}),
      ...(unavailableSince === null ? {} : { unavailableSince }),
      supported: raw.supported, accuracyVerified: raw.accuracyVerified, timeBasis: raw.timeBasis, basis: raw.basis,
      ...(signal === 'caravan_energy' ? { intervalStart: raw.intervalStart, intervalEnd: raw.intervalEnd, durationMs: raw.durationMs } : {}),
      ...(signal === 'caravan_dehumidifier_state' ? { identity: raw.identity, stateLabels: CARAVAN_DEHUMIDIFIER_STATES } : {}),
      recorded: true, readOnly: true, snapshotAt: at, stale: true, usable: false,
      available: false, usableForControl: false };
  };
}

function equipmentSnapshot(config, read, snapshot) {
  const snapshotAt = snapshot?.publication.sourceAt ?? null;
  const devices = (config.connections?.equipment?.devices ?? []).map(device => {
    const mappings = [...(device.readings ?? [])];
    const signal = device.stateSignal ?? device.temperatureSignal ?? device.powerSignal;
    if (signal && !mappings.some(row => row.signal === signal)) mappings.unshift({ signal,
      label: device.kind === 'temperature' ? TEMPERATURE_SENSORS[signal] ?? device.label : device.label });
    const readings = Object.fromEntries(mappings.flatMap(mapping => {
      const temperature = canonicalEquipmentTemperature(device);
      const source = device.protocol === 'shelly' ? 'shelly-mqtt' : temperature ? 'mqtt-temperature' : 'mqtt-equipment';
      const row = read(mapping.signal, source, temperature ? null : device.id, { contact: device.kind === 'door' });
      return row ? [[mapping.signal, { ...row, label: mapping.label }]] : [];
    }));
    const extra = {};
    if (device.controlsHeat) {
      const relay = readings[device.stateSignal ?? `${device.id}_active`];
      if ([0, 1].includes(relay?.value)) extra.recordedTariffMode =
        Boolean(relay.value) === (device.reductionOn ?? true) ? 'reduction' : 'normal';
    }
    if (device.id === 'caravan') {
      const source = device.protocol === 'shelly' ? 'shelly-mqtt' : 'mqtt-equipment';
      const interval = read('caravan_energy', source, device.id);
      if (interval) {
        const duration = interval.intervalEnd - interval.intervalStart;
        const valid = interval.unit === 'kWh' && Number.isFinite(interval.value) && interval.value >= 0 && duration > 0
          && Number.isFinite(interval.value * 3_600_000 / duration)
          && Number.isSafeInteger(interval.intervalStart) && interval.intervalStart >= 0
          && Number.isSafeInteger(interval.intervalEnd) && interval.intervalEnd === interval.sourceTime && interval.durationMs === duration
          && interval.basis === 'meter-counter-delta' && !(interval.quality ?? []).some(flag => /invalid|unknown|gap|conflict|reset|unsupported|sentinel|units-unverified/i.test(flag));
        readings.caravan_power = { ...interval, signal: 'caravan_power', unit: 'kW',
          label: 'Average power (recorded interval)', fromEnergy: true, value: valid ? interval.value * 3_600_000 / duration : null };
      }
      const saved = snapshotState(snapshot, device.protocol === 'shelly' ? 'shelly:caravan-energy:v2' : 'mqtt:equipment-energy:v1:caravan');
      try {
        if (saved.error) throw new Error(saved.error);
        extra.energy = recordedCaravanEnergy(saved.value, snapshotAt, device.maxAgeMs || config.connections?.equipment?.maxAgeMs || 120_000);
      } catch { extra.recordedEnergyError = 'The saved daily energy total is unavailable in this snapshot.'; }
    }
    if (device.id === 'caravan_dehumidifier') {
      const saved = snapshotState(snapshot, `equipment:dehumidifier-temperature-control:v1:${device.id}`);
      if (saved.value || saved.error) {
        const policy = saved.value, state = readings.caravan_dehumidifier_state;
        const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
        const valid = !saved.error && policy && Object.keys(policy).sort().join(',') === 'identity,settings,signature'
          && digest(policy.signature) && digest(policy.identity) && policy.identity === state?.identity
          && validCaravanTemperatureControl(policy.settings);
        let target = null;
        try { target = validateCaravanTargetHumidity(snapshotState(snapshot, caravanTargetHumidityKey(device.id)).value); } catch { /* An unreadable choice is omitted, never guessed. */ }
        extra.recordedSettings = { recorded: true, readOnly: true, snapshotAt,
          temperatureControl: valid ? copy(policy.settings) : null,
          ...(target && target.identity === state?.identity ? { targetHumidity: target.targetHumidity } : {}),
          ...(valid ? {} : { error: 'Saved Automatic power settings are unavailable for the recorded appliance.' }) };
      }
    }
    return { id: device.id, role: device.id, label: device.label, area: device.area, kind: device.kind,
      source: device.source, protocol: device.protocol, enabled: device.enabled, readings, available: false, connected: null,
      configuredSignals: [...new Set([...mappings.map(row => row.signal), ...(device.ownedSignals ?? [])])],
      readOnly: true, recorded: true, snapshotAt, configurationSource: 'local-configuration',
      controls: { switch: false, tariff: false, dehumidifier: false, cover: { open: false, close: false, stop: false } },
      check: { checking: false, status: 'read-only-snapshot' },
      connectionState: { label: 'Recorded snapshot', state: 'pending' }, connectionDetail: reason, ...extra };
  });
  // A history-only computer may have no local equipment mapping. Preserve
  // recorded streams in the inventory without borrowing control capabilities
  // or pretending the old mapping is this computer's installation config.
  const saved = snapshot?.store.db.prepare("SELECT value FROM state WHERE key GLOB 'recorder:signal:*'").all() ?? [];
  for (const { value } of saved) {
    const stream = JSON.parse(value);
    if (!['mqtt-equipment', 'shelly-mqtt'].includes(stream.source) || typeof stream.device !== 'string') continue;
    if ((config.connections?.equipment?.devices ?? []).some(device => device.id === stream.device)) continue;
    const row = read(stream.signal, stream.source, stream.device);
    if (!row) continue;
    const id = `recorded:${stream.source}:${stream.device}`;
    let device = devices.find(device => device.id === id);
    if (!device) {
      device = { id, label: stream.device, area: 'recorded', kind: 'recorded',
        source: stream.source === 'shelly-mqtt' ? 'Shelly' : 'MQTT', enabled: true, available: false,
        connected: null, readOnly: true, recorded: true, snapshotAt, configurationSource: 'recorded-evidence',
        controls: { switch: false, tariff: false }, readings: {},
        connectionState: { label: 'Recorded snapshot', state: 'pending' }, connectionDetail: reason };
      devices.push(device);
    }
    device.readings[stream.signal] = row;
  }
  return { configured: devices.length > 0, connected: null, checking: false,
    readOnly: true, recorded: true, snapshotAt, devices, topicGroups: [] };
}

/** Saved GPIO readbacks only. The master's lease, commissioning and release
 * obligations are not reconstructed on a viewer. */
function floorSnapshot(snapshot, read, unavailable) {
  const channels = FLOOR_PREHEAT_CIRCUITS.flatMap(({ id }) => {
    const row = read(`floor_groundfloor_${id}_active`, 'sonoff-floor');
    return row ? [{ id, output: [0, 1].includes(row.value) ? row.value === 1 : null, outputEvidence: 'gpio_output_readback',
      at: row.lastReportAt ?? row.observedAt, quality: row.quality }] : [];
  });
  const base = { ...unavailable, active: false, devices: [], recorded: true, snapshotAt: snapshot?.publication.sourceAt ?? null };
  return channels.length ? { ...base, devices: [{ group: FLOOR_PREHEAT_DEVICE.group, available: false, readOnly: true, recorded: true,
    at: Math.max(...channels.map(channel => channel.at)), channels }] } : base;
}

function garageSnapshot(snapshot, read) {
  const at = snapshot?.publication.sourceAt ?? null, errors = [];
  const state = name => {
    const result = snapshotState(snapshot, `garage:${name}:${snapshot?.input}`);
    if (result.error) errors.push({ section: name, message: result.error });
    return result.value;
  };
  const invalid = section => errors.push({ section, message: 'The saved data in this section is unavailable in this snapshot.' });
  let saved = state('adapter'), settings = state('configuration'), mode = state('mode'), sender = state('sender');
  try { validateGarageAdapterSnapshot(saved); } catch { invalid('adapter'); saved = null; }
  try { sender = validateGarageSenderSnapshot(sender); } catch { invalid('sender'); sender = null; }
  if (settings !== null) try { settings = garageSettings(settings); }
  catch { invalid('configuration'); settings = null; }
  try { validateGarageModeState(mode); }
  catch { invalid('mode'); mode = null; }
  const beforeBoundary = value => Number.isFinite(value) && value <= at;
  if (saved && (!beforeBoundary(saved.observedAt) || !beforeBoundary(saved.receivedAt))) {
    invalid('adapter'); saved = null;
  }
  if (mode && !beforeBoundary(mode.changedAt)) { invalid('mode'); mode = null; }
  if (sender?.state && (!beforeBoundary(sender.state.observedAt) || !beforeBoundary(sender.state.receivedAt))) {
    invalid('sender'); sender = null;
  }
  const readbacks = Object.fromEntries(Object.entries(saved?.native ?? {}).flatMap(([key, value]) =>
    value && beforeBoundary(value.measuredAt) ? [[key, { ...copy(value), source: 'garage-adapter',
      available: false, usable: false, stale: true, recorded: true, readOnly: true, snapshotAt: at }]] : []));
  const telemetry = Object.fromEntries(Object.entries(GARAGE_FIELDS).flatMap(([key, definition]) => {
    const row = read(definition.signal, 'garage-adapter', 'garage-heat-pump');
    return row ? [[key, { ...row, unit: definition.unit,
      value: definition.boolean && [0, 1].includes(row.value) ? Boolean(row.value) : row.value,
      diagnosticAvailable: false }]] : [];
  }));
  const requestedTargetC = mode ? mode.mode === 'away' ? mode.awayTargetC : mode.normalTargetC : null;
  const nativeSettings = Object.fromEntries(Object.keys(GARAGE_NATIVE_SETTINGS).map(key => [key, {
    supported: Boolean(readbacks[key]), available: false, value: readbacks[key]?.value ?? null,
    measuredAt: readbacks[key]?.measuredAt ?? null, usable: false, reason,
  }]));
  return { readOnly: true, recorded: true, snapshotAt: at, settings: settings ?? {},
    mode: mode?.mode ?? null, normalTargetC: mode?.normalTargetC ?? null, awayTargetC: mode?.awayTargetC ?? null,
    doorTravelSeconds: settings?.door_travel_seconds ?? null,
    requestedTargetC, effectiveTargetC: saved?.control?.effectiveTargetC ?? null, targetConfirmed: false,
    selectionReceipt: garageSelectionReceipt(snapshot?.store, mode),
    warmingWarning: copy(mode?.warmingWarning ?? null),
    protection: { status: 'unavailable', available: false, active: null, reason,
      observedAt: sender?.state?.observedAt ?? null, receivedAt: sender?.state?.receivedAt ?? null,
      recorded: true, readOnly: true, snapshotAt: at,
      configuredSettings: copy(settings?.protection ?? null), settings: copy(sender?.state?.config ?? null),
      configuration: { status: 'unknown', reason, attempts: 0 },
      sender: { available: false, configuredSettings: copy(settings?.protection ?? null),
        configuration: { status: 'unknown', reason, attempts: 0 },
        settings: copy(sender?.state?.config ?? null), protection: copy(sender?.state?.protection ?? null),
        result: copy(sender?.lastCommand ?? null), observedAt: sender?.state?.observedAt ?? null,
        receivedAt: sender?.state?.receivedAt ?? null,
        recorded: true, readOnly: true, snapshotAt: at } },
    errors, ...(errors.length ? { error: 'Some saved Garage data is unavailable. Other recorded data remains readable.' } : {}),
    nativeControls: { available: false, busy: false, pending: false, reason, result: null, settings: nativeSettings },
    heatingControls: { available: false, normalAvailable: false, awayAvailable: false,
      confirmed: false, busy: false, reason },
    adapter: { liveControlSupported: false, phase: 'monitoring', connected: null,
      readOnly: true, recorded: true, snapshotAt: at, health: { deviceOnline: null, pumpCommunicating: null },
      authority: { owned: false }, blockedReasons: [reason],
      native: { power: readbacks.power?.value ?? null, powerAt: readbacks.power?.measuredAt ?? null, readbacks },
      control: saved?.control ? { ...copy(saved.control), available: false, recorded: true, readOnly: true } : null,
      telemetry, lastCommand: copy(saved?.lastCommand ?? null) },
  };
}

/** This projection owns no timers, connections, command transports or writable
 * Store. Configuration defaults are explicitly local when the source has not
 * saved them; they are never presented as master settings or live readbacks. */
export function replicaReadModel(snapshot, config) {
  const store = snapshot?.store, input = snapshot?.input, at = snapshot?.publication.sourceAt ?? null;
  const state = name => store?.getState(name) ?? null;
  let settings = validateSettings(config.settings ?? {}), savedSettings = null, settingsError = null;
  try {
    const saved = state(`settings:${input}`);
    if (saved !== null) { settings = validateSettings(saved); savedSettings = saved; }
    const occupancy = state(`occupancy:${input}`);
    if (occupancy) settings.occupancy = validateSettings({ ...settings, occupancy }).occupancy;
  } catch {
    settingsError = 'The saved Home settings are unavailable in this snapshot.';
    savedSettings = null; settings = validateSettings(config.settings ?? {});
  }
  const read = observationReader(snapshot), unavailable = { available: false, busy: false, reason, readOnly: true };
  let automationState = null, automationError = null;
  try { automationState = validateHeatingAutomationState(state(`automation:${input}`)); }
  catch { automationError = 'Saved heating automation choices are unavailable in this snapshot.'; }
  const automation = Object.fromEntries(['home'].map(feature => [feature, {
    ...copy(automationState?.features[feature]), enabled: automationState?.features[feature]?.enabled ?? false,
    available: false, activity: 'unavailable', reason: automationError ?? reason, recorded: true, readOnly: true, snapshotAt: at,
    ...(automationError ? { error: automationError } : {}) }]));
  const providers = Object.fromEntries(Object.entries(state('providers:health') ?? {}).map(([name, saved]) =>
    [name, { ...copy(saved), recordedStatus: saved.status, status: 'snapshot', readOnly: true, recorded: true,
      snapshotAt: at, connected: null, healthy: null, reason, recording: false,
      ...(saved.localOcpp ? { localOcpp: { ...copy(saved.localOcpp), available: false, connected: null,
        readOnly: true, recorded: true, snapshotAt: at } } : {}),
      ...(saved.mqttStatus ? { mqttStatus: { ...copy(saved.mqttStatus), connected: null,
        brokerConnected: null, subscribed: null, subscriptionStatus: 'read-only-snapshot',
        readOnly: true, recorded: true, snapshotAt: at } } : {}),
      ...(saved.reception ? { reception: { ...copy(saved.reception), connected: null,
        brokerConnected: null, subscribed: null, readOnly: true, snapshotAt: at } } : {}) }]));
  providers.electricityForecast = unavailableElectricityForecast({ enabled: config.electricityForecast?.enabled === true,
    readOnly: true });
  // Provider health is a saved acquisition result, not the complete data
  // catalogue. In particular Shelly health is composed only by the live engine.
  // Read the bounded electrical catalogue from the snapshot itself, retaining
  // absent instantaneous readings rather than deriving them from energy totals.
  for (const [name, prefixes, source] of [['easee', ['property', 'ev1'], 'easee'],
    ['shelly-evse', ['ev2'], 'shelly-evse']]) {
    const signals = prefixes.flatMap(prefix => ['active_power', 'import_energy_counter',
      ...['current', 'voltage', 'energy'].flatMap(field => [1, 2, 3].map(phase => `${field}_l${phase}`))]
      .map(field => `${prefix}_${field}`));
    const readings = Object.fromEntries(signals.flatMap(signal => {
      const row = read(signal, source);
      return row ? [[signal, row]] : [];
    }));
    if (name === 'easee' && store) {
      const counter = store.db.prepare(`SELECT value,source_time,received_at,quality FROM active_energy_audits
        WHERE source='easee' AND signal='property_import_energy_counter' AND source_time<=? AND received_at<=?
        ORDER BY source_time DESC,id DESC LIMIT 1`).get(at, at);
      const session = store.db.prepare(`SELECT payload FROM active_events WHERE type='charging-session-check'
        AND at<=? AND json_extract(payload,'$.end')<=? ORDER BY at DESC,id DESC LIMIT 1`).get(at, at);
      const check = session ? JSON.parse(session.payload) : null;
      for (const [signal, row] of [
        ['property_import_energy_counter', counter && { value: counter.value, observedAt: counter.source_time,
          sourceTime: counter.source_time, receivedAt: counter.received_at, quality: JSON.parse(counter.quality) }],
        ['ev1_session_energy_check', check && { value: check.referenceKwh, observedAt: check.end,
          sourceTime: check.end, receivedAt: null, quality: check.quality }],
      ]) if (row) readings[signal] = { ...row, signal, source, unit: 'kWh',
        readOnly: true, recorded: true, snapshotAt: at, available: false, usable: false, usableForControl: false };
    }
    if (providers[name] || Object.keys(readings).length) providers[name] = { ...providers[name],
      source, status: 'snapshot', readOnly: true, recorded: true, snapshotAt: at,
      connected: null, healthy: null, controlReady: false, recording: false, reason, readings };
  }
  const circulationDevice = config.connections?.equipment?.devices?.find(device => device.id === 'dhwr' && device.enabled);
  const circulation = read('dhwr_active', 'shelly-mqtt', 'dhwr');
  const circulationConfigured = Boolean(circulationDevice || circulation);
  const circulationRequest = state(input === 'simulated' ? 'executor:simulated' : 'executor:home')?.dhwrRequested;
  const readings = Object.fromEntries(Object.entries(H66_REGISTERS).flatMap(([register, definition]) => {
    // The decoder's register name differs from this one recorded signal.
    const row = read(definition.signal === 'integral' ? 'heating_integral' : definition.signal, 'husdata-h66');
    return row ? [[register, { ...row, register }]] : [];
  }));
  const outlook = at === null ? { prices: [], forecast: [], spot: [] }
    : assembleOutlook(state('provider:market'), state('provider:weather'), state(`contract:${input}`), at);
  const { backupDirectory: _directory, fullVerificationIntervalMs: _verification, ...recordingConfiguration } = config.recording ?? {};
  // Recorder construction configures pure read helpers only; status never
  // records, samples, extends coverage or prunes an existing recorder state.
  const recording = store ? new Recorder(store, { config: recordingConfiguration, clock: () => at }).status(at)
    : { parameters: [], exactParameters: [], measuredDatabaseBytes: 0 };
  return { settings, automation, readView: { source: 'verified-snapshot', snapshotAt: at, liveAvailable: false,
    settingsSource: savedSettings ? 'recorded-snapshot' : 'local-configuration',
    equipmentConfigurationSource: 'local-configuration',
    message: 'Recorded data and settings are read-only. Live connections and device control are unavailable.',
    ...(settingsError ? { settingsError } : {}),
    configurationMessage: savedSettings ? 'Home settings were recorded in this snapshot. Equipment mappings and recording limits come from this computer’s configuration.'
      : `${settingsError ?? 'No Home settings were saved in this snapshot.'} Shown Home defaults, equipment mappings and recording limits come from this computer’s configuration.` },
    decision: { ...(snapshot?.decision ?? {}), recorded: true, readOnly: true, snapshotAt: at },
    execution: { status: 'read-only', reason }, override: copy(automationState?.features.home.pause ?? null),
    ...outlook, providers, configuredPrices: null,
    electricityRatesDiffer: at !== null && configuredRatesDiffer(state(`contract:${input}`), config.priceSettings, at),
    equipment: equipmentSnapshot(config, read, snapshot),
    equipmentTests: { ...unavailable, active: null }, equipmentControls: { ...unavailable },
    heatingTests: { ...unavailable, commands: [], lastResult: state(`heating-test:${input}`),
      lastResults: Object.fromEntries(['heating', 'circulation'].map(control =>
        [control, state(`heating-test:${input}:${control}`)])) },
    dhwr: { ...unavailable, active: false, actualOn: null, confirmed: false, recorded: true, snapshotAt: at,
      requestedAt: circulationRequest?.at ?? null,
      stopRequestedAt: circulationRequest?.on === false ? circulationRequest.at : null,
      feedback: { configured: circulationConfigured, stateConfigured: circulationConfigured, powerConfigured: false,
        deviceId: circulationConfigured ? 'dhwr' : null, available: false,
        basis: circulation?.basis ?? null, state: circulation, power: null,
        readOnly: true, recorded: true, snapshotAt: at } },
    preheatValves: floorSnapshot(snapshot, read, unavailable),
    h66: { available: false, connected: null, brokerConnected: null, writesEnabled: false,
      controlsReady: false, reason, readings, controls: {}, documentation: H66_DOCUMENTATION,
      readOnly: true, recorded: true, snapshotAt: at },
    recording: { ...recording, historyRevision: snapshot?.publication.generation ?? null,
      measuredDatabaseBytes: snapshot?.publication.bytes ?? 0, readOnly: true, recorded: true, snapshotAt: at },
    garage: garageSnapshot(snapshot, read),
  };
}
