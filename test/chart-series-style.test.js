import test from 'node:test';
import assert from 'node:assert/strict';
import { historyDatasets, historySeriesAt, defaultPalette } from '../chart/history-model.js';
import { historyTooltipLabel } from '../chart/history-tooltips.js';
import { CHART_VIEW_BY_KEY } from '../src/domain/chart-views.js';
import { HISTORY_AXIS_BY_KEY, SIGNAL_INFO } from '../src/domain/history-series.js';
import { explorerSelection, explorerActivityTrack } from '../chart/series-explorer.js';
import { activityTracks } from '../chart/chart-overlays.js';
import { temperatureIntervalKnots } from '../chart/temperature-curves.js';

const observations = [{ x: 0, y: 15 }, { x: 10, y: 17 }, { x: 20, y: null }, { x: 30, y: 16 }];
const descriptor = (leftSignals, rightSignals = []) => ({ leftSignals, rightSignals });

test('curated view datasets contain only their selected quantities and preserve independent forecast controls', () => {
  const view = CHART_VIEW_BY_KEY.garage;
  const data = historyDatasets({}, view, { ...view.defaults, outdoor_temperature: false, outdoor_forecast: true,
    garage_native_indoor_temperature: true });
  assert.deepEqual(data.map(row => row.key), [...view.leftSignals, ...view.rightSignals]);
  assert(!data.some(row => row.key.endsWith('_price') || row.key === 'model_indoor_temperature'));
  assert.equal(data.find(row => row.key === 'outdoor_forecast').hidden, false);
  assert.equal(data.find(row => row.key === 'outdoor_temperature').hidden, true);
  assert.equal(data.find(row => row.key === 'garage_native_indoor_temperature').hidden, false);
  assert.equal(new Set(['garage_temperature', 'garage_temperature_2', 'garage_native_indoor_temperature']
    .map(key => data.find(row => row.key === key).borderColor)).size, 3);
});

test('axis strokes do not change interpolation and forecast or price patterns take precedence', () => {
  const keys = ['bedroom_temperature', 'garage_native_indoor_temperature', 'garage_pipe_front_temperature', 'room_setting',
    'learning_indoor_temperature', 'outdoor_forecast', 'solar_forecast', 'solar_radiation', 'model_solar_radiation', 'spot_price'];
  const series = Object.fromEntries(keys.map(key => [key, observations]));
  for (const axis of ['left', 'right']) {
    const data = historyDatasets(series, axis === 'left' ? descriptor(keys) : descriptor([], keys));
    for (const row of data) {
      const forecast = ['outdoor_forecast', 'solar_forecast'].includes(row.key);
      const solarEstimate = ['solar_radiation', 'model_solar_radiation'].includes(row.key);
      assert.deepEqual(row.borderDash, forecast ? [8, 3, 2, 3] : solarEstimate ? [] : row.key === 'spot_price' ? [1, 3]
        : axis === 'right' ? [6, 4] : [], row.key);
      assert.equal(row.spanGaps, false);
      assert.equal(row.data, observations, 'Display styles never rewrite source samples');
    }
    for (const key of ['bedroom_temperature', 'garage_native_indoor_temperature', 'garage_pipe_front_temperature', 'outdoor_forecast', 'room_setting', 'learning_indoor_temperature']) {
      assert.equal(data.find(row => row.key === key).cubicInterpolationMode, 'monotone');
      assert.equal(data.find(row => row.key === key).stepped, false);
    }
    for (const key of ['model_solar_radiation'])
      assert.equal(data.find(row => row.key === key).stepped, true, key);
  }
});

test('recorded quantities use deliberate time semantics across axes, with no phase fills', () => {
  const keys = ['property_power', 'auxiliary_power', 'ev1_current_l1', 'compressor_hours', 'model_coefficient_heat_loss',
    'compressor_active', 'heating_integral', 'caravan_humidity', 'firewood_load', 'garage_native_energy'];
  for (const axis of ['left', 'right']) {
    const datasets = historyDatasets(Object.fromEntries(keys.map(key => [key, observations])),
      axis === 'left' ? descriptor(keys) : descriptor([], keys));
    const byKey = Object.fromEntries(datasets.map(row => [row.key, row]));
    for (const key of keys.slice(0, 6).filter(key => key !== 'compressor_hours')) assert.equal(byKey[key].stepped, true, `${axis}: ${key}`);
    assert.equal(byKey.compressor_hours.showLine, false);
    assert.equal(byKey.compressor_hours.pointBackgroundColor, 'transparent');
    assert.equal(byKey.heating_integral.stepped, false);
    assert.equal(byKey.heating_integral.cubicInterpolationMode, 'default');
    assert.equal(byKey.caravan_humidity.cubicInterpolationMode, 'monotone');
    for (const key of ['firewood_load', 'garage_native_energy']) {
      assert.equal(byKey[key].showLine, false);
      assert(byKey[key].pointRadius >= 4);
    }
    assert.equal(byKey.auxiliary_power.fill, false);
    assert.equal(byKey.ev1_current_l1.fill, false);
  }
});

test('disabled interpolation makes every connected series stepped while preserving marker presentation on either axis', () => {
  const keys = [...new Set(Object.values(HISTORY_AXIS_BY_KEY).flatMap(axis => axis.signals))];
  const series = Object.fromEntries(keys.map(key => [key, observations]));
  const before = structuredClone(series);
  const markerKinds = new Set();
  for (const axis of ['left', 'right']) {
    const view = axis === 'left' ? descriptor(keys) : descriptor([], keys);
    const defaults = historyDatasets(series, view);
    const enabled = historyDatasets(series, view, {}, undefined, { interpolation: true });
    assert.deepEqual(enabled, defaults, 'Explicitly enabling interpolation preserves all default dataset behavior');
    const disabled = historyDatasets(series, view, {}, undefined, { interpolation: false });
    for (const [index, row] of disabled.entries()) {
      const original = defaults[index];
      assert.deepEqual(row.data, original.data, row.key);
      assert.deepEqual(row.borderDash, original.borderDash, row.key);
      assert.equal(row.borderColor, original.borderColor, row.key);
      assert.equal(row.spanGaps, false, row.key);
      if (original.showLine) {
        assert.equal(row.showLine, true, row.key);
        assert.equal(row.stepped, row.key.endsWith('_price') ? 'before' : true, `${axis}: ${row.key}`);
        assert.equal(row.cubicInterpolationMode, 'default', row.key);
        assert.equal(row.tension, 0, row.key);
      } else {
        markerKinds.add(row.kind);
        for (const property of ['showLine', 'stepped', 'pointStyle', 'pointRadius', 'pointHoverRadius', 'pointHitRadius',
          'pointBackgroundColor', 'pointBorderColor', 'pointBorderWidth'])
          assert.deepEqual(row[property], original[property], `${row.key}: ${property}`);
      }
    }
  }
  assert.deepEqual([...markerKinds].sort(), ['audit', 'daily', 'event', 'interval-energy', 'session']);
  assert.deepEqual(series, before, 'Changing display modes does not rewrite any source observations');
});

test('charging bands stay semantically coloured and translucent without changing measured totals', () => {
  const view = CHART_VIEW_BY_KEY.power;
  const series = { property_power: [{ x: 0, y: 10 }, { x: 10, y: 10 }],
    charger_power: [{ x: 0, y: 2 }, { x: 10, y: 2 }], charger2_power: [{ x: 0, y: 3 }, { x: 10, y: 3 }],
    auxiliary_power: [{ x: 0, y: 4 }, { x: 10, y: 4 }] };
  const data = historyDatasets(series, view, { ...view.defaults, auxiliary_power: true });
  const charger = data.find(row => row.key === 'charger_power'), charger2 = data.find(row => row.key === 'charger2_power');
  assert.equal(charger.borderColor, defaultPalette.ev);
  assert.equal(charger2.borderColor, defaultPalette.ev2);
  assert.notEqual(charger.backgroundColor, charger.borderColor);
  assert.equal(charger2.data[0].y, 5);
  assert.equal(charger2.data[0].componentValue, 3);
  assert.equal(data.find(row => row.key === 'property_power').data, series.property_power);
  assert.equal(data.find(row => row.key === 'auxiliary_power').data, series.auxiliary_power);
});

test('temperature knot reduction keeps changed readings and source evidence without fabricating envelope gaps', () => {
  const points = [
    { x: 0, y: 10, intervalStart: 0, intervalEnd: 10, source: 'room' },
    { x: 5, y: 11, intervalStart: 0, intervalEnd: 10, source: 'room' },
    { x: 9, y: 11, intervalStart: 0, intervalEnd: 10, source: 'room' },
    { x: 20, y: 12, intervalStart: 20, intervalEnd: 30, source: 'room' },
    { x: 25, y: 12, intervalStart: 20, intervalEnd: 30, source: 'external' },
    { x: 30, y: null },
  ];
  const reduced = temperatureIntervalKnots(points);
  assert(reduced.includes(points[0]) && reduced.includes(points[1]), 'Real changes within an interval survive');
  assert(reduced.includes(points[3]) && reduced.includes(points[4]), 'A source change survives');
  assert.deepEqual(reduced.filter(point => point.y === null), [points[5]], 'Reduced-away intervals are not missing-data evidence');
  assert(reduced.every(point => points.includes(point)), 'Every plotted knot retains its original provenance');
  const encoded = [0, 10, 20].flatMap(start => [start, start + 9].map(x => ({
    x, y: start, intervalStart: start, intervalEnd: start + 10, quality: ['good'], source: 'room',
  })));
  assert.deepEqual(temperatureIntervalKnots(JSON.parse(JSON.stringify(encoded))).map(point => point.x), [0, 10, 20, 29],
    'JSON-decoded quality arrays do not restore artificial staircase edges');
});

test('optional same-phase charger bands retain phase hues with distinct source shades', () => {
  const view = CHART_VIEW_BY_KEY.phases;
  const points = Array.from({ length: 60 }, (_, x) => ({ x, y: x % 4 }));
  const datasets = historyDatasets(Object.fromEntries(view.leftSignals.map(key => [key, points])), view);
  for (const phase of [1, 2, 3]) {
    const rows = ['property', 'ev1', 'ev2'].map(prefix => datasets.find(row => row.key === `${prefix}_current_l${phase}`));
    assert.equal(rows[0].borderColor, defaultPalette[`phase${phase}`]);
    assert.equal(new Set(rows.map(row => row.borderColor)).size, 3, 'Sources remain distinguishable on the same phase');
    assert.deepEqual(rows.map(row => row.borderDash), [[], [], []]);
    assert(rows.every(row => row.pointStyle === 'circle'));
    assert(rows.slice(1).every(row => row.kind === 'fill' && row.pointRadius.every(radius => radius === 0)));
    assert.equal(rows[0].fill, false);
    assert.equal(rows[1].fill, 'origin');
    assert.equal(rows[2].fill, datasets.indexOf(rows[1]));
    assert(rows.every(row => row.stepped === true));
  }
});

test('comparable equipment roles have distinct colours within each view', () => {
  for (const keys of [
    ['supply_temperature', 'return_temperature', 'heating_setpoint', 'maximum_supply_setting'],
    ['model_indoor_temperature', 'model_target_temperature', 'learning_indoor_temperature'],
    ['garage_temperature', 'garage_temperature_2', 'caravan_temperature'],
    ['garage_temperature', 'garage_temperature_2', 'garage_pipe_rear_temperature', 'garage_pipe_front_temperature', 'garage_room_target', 'garage_effective_target'],
    ['heating_pump_speed', 'brine_pump_speed'], ['learning_profit', 'learning_aux_profit'],
    ['compressor_hours', 'dhw_hours', 'auxiliary_3kw_hours', 'auxiliary_6kw_hours'],
  ]) {
    const rows = historyDatasets({}, descriptor(keys));
    assert.equal(new Set(rows.map(row => row.borderColor)).size, keys.length, keys.join(', '));
  }
  for (const keys of [
    ['property_power', 'caravan_power', 'caravan_energy'],
  ]) {
    const rows = historyDatasets({}, descriptor(keys));
    assert.equal(new Set(rows.map(row => row.borderColor)).size, 1, keys.join(', '));
  }
  for (const view of Object.values(CHART_VIEW_BY_KEY).filter(view => [...view.leftSignals, ...view.rightSignals].includes('caravan_temperature'))) {
    assert.equal(historyDatasets({}, view).find(row => row.key === 'caravan_temperature').borderColor, defaultPalette.caravan, view.key);
  }
});

test('every Garage series keeps its colour across named views, explorer, and active-state legend keys', () => {
  for (const [key, info] of Object.entries(SIGNAL_INFO).filter(([key]) => key.startsWith('garage_'))) {
    assert(defaultPalette[info.color], `${key}: declares a supported shared colour`);
    if (info.unit === 'state') {
      const track = explorerActivityTrack(key);
      assert.equal(track.color, info.color, key);
      assert.equal(track.colors[1], track.color, `${key}: active row and series legend match`);
      assert.equal(track.legend.find(entry => entry.value === 1).color, track.color, key);
    } else {
      const views = [...Object.values(CHART_VIEW_BY_KEY).filter(view => [...view.leftSignals, ...view.rightSignals].includes(key)), explorerSelection(key)];
      for (const view of views) {
        const row = historyDatasets({}, view).find(row => row.key === key);
        assert.equal(row.borderColor, defaultPalette[info.color], `${view.key}: ${key}`);
        assert.equal(row.pointBorderColor, row.borderColor, `${view.key}: point and line match`);
      }
    }
  }
  const compressor = activityTracks.find(track => track.key === 'compressorGarage');
  const native = explorerActivityTrack('garage_compressor_active');
  assert.equal(compressor.color, native.color);
  assert.equal(compressor.legend.find(entry => entry.label === 'Running').color, native.colors[1]);
});

test('garage interval and counter tooltips preserve their distinct quantity and evidence', () => {
  const label = (key, raw) => historyTooltipLabel({ dataset: { key, label: 'Garage energy', unit: 'kWh' }, parsed: { x: 10, y: 2 }, raw });
  assert.match(label('garage_native_energy', { auditOnly: true }), /cumulative native meter counter; not interval consumption/);
  assert.doesNotMatch(label('garage_native_energy', { auditOnly: true }), /recorded interval energy/);
  assert.match(label('garage_energy', { basis: 'counter-delta', accuracyVerified: true }), /native meter difference.*accuracy verified/);
  assert.match(label('garage_energy', { basis: 'power-trapezoid', provisional: true, accuracyVerified: false }), /integrated reported power.*provisional estimate.*accuracy unverified/);
  assert.match(label('garage_energy', { basis: 'unsupported-private-value' }), /measurement basis unavailable/);
  assert.doesNotMatch(label('garage_energy', { basis: 'unsupported-private-value' }), /unsupported-private-value/);
});

test('both garage probes and bounded interpreted readings share honest held tails and expiry gaps', () => {
  const reading = { x: 10, y: 12, periodicCoverage: true, observedAt: 10, reportExpiresAt: 40 };
  const keys = ['garage_temperature', 'garage_temperature_2', 'garage_native_indoor_temperature'];
  const source = { range: { from: 0, to: 100 }, now: 20, series: Object.fromEntries(keys.map(key => [key, [reading]])) };
  for (const key of keys) {
    const fresh = historySeriesAt(source, 30)[key].at(-1);
    assert.equal(fresh.x, 30); assert.equal(fresh.y, 12); assert.equal(fresh.observedAt, 10); assert.equal(fresh.carriedForward, true);
    assert.equal(historySeriesAt(source, 50)[key].at(-1).y, null);
  }
  const unbounded = [{ x: 10, y: 12 }];
  assert.equal(historySeriesAt({ ...source, series: { garage_native_indoor_temperature: unbounded } }, 50).garage_native_indoor_temperature, unbounded);
  assert.equal(source.series.garage_temperature_2.length, 1);
});

test('heat-pump, auxiliary-heat and property power keep distinct, consistent colours in both themes', async () => {
  const { readFile } = await import('node:fs/promises');
  const css = await readFile(new URL('../chart/monitor.css', import.meta.url), 'utf8');
  const block = selector => css.slice(css.indexOf(`${selector} {`), css.indexOf('}', css.indexOf(`${selector} {`)));
  const themes = { dark: block(':root'), light: block(':root[data-theme="light"]') };
  const variable = (theme, name) => {
    const value = themes[theme].match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1].trim();
    const reference = value?.match(/^var\(--([a-z0-9-]+)\)$/)?.[1];
    return reference ? variable(theme, reference) : value ?? (theme === 'light' ? variable('dark', name) : undefined);
  };
  const linear = channel => { const c = channel / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const rgb = hex => [1, 3, 5].map(index => linear(parseInt(hex.slice(index, index + 2), 16)));
  const luminance = hex => { const [r, g, b] = rgb(hex); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const oklab = hex => {
    const [r, g, b] = rgb(hex);
    const [l, m, s] = [0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b, 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b,
      0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b].map(Math.cbrt);
    return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
  };
  const distance = (a, b) => 100 * Math.hypot(...oklab(a).map((value, index) => value - oklab(b)[index]));
  for (const theme of ['dark', 'light']) {
    const [surface, property, auxiliary, heatPump] = ['surface', 'chart-property', 'chart-auxiliary', 'chart-compressor-space'].map(name => variable(theme, name));
    for (const [name, color] of Object.entries({ auxiliary, heatPump })) {
      assert.ok(contrast(color, surface) >= 3, `${theme} ${name} line contrast`);
      assert.ok(distance(color, property) >= 10, `${theme} ${name} is distinguishable from property power`);
    }
    assert.ok(distance(auxiliary, heatPump) >= 10, `${theme} auxiliary heat is distinguishable from the heat pump`);
  }
  assert.equal(defaultPalette.auxiliary, variable('dark', 'chart-auxiliary'), 'the default palette is the dark theme');
  assert.equal(defaultPalette.compressorSpace, variable('dark', 'chart-compressor-space'));

  // The heat pump shares the compressor's yellow; the auxiliary colour means the
  // AUX heater everywhere, never a generic warning.
  const datasets = historyDatasets({ property_power: observations, heat_pump_power: observations, auxiliary_power: observations },
    descriptor(['property_power', 'heat_pump_power', 'auxiliary_power']));
  const colourOf = key => datasets.find(dataset => dataset.signal === key || dataset.key === key)?.borderColor;
  assert.equal(colourOf('heat_pump_power'), defaultPalette.compressorSpace);
  assert.equal(colourOf('auxiliary_power'), defaultPalette.auxiliary);
  assert.equal(colourOf('property_power'), defaultPalette.property);
  assert.equal(explorerActivityTrack('compressor_active').color, 'compressorSpace');
  assert.equal(SIGNAL_INFO.garage_frost_active.color, 'alert');
  assert.equal(activityTracks.find(track => track.key === 'operatingMode').colors[3], 'auxiliary');
  assert.equal(activityTracks.find(track => track.key === 'compressorHome').colors[1], 'compressorSpace');
});
