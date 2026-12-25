import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig as readConfig, configurationSource, validateSettings, recordingConfiguration, acquisitionConfiguration, teslamateConfiguration, indoorSensorWeightsConfiguration, haMqttConfiguration, chartConfiguration } from '../src/app/config.js';
import { chargingConfiguration } from '../src/charging/config.js';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const loadConfig = (env = {}, cwd) => readConfig({ HOME: '/missing-stmq-test-home', ...env }, cwd);

test('mqtt is retired at every configuration boundary before storage is touched', t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-retired-input-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'options.json'), database = join(directory, 'st-mq.sqlite');
  const existing = Buffer.from('fixture-existing-database-must-not-be-opened');
  writeFileSync(database, existing);
  const schema = JSON.parse(readFileSync('config.json', 'utf8')).schema;
  assert.equal(schema.controller.input, 'list(simulated|offline|providers)');
  for (const addon of [false, true]) for (const mirrorSlave of [false, true]) {
    for (const fromFile of [false, true]) {
      const options = { controller: { input: fromFile ? 'mqtt' : 'providers', topology: mirrorSlave ? 'mirror' : 'standalone' },
        ...(mirrorSlave ? { mirror: { role: 'slave' } } : {}) };
      const bytes = JSON.stringify(options);
      writeFileSync(path, bytes);
      const env = { STMQ_CONFIG: path, STMQ_DATA_DIR: directory, STMQ_INPUT: fromFile ? 'providers' : 'mqtt',
        ...(addon ? { STMQ_ADDON: '1' } : {}) };
      assert.throws(() => loadConfig(env, directory), /Retired .*mqtt.*providers/);
      assert.equal(readFileSync(path, 'utf8'), bytes);
      assert.deepEqual(readFileSync(database), existing);
      assert.deepEqual(readdirSync(directory).sort(), ['options.json', 'st-mq.sqlite']);
    }
  }
});

const sensors = (ids = ['indoor', 'downstairs', 'bedroom', 'garage']) => ({ devices: ids.map(id => ({
  id, kind: 'temperature', signal: `${id}_temperature`, connection: `mqtt:invented/${id}`, area: id === 'garage' ? 'garage' : 'home',
})) });

test('Home Assistant, npm and default container builds identify the same release', () => {
  const json = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
  const manifest = json('../config.json'), pkg = json('../package.json'), lock = json('../package-lock.json');
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.equal(pkg.name, manifest.slug);
  assert.equal(pkg.private, true, 'The application is not published to npm');
  assert.equal(pkg.version, manifest.version);
  for (const entry of [lock, lock.packages['']]) {
    assert.equal(entry.name, pkg.name);
    assert.equal(entry.version, pkg.version);
  }
  assert.equal(dockerfile.match(/^ARG BUILD_VERSION=(\S+)$/m)?.[1], pkg.version);
  assert.equal(manifest.stage, pkg.version.includes('-') ? 'experimental' : 'stable',
    'The Home Assistant stability label must match the release version');
  assert.deepEqual(manifest.breaking_versions, ['0.9.5', '1.0.0'],
    'Automatic updates must not cross an incompatible database boundary');
});

test('default startup has no global mode with simulated devices, no provider connections and no real comfort target', () => {
  const cfg = loadConfig({}, '/missing-repository');
  assert.equal(cfg.input, 'simulated');
  assert.equal(Object.hasOwn(cfg.settings, 'mode'), false);
  assert.equal(cfg.settings.comfort.targetC, null);
  assert.deepEqual(cfg.connections, {});
  assert.equal(cfg.dbPath, '/missing-repository/var/simulation.sqlite');
  assert.deepEqual(cfg.electricityForecast, { enabled: true });
});
test('Finnish price predictions support explicit opt-out and reject invalid integration settings', t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-price-forecast-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.json');
  const write = options => writeFileSync(path, JSON.stringify(options), { mode: 0o600 });
  write({ electricity: { forecast_enabled: false } });
  assert.deepEqual(loadConfig({ STMQ_CONFIG: path }, directory).electricityForecast, { enabled: false });
  write({ electricity: { forecast_enabled: true } });
  assert.deepEqual(loadConfig({ STMQ_CONFIG: path }, directory).electricityForecast, { enabled: true });
  for (const forecast_enabled of ['true', 1, null]) {
    write({ electricity: { forecast_enabled } });
    assert.throws(() => loadConfig({ STMQ_CONFIG: path }, directory), /forecast_enabled/);
  }
  for (const location of [{ geoloc: { country_code: 'se' } }, { entsoe: { domain: '10Y1001A1001A39I' } }]) {
    write({ ...location, electricity: { forecast_enabled: true } });
    assert.throws(() => loadConfig({ STMQ_CONFIG: path }, directory), /Finnish electricity market/);
  }
});
test('recording and acquisition options are independent, configurable and validated',()=>{
  assert.deepEqual(recordingConfiguration(),{annualBudgetBytes:10000000000,backupDirectory:resolve('.', 'backups'),fullVerificationIntervalMs:0});
  assert.deepEqual(recordingConfiguration({annual_budget_gb:4}),{annualBudgetBytes:4000000000,backupDirectory:resolve('.', 'backups'),fullVerificationIntervalMs:0});
  assert.equal(recordingConfiguration({full_verification_interval_hours:24}).fullVerificationIntervalMs,86400000);
  for (const full_verification_interval_hours of [-1, '24', 8761, true]) assert.throws(() => recordingConfiguration({full_verification_interval_hours}));
  assert.equal(acquisitionConfiguration().easeeIntervalMs,15000);
  assert.equal(acquisitionConfiguration().electricityTelemetryMaxAgeMs,1020000);
  assert.equal(acquisitionConfiguration({electricity_telemetry_max_age_seconds:600}).electricityTelemetryMaxAgeMs,600000);
  assert.throws(()=>acquisitionConfiguration({electricity_telemetry_max_age_seconds:0}));
  assert.equal(acquisitionConfiguration({weather_poll_minutes:60}).weatherIntervalMs,3600000);
  for(const options of [{max_interval_minutes:5},{unknown:1},{annual_budget_gb:-1},{annual_budget_gb:'10'}])assert.throws(()=>recordingConfiguration(options));
  assert.throws(()=>acquisitionConfiguration({easee_poll_seconds:1}));
});
test('recording backup directory defaults to persistent database storage and validates explicit destinations', () => {
  assert.equal(loadConfig({}, '/missing-repository').recording.backupDirectory, '/missing-repository/var/backups');
  assert.equal(loadConfig({ STMQ_ADDON: '1' }, '/missing-repository').recording.backupDirectory, '/config/st-mq/backups');
  assert.equal(recordingConfiguration({ backup_directory: '' }, { databaseDir: '/invented/data' }).backupDirectory, '/invented/data/backups');
  assert.throws(() => recordingConfiguration({ export_directory: '/invented/copies' }), /Unsupported recording/);
  assert.equal(recordingConfiguration({ backup_directory: '~' }).backupDirectory, homedir());
  assert.equal(recordingConfiguration({ backup_directory: '~/database copies' }).backupDirectory, join(homedir(), 'database copies'));
  assert.equal(recordingConfiguration({ backup_directory: '~//database-copies/' }).backupDirectory, join(homedir(), 'database-copies'));
  assert.equal(recordingConfiguration({ backup_directory: '/invented/database-copies/' }).backupDirectory, '/invented/database-copies');
  for (const backup_directory of [null, false, 1, [], {}, ' ', 'database-copies', '~another-user', '~another-user/copies', '/invented/\ncopy', '/invented/\0copy'])
    assert.throws(() => recordingConfiguration({ backup_directory }), /backup_directory/);
});
test('sparse recording destination overrides preserve public budget defaults and reject invalid sources', t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-export-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.json');
  const source = JSON.stringify({ recording: { backup_directory: '~/database-copies' } });
  writeFileSync(path, source, { mode: 0o600 });
  const config = loadConfig({ STMQ_CONFIG: path }, directory);
  assert.deepEqual(config.recording, { annualBudgetBytes: 10_000_000_000, backupDirectory: join(homedir(), 'database-copies'), fullVerificationIntervalMs: 0 });
  assert.equal(readFileSync(path, 'utf8'), source);
  for (const backup_directory of [null, false, 'relative/copies']) {
    const invalid = JSON.stringify({ recording: { backup_directory } });
    writeFileSync(path, invalid, { mode: 0o600 });
    assert.throws(() => loadConfig({ STMQ_CONFIG: path }, directory), /backup_directory/);
    assert.equal(readFileSync(path, 'utf8'), invalid);
  }
});
test('TeslaMate opt-in uses existing MQTT and validates exact car/geofence/namespace settings', t => {
  assert.equal(teslamateConfiguration().enabled, false);
  assert.equal(teslamateConfiguration().homeGeofence, 'Home');
  assert.equal(teslamateConfiguration({carId:'2',maxAgeMs:120000}).carId,'2');
  for (const input of [{charger_identification:true},{chargerIdentification:true},{car_id:2},{charger_assignment:'easee'},
    {chargerAssignment:'auto'},{max_age_seconds:120},{enabled:'true'},{carId:''},{maxAgeMs:0}]) assert.throws(()=>teslamateConfiguration(input));
  const directory = mkdtempSync(join(tmpdir(), 'stmq-teslamate-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'options.json');
  writeFileSync(path, JSON.stringify({ mqtt: { address: '' }, teslamate: { enabled: true } }));
  assert.throws(() => loadConfig({ STMQ_INPUT: 'providers', STMQ_CONFIG: path }, directory), /existing MQTT/);
  writeFileSync(path, JSON.stringify({ mqtt: { address: 'mqtt://invented.invalid' }, teslamate: { enabled: true } }));
  const config = loadConfig({ STMQ_INPUT: 'providers', STMQ_CONFIG: path }, directory);
  assert.equal(config.connections.teslamate.enabled, true);
  assert.equal(config.connections.teslamate.homeGeofence, 'Home');
});
test('optional HA MQTT keeps primary defaults and uses only its own credentials', t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-ha-mqtt-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.json');
  const read = ha => {
    const source = JSON.stringify({ mqtt: { address: 'mqtt://127.0.0.1', user: 'synthetic-primary-user', pw: 'synthetic-primary-password',
      ...(ha === undefined ? {} : { ha }) } });
    writeFileSync(path, source, { mode: 0o600 });
    const config = loadConfig({ STMQ_INPUT: 'providers', STMQ_CONFIG: path }, directory);
    assert.equal(readFileSync(path, 'utf8'), source);
    return config.connections.mqtt;
  };
  for (const ha of [undefined, {}, { address: '', user: '', pw: '' }]) assert.equal(read(ha).ha, undefined);
  const secondary = read({ address: 'mqtt://ha-broker.invalid:1885' });
  assert.equal(secondary.address, 'mqtt://127.0.0.1');
  assert.equal(secondary.user, 'synthetic-primary-user');
  assert.deepEqual(secondary.ha, { address: 'mqtt://ha-broker.invalid:1885', user: '', pw: '' });
  assert.deepEqual(read({ address: 'mqtts://ha-broker.invalid', user: 'synthetic-ha-user', pw: 'synthetic-ha-password' }).ha,
    { address: 'mqtts://ha-broker.invalid', user: 'synthetic-ha-user', pw: 'synthetic-ha-password' });
  assert.equal(haMqttConfiguration({ address: 'wss://ha-broker.invalid/mqtt' }).address, 'wss://ha-broker.invalid/mqtt');
  const manifest = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.options.mqtt.ha, {}, 'Supervisor requires optional nested dictionary containers');
  assert(Object.values(manifest.schema.mqtt.ha).every(type => type.endsWith('?')));
});
test('HA MQTT rejects malformed, ambiguous and unsupported settings without exposing credentials', t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-invalid-ha-mqtt-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.json');
  for (const ha of [null, [], 'synthetic-private-value', { address: null }, { address: false },
    { user: 'synthetic-private-user' }, { pw: 'synthetic-private-password' },
    { address: 'mqtt://ha.invalid', pw: null }, { address: 'mqtt://ha.invalid', fallback: true },
    ...['ha.invalid', 'http://ha.invalid', 'mqtt://', 'mqtt://ha.invalid:0', 'mqtt://ha.invalid/topic',
      'mqtt://ha.invalid?clientId=synthetic-private', 'mqtt://ha.invalid#synthetic-private',
      'mqtt://synthetic-private-user:synthetic-private-password@ha.invalid', ' mqtt://ha.invalid',
      'mqtt://ha.invalid\n'].map(address => ({ address }))]) {
    const source = JSON.stringify({ mqtt: { ha } });
    writeFileSync(path, source, { mode: 0o600 });
    for (const input of ['providers', 'simulated']) assert.throws(() => loadConfig({ STMQ_INPUT: input, STMQ_CONFIG: path }, directory),
      error => /mqtt.ha/.test(error.message) && !error.message.includes('synthetic-private'));
    assert.equal(readFileSync(path, 'utf8'), source);
  }
});
test('paired HA MQTT may be remote while primary stays local and cannot follow the VIP', t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-paired-ha-mqtt-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.json');
  const options = { controller: { input: 'providers', topology: 'pair' }, mqtt: { address: 'mqtt://127.0.0.1',
    ha: { address: 'mqtt://192.0.2.20:1885' } }, pair: { pair_id: 'synthetic-pair',
    token: 'synthetic-pair-token-longer-than-thirty-two-characters', peer_url: 'http://192.0.2.20:1244',
    vip_interface: 'eth0', vip_address: '192.0.2.30' } };
  writeFileSync(path, JSON.stringify(options), { mode: 0o600 });
  const config = loadConfig({ STMQ_CONFIG: path }, directory);
  assert.equal(config.pair.mqtt.address, 'mqtt://127.0.0.1');
  assert.equal(config.connections.mqtt.ha.address, 'mqtt://192.0.2.20:1885');
  assert.equal(config.role, 'slave', 'Configuring a second broker grants no pair authority');
  options.mqtt.ha.address = 'mqtt://192.0.2.30:1883';
  writeFileSync(path, JSON.stringify(options), { mode: 0o600 });
  assert.throws(() => loadConfig({ STMQ_CONFIG: path }, directory), /fixed HA broker address/);
});
test('current equipment topics are exact, own each sensor and preserve the private source', t => {
  const directory = mkdtempSync(join(tmpdir(),'stmq-temperature-config-')); t.after(() => rmSync(directory,{recursive:true,force:true}));
  const path = join(directory,'fixture.json');
  const options = { mqtt: { address: 'mqtt://invented.invalid' }, equipment: sensors() };
  const original = JSON.stringify(options); writeFileSync(path,original);
  const config = loadConfig({STMQ_INPUT:'providers',STMQ_CONFIG:path},directory);
  assert.deepEqual(config.connections.equipment.devices.map(device => device.topic), ['invented/indoor','invented/downstairs','invented/bedroom','invented/garage']);
  assert.equal(Object.hasOwn(config.connections.mqtt,'temperatureTopics'),false);
  assert.equal(Object.hasOwn(config.connections,'shelly'),false);
  assert.deepEqual(config.control.indoorSensorWeights,{indoor_temperature:0.25,downstairs_temperature:0.25,bedroom_temperature:0.5});
  assert.equal(readFileSync(path,'utf8'),original);
  options.equipment.devices[0].connection = 'mqtt:invented/#'; writeFileSync(path,JSON.stringify(options));
  assert.throws(() => loadConfig({STMQ_INPUT:'providers',STMQ_CONFIG:path},directory),/topic|wildcards/i);
});

test('retired Shelly roles and MQTT temperature aliases are rejected before runtime construction', t => {
  const directory = mkdtempSync(join(tmpdir(),'stmq-retired-config-')); t.after(() => rmSync(directory,{recursive:true,force:true}));
  const path = join(directory,'fixture.json');
  for (const options of [{shelly:{}}, ...['temperatureTopics','temperature_topics','indoor_temperature_topic',
    'downstairs_temperature_topic','bedroom_temperature_topic','garage_temperature_topic','garage_temperature_2_topic']
    .map(key => ({mqtt:{[key]:'invented/topic'}}))]) {
    const source = JSON.stringify(options); writeFileSync(path,source);
    assert.throws(() => loadConfig({STMQ_INPUT:'providers',STMQ_CONFIG:path},directory));
    assert.equal(readFileSync(path,'utf8'),source);
  }
});
test('indoor learning weights have stable configured membership, optional explicit preferences and no private identifiers', () => {
  assert.deepEqual(indoorSensorWeightsConfiguration(), { indoor_temperature: 1 });
  const connections = { equipment: sensors(['downstairs','bedroom']) };
  const automatic = indoorSensorWeightsConfiguration(undefined, connections);
  assert.deepEqual(automatic, { indoor_temperature: 0.25, downstairs_temperature: 0.25, bedroom_temperature: 0.5 });
  assert.deepEqual(indoorSensorWeightsConfiguration({}, connections), automatic);
  assert.equal(JSON.stringify(automatic).includes('invented'), false);
  assert.deepEqual(indoorSensorWeightsConfiguration({ bedroom_temperature: 3, indoor_temperature: 0, downstairs_temperature: 1 }, connections),
    { downstairs_temperature: 0.25, bedroom_temperature: 0.75 });
  for (const invalid of [{ outdoor_temperature: 1 }, { indoor_temperature: -1 }, { indoor_temperature: '1' },
    { indoor_temperature: Infinity }, { indoor_temperature: 0 },
    { indoor_temperature: 0, downstairs_temperature: 0, bedroom_temperature: 0 }, [], null])
    assert.throws(() => indoorSensorWeightsConfiguration(invalid, connections), /Indoor sensor weights/);
  assert.throws(() => indoorSensorWeightsConfiguration({ downstairs_temperature: 1 }), /configured/);
});

test('indoor report deadlines default to seventy minutes plus five-minute grace and remain configurable', t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-report-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.json');
  const read = mqtt => {
    writeFileSync(path, JSON.stringify({ mqtt: { address: 'mqtt://invented.invalid', ...mqtt } }), { mode: 0o600 });
    return loadConfig({ STMQ_INPUT: 'providers', STMQ_CONFIG: path }, directory).connections.mqtt;
  };
  assert.equal(read({}).temperatureReportIntervalMs, 4_200_000);
  assert.equal(read({}).temperatureReportGraceMs, 300_000);
  assert.equal(read({ temperature_report_interval_minutes: 0 }).temperatureReportIntervalMs, 0);
  assert.equal(read({ temperature_report_interval_minutes: 20, temperature_report_grace_seconds: 30 }).temperatureReportGraceMs, 30_000);
  for (const settings of [{ temperature_report_interval_minutes: -1 }, { temperature_report_interval_minutes: '15' },
    { temperature_report_grace_seconds: -1 }, { temperature_report_grace_seconds: 901 }]) assert.throws(() => read(settings));
});
test('add-on default indoor weights include the required nested object and retain automatic sensor membership', () => {
  const addon = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
  // Supervisor AppOptions._check_missing_options requires dictionary fields
  // even when all their children are optional; the public default must exist.
  assert.deepEqual(addon.options.controller.indoor_sensor_weights, {});
  assert(Object.values(addon.schema.controller.indoor_sensor_weights).every(type => type.endsWith('?')));
  assert.deepEqual(indoorSensorWeightsConfiguration(addon.options.controller.indoor_sensor_weights), { indoor_temperature: 1 });
  assert.deepEqual(indoorSensorWeightsConfiguration(addon.options.controller.indoor_sensor_weights,
    { equipment: sensors(['downstairs','bedroom']) }),
  { indoor_temperature: 0.25, downstairs_temperature: 0.25, bedroom_temperature: 0.5 });
});
test('explicit indoor weights load through the public schema and survive disabled mirror slave acquisition', t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-indoor-weight-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.json');
  writeFileSync(path, JSON.stringify({ controller: { input: 'providers', indoor_sensor_weights: {
    indoor_temperature: 1, downstairs_temperature: 2, bedroom_temperature: 2,
  } }, equipment: sensors() }));
  for (const role of ['master', 'slave']) {
    const config = loadConfig({ STMQ_CONFIG: path, STMQ_TOPOLOGY: role === 'slave' ? 'mirror' : 'standalone', STMQ_MIRROR_ROLE: role }, directory);
    assert.deepEqual(config.control.indoorSensorWeights, { indoor_temperature: 0.2, downstairs_temperature: 0.4, bedroom_temperature: 0.4 });
    if (role === 'slave') assert.deepEqual(config.connections, {});
  }
});

test('network binding requires authentication and add-on persistent path is independent of cwd', () => {
  assert.throws(() => loadConfig({ STMQ_HOST: '0.0.0.0' }, '/missing-repository'), /loopback/i);
  const cfg = loadConfig({ STMQ_ADDON: '1', STMQ_API_TOKEN: 'a'.repeat(32) });
  assert.equal(cfg.dbPath, '/config/st-mq/simulation.sqlite');
  assert.equal(cfg.dataDir, '/data/st-mq');
  assert.equal(cfg.web.httpsDirectory, '/data/st-mq/https');
  assert.equal(Object.hasOwn(cfg,'legacyDbPath'),false);
  assert.equal(cfg.addon, true);
});
test('HTTPS uses its own external installation storage without relocating controller state', t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-https-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const env = { STMQ_DATA_DIR: join(directory, 'controller-data'), XDG_STATE_HOME: join(directory, 'private-state') };
  const first = loadConfig(env, '/missing-repository');
  assert.equal(first.dataDir, env.STMQ_DATA_DIR);
  assert.equal(first.dbPath, join(env.STMQ_DATA_DIR, 'simulation.sqlite'));
  assert.match(first.web.httpsDirectory, /private-state\/st-mq\/https-[a-f0-9]{16}$/);
  assert.equal(loadConfig(env, '/missing-repository').web.httpsDirectory, first.web.httpsDirectory);
  assert.notEqual(loadConfig({ ...env, STMQ_DATA_DIR: join(directory, 'second-installation') }, '/missing-repository').web.httpsDirectory,
    first.web.httpsDirectory);
  const file = join(directory, 'private-config.json');
  const httpsDirectory = join(directory, 'explicit-https');
  writeFileSync(file, JSON.stringify({ web: { https_directory: httpsDirectory } }), { mode: 0o600 });
  const explicit = loadConfig({ ...env, STMQ_CONFIG: file }, '/missing-repository');
  assert.equal(explicit.web.httpsDirectory, httpsDirectory);
  assert.equal(explicit.dataDir, first.dataDir);
  assert.equal(explicit.dbPath, first.dbPath);
});
test('family credentials are optional, distinct from admin and validated for network access', () => {
  const admin = 'synthetic-admin-password-at-least-24';
  const family = 'synthetic-family-password-at-least-24';
  assert.equal(loadConfig({}, '/missing-repository').familyToken, '');
  assert.equal(loadConfig({ STMQ_API_TOKEN: admin, STMQ_FAMILY_API_TOKEN: family }, '/missing-repository').familyToken, family);
  assert.throws(() => loadConfig({ STMQ_FAMILY_API_TOKEN: family }, '/missing-repository'), /requires an admin/);
  assert.throws(() => loadConfig({ STMQ_API_TOKEN: admin, STMQ_FAMILY_API_TOKEN: admin }, '/missing-repository'), /must be different/);
  assert.throws(() => loadConfig({ STMQ_API_TOKEN: admin, STMQ_FAMILY_API_TOKEN: 42 }, '/missing-repository'), /must be a string/);
  assert.equal(loadConfig({ STMQ_ADDON: '1', STMQ_API_TOKEN: admin,
    STMQ_FAMILY_API_TOKEN: 'synthetic-short' }, '/missing-repository').familyToken, 'synthetic-short');
  const local = loadConfig({ STMQ_API_TOKEN: 'synthetic-admin', STMQ_FAMILY_API_TOKEN: 'synthetic-family' }, '/missing-repository');
  assert.equal(local.familyToken, 'synthetic-family');
});
test('sparse family credentials load and reload without changing their private source', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-family-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.json');
  const controller = { web_token: 'synthetic-admin-password-at-least-24', web_family_token: 'synthetic-family-password-at-least-24' };
  const source = JSON.stringify({ controller, web: { lan_http_enabled: true } });
  writeFileSync(path, source, { mode: 0o600 });
  const config = loadConfig({ STMQ_CONFIG: path }, directory);
  assert.equal(config.token, controller.web_token);
  assert.equal(config.familyToken, controller.web_family_token);
  assert.equal(readFileSync(path, 'utf8'), source);
  const overridden = loadConfig({ STMQ_CONFIG: path, STMQ_API_TOKEN: 'synthetic-environment-admin-password',
    STMQ_FAMILY_API_TOKEN: 'synthetic-environment-family-password' }, directory);
  assert.equal(overridden.token, 'synthetic-environment-admin-password');
  assert.equal(overridden.familyToken, 'synthetic-environment-family-password');
  assert.equal(loadConfig({ STMQ_CONFIG: path, STMQ_FAMILY_API_TOKEN: '' }, directory).familyToken, '');
  writeFileSync(path, JSON.stringify({ controller: { ...controller, web_family_token: '' }, web: { lan_http_enabled: true } }), { mode: 0o600 });
  const cleared = await configurationSource(config).prepare();
  assert.equal(cleared.config.familyToken, '');
  assert.equal(cleared.config.token, controller.web_token);
  for (const invalid of [{ web_token: '', web_family_token: controller.web_family_token },
    { ...controller, web_family_token: controller.web_token }, { ...controller, web_family_token: 'synthetic-short' }]) {
    writeFileSync(path, JSON.stringify({ controller: invalid, web: { lan_http_enabled: true } }), { mode: 0o600 });
    await assert.rejects(configurationSource(config).prepare(), error => /web token/.test(error.message)
      && !Object.values(invalid).filter(Boolean).some(value => error.message.includes(value)));
  }
});
test('add-on family credentials are validated after authoritative configuration is prepared', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-family-addon-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.json');
  const admin = 'synthetic-admin-password-at-least-24';
  for (const controller of [{ web_family_token: 'synthetic-family-password-at-least-24' },
    { web_token: admin, web_family_token: admin }, { web_token: admin, web_family_token: 'synthetic-short' }]) {
    writeFileSync(path, JSON.stringify({ controller }), { mode: 0o600 });
    const config = loadConfig({ STMQ_ADDON: '1', STMQ_CONFIG: path, STMQ_INGRESS_PORT: '8099' }, directory);
    await assert.rejects(configurationSource(config).prepare({ startup: true }), /web token/);
  }
  const addon = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
  assert.equal(addon.options.controller.web_family_token, '');
  assert.equal(addon.schema.controller.web_family_token, 'password');
});
test('settings reject invalid target, mode, drop and occupancy', () => {
  for (const input of [{ mode: 'auto' }, { comfort: { targetC: 0 } }, { comfort: { maxDropC: 5 } }, { occupancy: { mode: 'inferred-away' } }]) {
    assert.throws(() => validateSettings(input));
  }
  assert.equal(validateSettings({ comfort: { targetC: 21 } }).comfort.targetC, 21);
});

test('provider opt-in reuses optional connection fields without requiring H66 or modifying configuration', t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-provider-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'options.json');
  const options = { mqtt: { address: 'mqtt://invented.invalid' }, equipment: sensors(),
    geoloc: { latitude: '60', longitude: '25', country_code: 'fi' } };
  for (const contents of [options, { options }]) {
    const original = JSON.stringify(contents);
    writeFileSync(path, original);
    const config = loadConfig({ STMQ_INPUT: 'providers', STMQ_CONFIG: path, STMQ_DATA_DIR: directory });
    assert.equal(config.input, 'providers');
    assert.equal(config.deviceId, undefined);
    assert.deepEqual(config.control.indoorSensorWeights, { indoor_temperature: 0.25, downstairs_temperature: 0.25, bedroom_temperature: 0.5 });
    assert.deepEqual(config.connections.equipment.devices.map(device => device.topic), sensors().devices.map(device => device.connection.slice(5)));
    assert.equal(config.dbPath, join(directory, 'st-mq.sqlite'));
    assert.equal(config.settings.comfort.targetC, null);
    assert.equal(config.settings.comfort.maxDropC, 0.5);
    assert.equal(config.settings.comfort.maxRiseC, 1.0);
    assert.equal(config.control.maxReductionHours, 8);
    assert.equal(readFileSync(path, 'utf8'), original);
  }
  assert.throws(() => loadConfig({ STMQ_INPUT: 'simulated', STMQ_CONFIG: '/missing/credentials.json' }), /existing/);
});

test('explicit standalone options configure permanent settings without enabling connections in simulation', t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-controller-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'options.json');
  writeFileSync(path, JSON.stringify({ options: {
    controller: { input: 'simulated', max_drop_c: 0.7, web_token: 'synthetic-token-is-long-enough' },
    electricity: { margin_ct_per_kwh_ex_vat: 0.8, vat_percent: 10, transfer_tariff: 'seasonal',
      winter_day_transfer_ct_per_kwh_ex_vat: 5, effective_date: '2026-01-01' },
    entsoe: { token: 'synthetic-should-not-be-exposed' },
  } }));
  const config = loadConfig({ STMQ_CONFIG: path, STMQ_DATABASE_DIR: join(directory, 'shared') }, directory);
  assert.equal(Object.hasOwn(config.settings, 'mode'), false);
  assert.equal(config.settings.comfort.maxDropC, 0.7);
  assert.deepEqual(config.connections, {});
  assert.equal(config.priceSettings.marginCtPerKwh, 0.8);
  assert.equal(config.priceSettings.vatRate, 0.1);
  assert.equal(config.priceSettings.transferRates.winterDayCtPerKwh, 5);
  assert.equal(config.priceSettings.transferRates.vatIncluded, false);
  assert.equal(config.dbPath, join(directory, 'shared/simulation.sqlite'));
  assert.equal(Object.hasOwn(config,'legacyDbPath'),false);
  const overridden = loadConfig({ STMQ_CONFIG: path, STMQ_MAX_DROP_C: '1.2' }, directory);
  assert.equal(Object.hasOwn(overridden.settings, 'mode'), false);
  assert.equal(overridden.settings.comfort.maxDropC, 1.2);
});

test('standalone secrets use XDG config and repository options are no longer read', t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-safe-default-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'st-mq'));
  mkdirSync(join(directory, 'data'));
  writeFileSync(join(directory, 'data/options.json'), JSON.stringify({ controller: { max_drop_c: 0.1 } }));
  const path = join(directory, 'st-mq/secrets.json');
  writeFileSync(path, JSON.stringify({ controller: { max_drop_c: 0.6 },
    electricity: { tax_ct_per_kwh_ex_vat: 2.3 }, entsoe: { token: 'synthetic' } }));
  const config = loadConfig({ XDG_CONFIG_HOME: directory }, directory);
  assert.equal(config.input, 'simulated');
  assert.equal(Object.hasOwn(config.settings, 'mode'), false);
  assert.equal(config.settings.comfort.maxDropC, 0.6);
  assert.equal(config.priceSettings.taxCtPerKwh, 2.3);
  assert.deepEqual(config.connections, {});
  assert.equal(config.configuration.privatePath, path);
  assert.equal(loadConfig({ STMQ_INPUT: 'providers', HOME: directory }, '/missing-repository').input, 'providers');
});

test('public defaults are reread before private overrides and explicit values survive merging', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-defaults-overlay-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, '.config/st-mq'), { recursive: true });
  const manifest = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
  manifest.options.controller.max_drop_c = 0.9;
  manifest.options.controller.learning_trials = true;
  manifest.options.electricity.tax_ct_per_kwh_ex_vat = 4;
  writeFileSync(join(directory, 'config.json'), JSON.stringify(manifest));
  const privatePath = join(directory, '.config/st-mq/secrets.json');
  writeFileSync(privatePath, JSON.stringify({ controller: { learning_trials: false, compressor_integral_a1: null },
    electricity: { tax_ct_per_kwh_ex_vat: 0 } }));
  const config = loadConfig({ HOME: directory }, directory);
  assert.equal(Object.hasOwn(config.settings, 'mode'), false);
  assert.equal(config.control.learningTrials, false);
  assert.equal(config.control.compressorIntegralA1, null);
  assert.equal(config.priceSettings.taxCtPerKwh, 0);
  manifest.options.controller.max_drop_c = 0.5;
  writeFileSync(join(directory, 'config.json'), JSON.stringify(manifest));
  const transaction = await configurationSource(config).prepare();
  assert.equal(Object.hasOwn(transaction.config.settings, 'mode'), false);
  assert.equal(transaction.config.control.learningTrials, false);
  assert.equal(transaction.config.settings.comfort.maxDropC, 0.5);
  await transaction.persist();
  await transaction.complete();
  assert.equal(readFileSync(privatePath, 'utf8').includes('learning_trials'), true);
  assert.equal(configurationSource(transaction.config), configurationSource(config));
});

test('add-on allows ingress bootstrap with no direct token and validates the candidate before application', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-ingress-bootstrap-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'secrets.json');
  writeFileSync(path, JSON.stringify({ controller: { web_token: '' } }));
  const config = loadConfig({ STMQ_ADDON: '1', STMQ_CONFIG: path, STMQ_INGRESS_PORT: '8099' }, directory);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.token, '');
  assert.equal(config.ingressPort, 8099);
  const initial = await configurationSource(config).prepare({ startup: true });
  assert.equal(initial.config.token, '');
  writeFileSync(path, JSON.stringify({ controller: { web_token: 'synthetic-short' } }));
  const invalid = loadConfig({ STMQ_ADDON: '1', STMQ_CONFIG: path, STMQ_INGRESS_PORT: '8099' }, directory);
  await assert.rejects(configurationSource(invalid).prepare({ startup: true }), /at least 24/);
});

test('HA discovers its assigned ingress port and rejects missing, invalid or conflicting assignments', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-ingress-discovery-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture-options.json');
  writeFileSync(path, '{}', { mode: 0o600 });
  const env = { STMQ_ADDON: '1', STMQ_CONFIG: path, SUPERVISOR_TOKEN: 'fixture-supervisor-token' };
  let assignedPort = 47001, unavailable = false;
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url, 'http://supervisor/addons/self/info');
    assert.equal(request.headers.Authorization, 'Bearer fixture-supervisor-token');
    if (unavailable) throw new Error('fixture-supervisor-unavailable');
    return { ok: true, json: async () => ({ result: 'ok', data: {
      slug: 'fixture_st-mq', options: {}, ingress_port: assignedPort,
    } }) };
  });
  const source = configurationSource(loadConfig(env, directory));
  assert.equal((await source.prepare({ startup: true })).config.ingressPort, 47001);
  assignedPort = 47002;
  assert.equal((await source.prepare()).config.ingressPort, 47002);
  for (assignedPort of [undefined, null, 0, -1, 65536, '47001', 47001.5])
    await assert.rejects(source.prepare({ startup: true }), /assigned ingress port/);
  assignedPort = 1234;
  await assert.rejects(source.prepare({ startup: true }), /different from the direct port/);
  unavailable = true;
  await assert.rejects(source.prepare({ startup: true }), /assigned ingress port/);
  // Isolated fixtures may explicitly choose an ephemeral listener without HA.
  const isolated = configurationSource(loadConfig({ ...env, STMQ_INGRESS_PORT: '0' }, directory));
  assert.equal((await isolated.prepare({ startup: true })).config.ingressPort, 0);
});

test('standalone startup rejects unknown settings and malformed JSON without exposing their values', t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-startup-validation-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'secrets.json');
  writeFileSync(path, JSON.stringify({ mqtt: { password_typo: 'synthetic-sensitive-value' } }));
  assert.throws(() => loadConfig({ STMQ_CONFIG: path }, directory), error =>
    /Unknown configuration field in mqtt/.test(error.message) && !error.message.includes('synthetic-sensitive-value'));
  writeFileSync(path, '{"mqtt":{"pw":"synthetic-sensitive-value');
  assert.throws(() => loadConfig({ STMQ_CONFIG: path }, directory), error =>
    /valid JSON/.test(error.message) && !error.message.includes('synthetic-sensitive-value'));
});

test('H66 verification paths resolve relative to the public add-on config folder or standalone workspace', t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-h66-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'options.json');
  writeFileSync(path, JSON.stringify({ controller: { h66_verification_file: 'h66/verified.json' } }));
  assert.equal(loadConfig({ STMQ_ADDON: '1', STMQ_CONFIG: path }).h66Verification, '/config/h66/verified.json');
  assert.equal(loadConfig({ STMQ_CONFIG: path }, directory).h66Verification, join(directory, 'h66/verified.json'));
  assert.equal(loadConfig({ STMQ_CONFIG: path, STMQ_H66_VERIFICATION: '/tmp/fixture.json' }, directory).h66Verification, '/tmp/fixture.json');
});

test('add-on schema has explicit VAT basis, public database mount and no old scheduling mapping', () => {
  const addon = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
  assert.equal(addon.backup, 'cold');
  assert.ok(addon.map.includes('share:rw'));
  assert.deepEqual(addon.map.find(mapping => mapping.type === 'app_config'),
    { type: 'app_config', read_only: false, path: '/config' });
  assert.equal(addon.host_network, true);
  assert.equal(addon.ingress_port, 0, 'Supervisor assigns an ingress port without a fixed host-port collision');
  assert.equal(addon.ports, undefined, 'Host networking uses application listeners, not port mappings');
  assert.equal(addon.webui, undefined, 'Ingress owns the Home Assistant Open Web UI entrance');
  assert.equal(addon.panel_admin, true, 'Show the panel only to HA administrators; ingress sessions retain app admin access');
  assert.equal(addon.options.temp_to_hours, undefined);
  assert.equal(addon.schema.temp_to_hours, undefined);
  assert.equal(addon.options.electricity.margin_ct_per_kwh_ex_vat, 0.33);
  assert.equal(addon.options.electricity.vat_percent, 25.5);
  assert.equal(addon.options.controller.max_drop_c, 0.5);
  assert.equal(addon.options.controller.max_rise_c, 1.0);
  assert.equal(addon.options.controller.max_reduction_hours, 8);
  assert.equal(addon.options.controller.home_discomfort_cents_per_degree_squared_hour, 5);
  assert.equal(addon.options.controller.minimum_home_benefit_cents, 5);
  assert.equal(addon.options.easee.charger_id, '');
  assert.equal(addon.schema.easee.charger_id, 'str?');
});

test('physical charger settings and independent vehicle topics load and reload without aliases', async t => {
  const directory = mkdtempSync(join(tmpdir(),'stmq-charging-config-')); t.after(() => rmSync(directory,{recursive:true,force:true}));
  const path = join(directory,'fixture.json');
  assert.deepEqual(loadConfig({},directory).charging,chargingConfiguration());
  writeFileSync(path,JSON.stringify({charging:{vehicles:{bmw:{mqttTopic:'invented/vehicles/bmw'}}}}));
  const config=loadConfig({STMQ_CONFIG:path},directory);
  assert.equal(config.charging.vehicles.bmw.mqttTopic,'invented/vehicles/bmw');
  assert.deepEqual(config.charging.chargers.charger1,{});
  assert.equal(config.charging.chargers.charger2.enabled,false);
  assert.deepEqual(config.connections,{});
  writeFileSync(path,JSON.stringify({charging:{vehicles:{bmw:{mqttTopic:null}}}}));
  const next=(await configurationSource(config).prepare()).config;
  assert.equal(next.charging.vehicles.bmw.mqttTopic,null);
  assert.deepEqual(chargingConfiguration(next.charging),next.charging);
  for(const retired of [{mqttTopic:'invented/old'},{efficiency:.925}]) {
    writeFileSync(path,JSON.stringify({charging:{chargers:{charger1:retired}}}));
    await assert.rejects(configurationSource(next).prepare());
  }
});

test('live MQTT can run without H66 and threshold configuration keeps native defaults separate from readings', t => {
  const directory=mkdtempSync(join(tmpdir(),'stmq-live-config-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const path=join(directory,'options.json');
  writeFileSync(path,JSON.stringify({controller:{input:'providers',compressor_integral_a1:-60,compressor_hysteresis_c:10},mqtt:{address:'mqtt://synthetic.invalid'}}));
  const cfg=loadConfig({STMQ_CONFIG:path},directory);
  assert.equal(cfg.input,'providers');assert.equal(Object.hasOwn(cfg.settings, 'mode'), false);assert.equal(cfg.h66.enabled,false);
  assert.equal(cfg.control.auxIntegralA2,-990);assert.equal(cfg.control.auxHysteresisC,30);
  assert.equal(cfg.control.compressorIntegralA1,-60);assert.equal(cfg.control.compressorHysteresisC,10);
  const defaults=loadConfig({},'/missing-repository');
  assert.equal(defaults.control.compressorIntegralA1,-100);assert.equal(defaults.control.compressorHysteresisC,10);
});


test('sparse charging defaults load and reload solely from configuration', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-charging-defaults-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.json');
  const overrides = { charging: { defaults: { readyBy: '08:30', minimumSoc: 70 },
    vehicles: { bmw: { defaults: { manualSoc: 40 } } } } };
  const contents = JSON.stringify(overrides); writeFileSync(path, contents);
  const config = loadConfig({ STMQ_CONFIG: path }, directory);
  assert.deepEqual(config.charging.defaults, { readyBy: '08:30', manualSoc: 20, minimumSoc: 70, capacityKwh: 74 });
  assert.deepEqual(config.charging.vehicles.bmw.defaults, { capacityKwh: 74, manualSoc: 40 });
  assert.deepEqual(config.charging.vehicles.tesla.defaults, { capacityKwh: 57 });
  assert.equal(Object.hasOwn(config.charging, 'priority'), false);
  assert.deepEqual(config.charging.chargers.charger1, {});
  assert.equal(readFileSync(path, 'utf8'), contents);
  writeFileSync(path, JSON.stringify({ charging: { defaults: { readyBy: '09:00' } } }));
  const transaction = await configurationSource(config).prepare();
  assert.equal(transaction.config.charging.defaults.readyBy, '09:00');
  assert.equal(transaction.config.charging.defaults.minimumSoc, 80);
  assert.deepEqual(transaction.config.charging.chargers.charger1, {});
});

test('sparse EVSE configuration uses current adjustment by default and preserves an explicit opt-out on reload', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stmq-current-adjustment-default-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.json');
  const charger2 = { enabled: true, deviceId: 'synthetic-default-evse', topicPrefix: 'synthetic/default-evse' };
  writeFileSync(path, JSON.stringify({ charging: { chargers: { charger2 } } }));
  const config = loadConfig({ STMQ_CONFIG: path }, directory);
  assert.equal(config.charging.chargers.charger2.limiterEnabled, true);
  assert.equal(config.charging.chargers.charger2.fallbackCurrentA, 12);
  const contents = JSON.stringify({ charging: { chargers: { charger2: { ...charger2, limiterEnabled: false } } } });
  writeFileSync(path, contents);
  const optedOut = (await configurationSource(config).prepare()).config;
  assert.equal(optedOut.charging.chargers.charger2.limiterEnabled, false);
  assert.equal(readFileSync(path, 'utf8'), contents, 'Loading cannot rewrite the installation choice');
  writeFileSync(path, JSON.stringify({ charging: { chargers: { charger2 } } }));
  const defaultsRestored = (await configurationSource(optedOut).prepare()).config;
  assert.equal(defaultsRestored.charging.chargers.charger2.limiterEnabled, true);
  assert.equal(defaultsRestored.charging.chargers.charger2.fallbackCurrentA, 12);
});


test('retired global mode settings fail before granting any feature permission', t => {
  assert.throws(() => validateSettings({ mode: 'active' }), /Unknown heating setting: mode/);
  assert.throws(() => loadConfig({ STMQ_MODE: 'active' }, '/missing-repository'), /Retired environment setting: STMQ_MODE/);
  const directory = mkdtempSync(join(tmpdir(), 'stmq-retired-mode-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture.json');
  for (const addon of [undefined, '1']) {
    const source = JSON.stringify({ controller: { mode: 'shadow' } });
    writeFileSync(path, source);
    assert.throws(() => loadConfig({ STMQ_CONFIG: path, STMQ_ADDON: addon }, directory), /Retired configuration field: controller.mode/);
    assert.equal(readFileSync(path, 'utf8'), source);
  }
});

test('resident chart settings use configuration defaults, bounded days and memory, and reject retired or unknown fields', () => {
 assert.deepEqual(chartConfiguration(), {cacheDays: 7, cacheBytes: 1024 * 1024 * 1024});
 for(const cache_days of [0,7,14]) assert.equal(chartConfiguration({cache_days}).cacheDays,cache_days);
 for(const cache_days of [-1,15,1.5,'7',null]) assert.throws(()=>chartConfiguration({cache_days}),/cache_days/);
 for(const cache_memory_mib of [0,63,2049,'512',null]) assert.throws(()=>chartConfiguration({cache_memory_mib}),/cache_memory_mib/);
 assert.throws(()=>chartConfiguration({prefetch:true}),/Unsupported chart setting/);
});
