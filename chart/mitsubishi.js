import { actionReceiptRecent, createReceiptTracker } from './action-receipts.js';
import { isReadOnlyReplica } from './replica-status.js';
import { setStatusDetail } from './status-details.js';

export const mitsubishiSettings = Object.freeze({
  power: { label: 'Power', description: 'Native pump power setting.' },
  mode: { label: 'Operating mode', description: 'Mode selected on the heat pump.' },
  targetC: { label: 'Native thermostat', unit: '°C', description: 'Pump thermostat setting; separate from measured room temperature.' },
  fan: { label: 'Fan setting', description: 'Requested indoor fan setting; actual fan operation may differ.' },
  vane: { label: 'Vertical vane', description: 'Up/down airflow setting.' },
  wideVane: { label: 'Horizontal vane', description: 'Left/right airflow setting.' },
});
const telemetryMetadata = {
  indoorTemperature: ['Pump control temperature', 'Temperatures', '°C', 'Temperature used by the pump’s thermostat.', 'The pump may use its internal sensor or a supplied external temperature, including an offset. This is not necessarily measured room air.'],
  outdoorTemperature: ['Pump outdoor temperature', 'Temperatures', '°C', 'Temperature reported by the outdoor unit.'],
  power: ['Electrical input', 'Electricity', 'W', 'Native electrical input; accuracy remains unverified unless checked.'],
  energy: ['Cumulative energy', 'Electricity', 'kWh', 'Decoded native cumulative electricity reading.'],
  energyCounterRaw: ['Raw energy counter', 'Diagnostics', '', 'Raw counter; no energy unit or consumption is inferred.'],
  compressorActive: ['Compressor state', 'Operation', '', 'Reported compressor activity; separate from the power setting.'],
  compressorFrequency: ['Compressor frequency', 'Operation', 'Hz', 'Reported compressor frequency; not measured electrical power.'],
  actualFan: ['Actual fan', 'Operation', '', 'Reported fan operation; separate from the selected fan setting.'],
  defrost: ['Defrost', 'Operation', '', 'Native defrost indication.'],
  preheat: ['Preheat', 'Operation', '', 'Native preheat indication.'],
  standby: ['Standby', 'Operation', '', 'Native standby indication.'],
  faultRaw: ['Raw fault bytes', 'Diagnostics', '', 'Uninterpreted native diagnostic bytes; this is not a fault diagnosis.'],
};
const readingGroups = ['Operation', 'Temperatures', 'Pump settings', 'Electricity', 'Diagnostics'];
const readingOrder = new Map([
  ...Object.keys(telemetryMetadata).map(key => `telemetry-${key}`),
  ...Object.keys(mitsubishiSettings).map(key => `native-${key}`),
].map((key, index) => [key, index]));
const compareReadings = (a, b) => readingGroups.indexOf(a.group) - readingGroups.indexOf(b.group)
  || (readingOrder.get(a.key) ?? readingOrder.size) - (readingOrder.get(b.key) ?? readingOrder.size)
  || a.key.localeCompare(b.key, 'en');
const aliases = {
  garage_native_indoor_temperature: 'indoorTemperature', garage_native_outdoor_temperature: 'outdoorTemperature',
  garage_power: 'power', garage_native_energy: 'energy', garage_compressor_frequency: 'compressorFrequency',
  garage_compressor_active: 'compressorActive', garage_native_defrost: 'defrost',
  garage_native_energy_raw: 'energyCounterRaw', garage_native_actual_fan: 'actualFan',
  garage_native_preheat: 'preheat', garage_native_standby: 'standby', garage_native_fault_raw: 'faultRaw',
};
const words = value => String(value ?? '').replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll(/[_-]/g, ' ').replace(/^./, letter => letter.toUpperCase());
const clock = at => Number.isFinite(at) ? new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Helsinki',
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(at) : null;
const scalar = value => typeof value === 'boolean' || typeof value === 'string' && value.length > 0 || Number.isFinite(value);
const nativeCurrent = (reading, now) => reading?.usable === true && Number.isFinite(reading.measuredAt)
  && reading.measuredAt <= now && (Object.hasOwn(reading, 'expiresAt') ? reading.expiresAt > now : now - reading.measuredAt < 120_000);
const nativeReadOnly = status => !status || status.readOnly === true || status.garage?.readOnly === true
  || status.input === 'offline' || isReadOnlyReplica(status);
const nativePending = result => ['pending', 'published', 'accepted'].includes(result?.status);
export function mitsubishiValue(setting, value, unit = mitsubishiSettings[setting]?.unit ?? '') {
  if (setting === 'compressorActive') return typeof value === 'boolean' ? value ? 'Running' : 'Idle' : 'Unavailable';
  if (!scalar(value)) return 'Unavailable';
  const formatted = typeof value === 'boolean' ? value ? 'Yes' : 'No'
    : Number.isFinite(value) ? new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 }).format(value) : words(value);
  return `${formatted}${unit && unit !== 'boolean' && unit !== 'raw' ? ` ${unit === 'degC' ? '°C' : unit}` : ''}`;
}

/** The unit reports another target and nothing is under way to change it, for
 * example after the other computer sent its own selection during an outage.
 * ST-MQ never resends a target by itself, so say how to do it. */
export function garageTargetMismatch(garage = {}) {
  const control = garage.adapter?.control, selected = garage.requestedTargetC;
  if (garage.readOnly === true || garage.controlAvailable !== true || garage.targetConfirmed === true
    || !Number.isFinite(selected) || !Number.isFinite(control?.targetC) || control.externalEnabled === false
    || control.targetC === selected) return null;
  return `The heat-pump controller uses ${mitsubishiValue('targetC', control.targetC)}. Select ${words(garage.mode)} again to send ${mitsubishiValue('targetC', selected)}.`;
}

/** The application room target and native thermostat readback have different owners. */
export function mitsubishiRoomTemperature(garage = {}) {
  if (!Number.isFinite(garage.requestedTargetC)) return null;
  if (garage.readOnly === true) return { value: mitsubishiValue('targetC', garage.requestedTargetC),
    basis: 'Recorded room setting', active: false, progress: 'Live control is unavailable in this view.',
    detail: 'Saved room target from recorded history; not confirmation of current pump settings or heating.' };
  return { value: mitsubishiValue('targetC', garage.requestedTargetC), basis: 'Selected room target',
    active: garage.targetConfirmed === true,
    progress: garage.targetConfirmed === true ? 'The heat-pump controller confirmed the selected target.' : garageTargetMismatch(garage) ?? 'Waiting for heat-pump controller confirmation.',
    detail: `Selected room target: ${mitsubishiValue('targetC', garage.requestedTargetC)}. It stays selected until changed. The native thermostat setting and reported control temperature can differ while local temperature control is active. This selection does not confirm that the compressor is running.` };
}

export const mitsubishiTemperatureControlHelp = 'The native thermostat setting is separate from the Garage room target. Choose Normal or Away in Heating control to set the room target. While local room regulation is enabled, use the Normal target editor; the native thermostat is managed by the heat-pump controller. Native power and operating-mode changes remain in effect; selecting a room target does not turn an OFF pump on.';

/** Present reported settings and diagnostic measurements without promoting
 * provisional telemetry to control evidence or interpreting raw units. */
function mitsubishiReadingCandidates(garage = {}, now = Date.now()) {
  const adapter = garage.adapter ?? {}, native = adapter.native ?? {}, readbacks = native.readbacks ?? {};
  const connected = adapter.connected === true && adapter.health?.deviceOnline !== false && adapter.health?.pumpCommunicating !== false;
  const rows = [];
  const add = (key, label, group, unit, description, reading, value, nativeSetting) => {
    const at = reading?.measuredAt ?? reading?.sourceTime ?? (key === 'power' && nativeSetting ? native.powerAt : null);
    const quality = Array.isArray(reading?.quality) ? reading.quality : reading?.quality ? [reading.quality] : [];
    const supported = reading?.supported !== false;
    const fresh = connected && Number.isFinite(at) && at <= now
      && (nativeSetting && Object.hasOwn(reading ?? {}, 'expiresAt') ? reading.expiresAt > now : now - at < 120_000)
      && reading?.stale !== true && !quality.some(value => /stale|invalid|unavailable|unsupported|unknown|sentinel/i.test(value));
    const valid = scalar(value) && (key !== 'compressorActive' || typeof value === 'boolean');
    const observed = supported && valid && Number.isFinite(at) && at <= now
      && !quality.some(flag => /unknown|unsupported|invalid|sentinel|units-unverified/i.test(flag));
    const available = observed && fresh && !quality.includes('retained')
      && reading?.available !== false && (!nativeSetting || reading?.usable !== false);
    const last = mitsubishiValue(key, value, unit);
    const recorded = observed && (garage.readOnly === true || reading?.readOnly === true);
    const qualifier = recorded ? 'Recorded' : !supported ? 'Unsupported' : !scalar(value) ? 'No reading' : !valid ? 'Invalid reading'
      : !fresh ? 'Stale or unavailable' : !available ? 'Unavailable' : nativeSetting ? 'Reported value'
        : reading?.accuracyVerified === true ? 'Verified' : 'Provisional';
    const detail = [description, !supported ? 'This reading is unsupported or its meaning is not established.' : '',
      !valid ? 'No usable value has been reported.' : !available ? `Current value unavailable. Last reported: ${last}.`
        : `Reported: ${last}.`, at != null && clock(at) ? `Measured ${clock(at)}.` : 'Measurement time unavailable.',
    Number.isFinite(reading?.receivedAt) ? `Received ${clock(reading.receivedAt)}.` : '',
    quality.length ? `Quality: ${quality.map(words).join(', ')}.` : '',
    !nativeSetting && scalar(value) ? reading?.accuracyVerified === true ? 'Measurement accuracy verified.'
      : 'Measurement accuracy has not been verified.' : '',
    reading?.usable === false ? 'Not qualified as control or metering evidence.' : ''].filter(Boolean).join('\n\n');
    rows.push({ key: `${nativeSetting ? 'native' : 'telemetry'}-${key}`, label, group, description,
      value: available || recorded ? last : 'Unavailable', available, observed, recorded, qualifier, detail });
  };
  for (const key of new Set([...Object.keys(mitsubishiSettings), ...Object.keys(readbacks)])) {
    const meta = mitsubishiSettings[key] ?? { label: words(key), description: 'Additional setting reported by the heat pump.' };
    const reading = readbacks[key] ?? (native[key] && typeof native[key] === 'object' ? native[key] : {});
    const value = reading.value ?? native[key];
    add(key, meta.label, 'Pump settings', meta.unit, meta.description, reading, value, true);
  }
  const telemetry = adapter.telemetry ?? {}, fields = new Map();
  for (const [signal, reading] of Object.entries(telemetry)) {
    const key = aliases[signal] ?? signal;
    if (!fields.get(key) || Object.hasOwn(telemetryMetadata, signal)) fields.set(key, reading);
  }
  for (const key of new Set([...Object.keys(telemetryMetadata), ...fields.keys()])) {
    const reading = fields.get(key);
    const [label, group, unit, description, explanation] = telemetryMetadata[key] ?? [words(key), 'Diagnostics', reading?.unit ?? '', 'Additional diagnostic reported by the heat pump.'];
    add(key, label, group, unit, description, reading ? { ...reading, supported: reading.supported === true } : undefined, reading?.value, false);
    if (explanation) rows.at(-1).detail = `${explanation}\n\n${rows.at(-1).detail}`;
  }
  return rows.sort(compareReadings);
}

export function mitsubishiReadings(garage = {}, now = Date.now()) {
  return mitsubishiReadingCandidates(garage, now).filter(row => row.observed);
}

/** Remember which fields this view has actually seen, not assumed capabilities.
 * Old values are only used in explanations; they never become current readings. */
export function createMitsubishiReadingView() {
  const seen = new Map();
  return (garage, now = Date.now()) => {
    const candidates = mitsubishiReadingCandidates(garage, now);
    const current = new Map(candidates.map(row => [row.key, row]));
    for (const row of candidates) if (row.observed) seen.set(row.key, row);
    return [...seen.values()].map(previous => {
      const row = current.get(previous.key);
      if (row?.observed) return row;
      return { ...previous, ...row, value: 'Unavailable', available: false,
        qualifier: row?.qualifier ?? 'No reading',
        detail: `${row?.detail ?? 'No current report received.'}\n\nLast valid report:\n${previous.detail}` };
    }).sort(compareReadings);
  };
}

export function mitsubishiCompressor(garage = {}, now = Date.now()) {
  const reading = mitsubishiReadingCandidates(garage, now).find(row => row.key === 'telemetry-compressorActive');
  return { ...reading, value: reading.available ? reading.value : reading.recorded ? `${reading.value} · recorded` : 'Unknown' };
}

const readingViews = new WeakMap();
export function renderMitsubishiReadings(document, status) {
  const root = document.getElementById('garage-native-readings');
  if (!root) return;
  if (!readingViews.has(root)) readingViews.set(root, createMitsubishiReadingView());
  const rows = readingViews.get(root)(status?.garage, status?.now), groups = [...new Set(rows.map(row => row.group))];
  const fold = document.getElementById('garage-readings-details');
  if (fold) fold.hidden = !rows.length;
  for (const table of [...root.children]) if (!groups.includes(table.dataset.group)) table.remove();
  for (const [groupIndex, group] of groups.entries()) {
    let table = [...root.children].find(node => node.dataset.group === group);
    if (!table) {
      table = document.createElement('table'); table.className = 'h66-table mitsubishi-table'; table.dataset.group = group;
      const caption = document.createElement('caption'); caption.textContent = group;
      table.append(caption, document.createElement('tbody')); root.append(table);
    }
    if (root.children[groupIndex] !== table) root.insertBefore(table, root.children[groupIndex] ?? null);
    const body = table.querySelector('tbody'), readings = rows.filter(row => row.group === group);
    for (const row of [...body.children]) if (!readings.some(reading => reading.key === row.dataset.reading)) row.remove();
    for (const [index, reading] of readings.entries()) {
      let row = [...body.children].find(node => node.dataset.reading === reading.key);
      if (!row) {
        row = document.createElement('tr'); row.dataset.reading = reading.key;
        const title = document.createElement('th'); title.scope = 'row';
        const description = document.createElement('small'); description.className = 'h66-reading-description';
        title.append(document.createElement('span'), description); row.append(title, document.createElement('td'));
      }
      if (body.children[index] !== row) body.insertBefore(row, body.children[index] ?? null);
      row.children[0].children[0].textContent = reading.label;
      row.children[0].children[1].textContent = reading.description;
      const cell = row.children[1]; cell.classList.toggle('stale', !reading.available);
      let value = cell.querySelector('strong'), qualifier = cell.querySelector('small');
      if (!value) { value = document.createElement('strong'); qualifier = document.createElement('small');
        qualifier.className = 'equipment-reading-qualifier'; cell.append(value, qualifier); }
      qualifier.textContent = reading.qualifier;
      setStatusDetail(value, { key: `mitsubishi-${reading.key}`, label: reading.value, title: reading.label, detail: reading.detail });
    }
  }
}

export function mitsubishiControl(status, setting) {
  const controls = status?.garage?.nativeControls ?? {}, selected = controls.settings?.[setting] ?? {};
  const writable = !nativeReadOnly(status);
  const hasCurrent = !Object.hasOwn(selected, 'expiresAt') || nativeCurrent(selected, status.now ?? Date.now());
  return { ...selected, available: writable && controls.available === true && selected.available === true
    && selected.supported === true && scalar(selected.value) && hasCurrent && !controls.busy && !controls.pending,
  reason: !writable ? 'This computer is read-only. Make changes on the master computer.'
    : selected.reason ?? controls.reason ?? (controls.pending ? 'Waiting for the previous heat-pump change.'
      : !hasCurrent ? 'Waiting for a current report of this setting.' : 'Waiting for a supported native control connection.') };
}
export function mitsubishiResult(result, now = Date.now()) {
  if (!result || !actionReceiptRecent(result.requestedAt, now)) return '';
  const setting = mitsubishiSettings[result.setting]?.label ?? 'Heat-pump setting';
  const request = `${setting} · ${mitsubishiValue(result.setting, result.value)} requested.`;
  if (result.superseded) return `${request} Previously confirmed. The pump later reported ${mitsubishiValue(result.setting, result.observedValue)}.`;
  if (result.confirmed || result.status === 'native-confirmed') return `${request} Confirmed by the pump${clock(result.nativeConfirmedAt) ? ` at ${clock(result.nativeConfirmedAt)}` : ''}.`;
  if (nativePending(result)) return `${request} Still waiting for fresh pump confirmation.`;
  if (result.status === 'uncertain' && result.matchesReadback) return `${request} The pump now reports this value. The request outcome is uncertain.`;
  if (result.status === 'uncertain') return `${request} Outcome uncertain. ${scalar(result.currentValue)
    ? `The latest pump report shows ${mitsubishiValue(result.setting, result.currentValue)}.`
    : 'Check the reported value for this setting before retrying.'}`;
  if (result.status === 'superseded') return `${request} Request superseded.${result.reason ? ` ${words(result.reason)}.` : ''}`;
  return `${request} ${words(result.status ?? 'unconfirmed')}.${result.reason ? ` ${words(result.reason)}.` : ''}`;
}

export function createMitsubishiControls({ document, request, onStatus = () => {}, onBusy = () => {},
  beforeRequest = () => {}, afterRequest = () => {}, blocked = () => false }) {
  const $ = id => document.getElementById(id), form = $('garage-native-form'), setting = $('garage-native-setting');
  const select = $('garage-native-value'), input = $('garage-native-temperature'), submit = $('garage-native-submit');
  const message = $('garage-native-message'), seenSettings = new Set();
  let status = null, busy = false, closed = false, edited = false, optionSignature = null, settingSignature = null, pointerSelection = false;
  let localFeedback = null;
  const trackReceipt = createReceiptTracker();
  const receiptKey = receipt => receipt && (receipt.commandId ?? `${receipt.requestedAt}:${receipt.setting}:${receipt.value}`);
  const refreshControls = () => {
    if (!form) return;
    const control = mitsubishiControl(status, setting.value), locked = closed || busy || blocked();
    setting.disabled = locked;
    select.disabled = locked || !control.available || setting.value === 'targetC';
    input.disabled = locked || !control.available || setting.value !== 'targetC';
    submit.disabled = locked || !control.available;
    submit.textContent = 'Apply to heat pump';
    form.setAttribute('aria-busy', String(busy || Boolean(status?.garage?.nativeControls?.busy || status?.garage?.nativeControls?.pending)));
  };
  const render = ({ useReadback = false } = {}) => {
    if (!form) return;
    const known = Object.keys(mitsubishiSettings).filter(key => {
      const capability = status?.garage?.nativeControls?.settings?.[key];
      if (capability?.supported === true && scalar(capability.value)) seenSettings.add(key);
      return seenSettings.has(key);
    });
    const fold = $('garage-native-control-details');
    if (fold) fold.hidden = !known.length;
    form.hidden = !known.length;
    if (settingSignature !== JSON.stringify(known)) {
      const previous = setting.value;
      setting.replaceChildren();
      for (const key of known) { const option = document.createElement('option'); option.value = key;
        option.textContent = mitsubishiSettings[key].label; setting.append(option); }
      setting.value = known.includes(previous) ? previous : known[0] ?? '';
      if (setting.value !== previous) edited = false;
      settingSignature = JSON.stringify(known);
    }
    if (!known.length) { refreshControls(); return; }
    const key = setting.value, control = mitsubishiControl(status, key), numeric = key === 'targetC';
    const room = mitsubishiRoomTemperature(status?.garage), roomStatus = $('garage-room-temperature-status');
    if (roomStatus) {
      roomStatus.hidden = !numeric || !room;
      roomStatus.textContent = numeric && room ? `${room.basis} · ${room.value}` : '';
    }
    const temperatureHelp = $('garage-native-temperature-help');
    if (temperatureHelp) temperatureHelp.hidden = !numeric;
    setStatusDetail($('garage-native-temperature-details'), { key: 'mitsubishi-temperature-control',
      label: 'How it works', title: 'Room temperature control',
      detail: mitsubishiTemperatureControlHelp });
    const values = (control.values ?? []).filter(scalar), signature = JSON.stringify([key, values]);
    $('garage-native-temperature-field').hidden = !numeric; $('garage-native-value-field').hidden = numeric;
    input.min = control.min ?? ''; input.max = control.max ?? ''; input.step = control.step ?? 'any';
    if (optionSignature !== signature) {
      const previous = select.value; select.replaceChildren();
      const placeholder = document.createElement('option'); placeholder.value = ''; placeholder.textContent = 'Select a value';
      select.append(placeholder);
      for (const value of values) { const option = document.createElement('option'); option.value = JSON.stringify(value);
        option.textContent = mitsubishiValue(key, value); select.append(option); }
      select.value = previous; optionSignature = signature;
    }
    if (!edited || useReadback) {
      const shown = control.usable === true || nativeReadOnly(status);
      input.value = numeric && shown && Number.isFinite(control.value) ? String(control.value) : '';
      select.value = shown && values.some(value => value === control.value) ? JSON.stringify(control.value) : '';
    }
    const reading = mitsubishiReadings(status?.garage, status?.now).find(row => row.key === `native-${key}`);
    setStatusDetail($('garage-native-reported'), { key: `mitsubishi-selected-${key}`, title: mitsubishiSettings[key].label,
      label: reading?.value ?? 'Unavailable', detail: reading?.detail ?? 'Waiting for a current reported value.' });
    let statusText = control.available ? '' : /\s/.test(control.reason) ? control.reason : words(control.reason);
    if (!busy) {
      const now = status?.now ?? Date.now(), last = status?.garage?.nativeControls?.result;
      const reading = status?.garage?.nativeControls?.settings?.[last?.setting];
      const at = reading?.measuredAt;
      const key = receiptKey(last);
      const current = !nativeReadOnly(status) && status?.garage?.adapter?.connected === true && nativeCurrent(reading, now);
      const fresh = current && at > (last?.nativeConfirmedAt ?? last?.requestedAt);
      const receipt = trackReceipt(key, last ? { ...last,
        confirmed: last.status === 'native-confirmed', matchesReadback: fresh && reading.value === last.value,
        superseded: last.status === 'native-confirmed' && fresh && reading.value !== last.value,
        observedValue: fresh ? reading.value : null, evidenceAt: fresh ? at : null } : null, now);
      if (localFeedback && (!actionReceiptRecent(localFeedback.at, now) || key && key !== localFeedback.previousId
        && last.requestedAt >= localFeedback.at)) localFeedback = null;
      const text = localFeedback?.text ?? mitsubishiResult(receipt && { ...receipt, currentValue: current ? reading.value : null }, now);
      if (message.textContent !== text) message.textContent = text;
      message.classList.toggle('form-error', localFeedback?.error ?? Boolean(receipt && ['rejected', 'uncertain', 'failed'].includes(receipt.status)));
      if (text && (statusText === text || nativePending(last) && statusText === status?.garage?.nativeControls?.reason)) statusText = '';
    }
    const note = $('garage-native-status');
    note.hidden = !statusText;
    note.textContent = statusText;
    refreshControls();
  };
  const pointerChoice = () => { pointerSelection = true; };
  const keyboardChoice = () => { pointerSelection = false; };
  const change = () => {
    const focusEditor = pointerSelection; pointerSelection = false;
    edited = false;
    if (localFeedback?.validation) localFeedback = null;
    render({ useReadback: true });
    if (focusEditor && document.body.dataset.accessRole === 'admin') {
      // Family users browse settings without moving focus into an editor that
      // the access observer will disable at the end of this event.
      // Finish the native picker interaction before editing, including Samsung Internet on DeX.
      const editor = setting.value === 'targetC' ? input : select;
      if (!editor.disabled && !form.hidden) editor.focus({ preventScroll: true });
      else setting.blur();
    }
  };
  const edit = () => {
    edited = true;
    if (localFeedback?.validation) { localFeedback = null; render(); }
    else refreshControls();
  };
  const send = async event => {
    event.preventDefault();
    const key = setting.value, control = mitsubishiControl(status, key);
    if (closed || busy || blocked() || !control.available) return;
    const at = status?.now ?? Date.now(), previousId = receiptKey(status?.garage?.nativeControls?.result);
    let requestError;
    let value;
    if (key === 'targetC') {
      value = input.value.trim() === '' ? NaN : Number(input.value);
      if (!Number.isFinite(value) || !Number.isFinite(control.min) || !Number.isFinite(control.max)
        || value < control.min || value > control.max || Number.isFinite(control.step) && Math.abs((value - control.min) / control.step - Math.round((value - control.min) / control.step)) > 1e-8) {
        requestError = `Choose a native thermostat setting within the reported range${Number.isFinite(control.min) && Number.isFinite(control.max) ? ` ${control.min}–${control.max} °C` : ''}.`;
      }
    } else {
      try { value = JSON.parse(select.value); } catch { value = undefined; }
      if (!control.values?.some(allowed => allowed === value)) requestError = 'Choose one of the values supported by the pump.';
    }
    if (requestError) { localFeedback = { at, previousId, text: requestError, error: true, validation: true }; render(); return; }
    localFeedback = { at, previousId, text: `${mitsubishiSettings[key].label} · ${mitsubishiValue(key, value)}. Request sent, waiting for fresh pump confirmation.`, error: false };
    busy = true; beforeRequest(); onBusy(true); refreshControls(); message.classList.remove('form-error');
    message.textContent = 'Applying heat-pump setting…';
    try {
      status = await request('/api/garage/native', { setting: key, value }); edited = false;
      onStatus(status);
    } catch (error) { localFeedback = { at, previousId, text: error.message, error: true }; }
    finally { busy = false; onBusy(false); render(); }
    await afterRequest();
  };
  form?.addEventListener('submit', send); setting?.addEventListener('change', change);
  setting?.addEventListener('pointerdown', pointerChoice); setting?.addEventListener('keydown', keyboardChoice);
  setting?.addEventListener('pointercancel', keyboardChoice);
  select?.addEventListener('change', edit); input?.addEventListener('input', edit); refreshControls();
  return { update(value) { status = value; render(); }, refreshControls,
    close() { closed = true; form?.removeEventListener('submit', send); setting?.removeEventListener('change', change);
      setting?.removeEventListener('pointerdown', pointerChoice); setting?.removeEventListener('keydown', keyboardChoice);
      setting?.removeEventListener('pointercancel', keyboardChoice);
      select?.removeEventListener('change', edit); input?.removeEventListener('input', edit); refreshControls(); } };
}
