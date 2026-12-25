import { constants, existsSync, openSync, closeSync, fstatSync, readFileSync, mkdirSync, renameSync,
  unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { homeAssistantOptions } from './homeassistant-options.js';
import { configurationSourceChanges } from './configuration-preview.js';

const bundledDefaults = fileURLToPath(new URL('../../config.json', import.meta.url));
const forbiddenKeys = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_CONFIGURATION_BYTES = 1024 * 1024;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function fromSource(source, read) {
  try { return read(); }
  catch (error) { error.configurationSource ??= source; throw error; }
}

export function mergeOptions(defaults, overrides) {
  if (!object(defaults) || !object(overrides)) throw new Error('Configuration must be a JSON object.');
  const merged = structuredClone(defaults);
  for (const [key, value] of Object.entries(overrides)) {
    if (forbiddenKeys.has(key)) throw new Error('Configuration contains an unsupported field.');
    merged[key] = object(value) ? mergeOptions(object(merged[key]) ? merged[key] : {}, value) : structuredClone(value);
  }
  return merged;
}

// Report field names only: JSON parser diagnostics can include a credential.
export function parseOptions(text, { allowWrapper = false } = {}) {
  let options;
  try { options = JSON.parse(text); }
  catch { throw new Error('Configuration must contain valid JSON.'); }
  if (allowWrapper && object(options?.options)) options = options.options;
  if (!object(options)) throw new Error('Configuration must be a JSON object.');
  return mergeOptions({}, options);
}

export function validateRuntimeInput(input) {
  if (input === 'mqtt')
    throw new Error('Retired controller.input / STMQ_INPUT: mqtt. Use providers for live integrations, including MQTT and H66.');
  if (!['simulated', 'offline', 'providers'].includes(input))
    throw new Error('controller.input / STMQ_INPUT must be simulated, offline or providers.');
  return input;
}

// Retired controller/topology settings must fail even during the add-on's bootstrap,
// before Supervisor resolves any unrelated secret references.
export function validateTopologyOptions(options) {
  if (options.controller?.input === 'mqtt') validateRuntimeInput(options.controller.input);
  if (object(options.controller) && Object.hasOwn(options.controller, 'mode'))
    throw new Error('Retired configuration field: controller.mode. Choose automation separately for Home and Garage in the dashboard.');
  for (const field of ['replication', 'pairing']) if (Object.hasOwn(options, field))
    throw new Error(`Retired configuration section: ${field}. Select controller.topology and configure the mirror or pair section without enable flags.`);
  for (const field of ['mirror', 'pair']) if (object(options[field]) && Object.hasOwn(options[field], 'enabled'))
    throw new Error(`Retired configuration field: ${field}.enabled. Select controller.topology instead.`);
  if (object(options.controller) && Object.hasOwn(options.controller, 'role'))
    throw new Error('Retired configuration field: controller.role. Configure mirror.role for mirror topology; pair roles are managed through manual promotion and handover.');
  if (object(options.pair) && Object.hasOwn(options.pair, 'role'))
    throw new Error('Unsupported configuration field: pair.role. Pair roles are managed through manual promotion and handover.');
}

export function validateOptionFields(options, schema, path = '') {
  validateFields(options, schema, path, false);
}

function validateFields(options, schema, path, allowSecretReferences) {
  if (!object(options) || !object(schema)) throw new Error(`Invalid configuration section${path ? `: ${path}` : ''}.`);
  if (!path) validateTopologyOptions(options);
  for (const [key, value] of Object.entries(options)) {
    const field = path ? `${path}.${key}` : key;
    if (!Object.hasOwn(schema, key) || forbiddenKeys.has(key))
      throw new Error(`Unknown configuration field in ${path || 'root'}: [unsupported field].`);
    const rule = schema[key];
    if (object(rule)) validateFields(value, rule, field, allowSecretReferences);
    else if (Array.isArray(rule)) {
      if (!Array.isArray(value)) throw new Error(`Configuration field must be an array: ${field}.`);
      for (const item of value) {
        if (object(rule[0])) validateFields(item, rule[0], field, allowSecretReferences);
        else validateScalar(item, rule[0], field, allowSecretReferences);
      }
    } else validateScalar(value, rule, field, allowSecretReferences);
  }
}

function validateScalar(value, rule, field, allowSecretReferences) {
  if (allowSecretReferences && typeof value === 'string' && value.startsWith('!secret ')) return;
  const specification = String(rule), optional = specification.endsWith('?');
  const type = optional ? specification.slice(0, -1) : specification;
  if (value === null && optional) return;
  let valid = false;
  if (['str', 'password', 'url', 'email'].includes(type)) valid = typeof value === 'string';
  else if (type === 'bool') valid = typeof value === 'boolean';
  else if (type.startsWith('list(')) valid = typeof value === 'string' && type.slice(5, -1).split('|').includes(value);
  else if (/^(int|float)(\(|$)/.test(type)) {
    valid = Number.isFinite(value) && (!type.startsWith('int') || Number.isInteger(value));
    const range = type.match(/\(([^,]*),([^)]*)\)/);
    if (range) valid &&= (!range[1] || value >= Number(range[1])) && (!range[2] || value <= Number(range[2]));
  }
  if (!valid) throw new Error(`Invalid configuration field: ${field}.`);
}

export function configurationPaths(env, cwd) {
  const addon = env.STMQ_ADDON === '1';
  const xdg = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : resolve(env.HOME || homedir(), '.config');
  return {
    defaultsPath: existsSync(resolve(cwd, 'config.json')) ? resolve(cwd, 'config.json') : bundledDefaults,
    privatePath: resolve(cwd, env.STMQ_CONFIG ?? (addon ? '/data/options.json' : resolve(xdg, 'st-mq/secrets.json'))),
    importPath: addon ? '/config/secrets.json' : null,
    receiptPath: addon ? resolve(env.STMQ_DATA_DIR ?? '/data/st-mq', 'configuration-import.json') : null,
  };
}

function manifest(path) {
  return fromSource('defaults', () => {
    const value = parseOptions(readFileSync(path, 'utf8'));
    if (!object(value.options) || !object(value.schema)) throw new Error('Public config.json must contain options and schema objects.');
    return value;
  });
}

function privateOptions(path, required) {
  if (!existsSync(path)) {
    if (required) throw new Error('STMQ_CONFIG must name an existing configuration file.');
    return {};
  }
  return fromSource('private-file', () => parseOptions(readFileSync(path, 'utf8'), { allowWrapper: true }));
}

export function readConfigurationOptions(env, cwd, paths = configurationPaths(env, cwd)) {
  const defaults = manifest(paths.defaultsPath);
  const overrides = privateOptions(paths.privatePath, Boolean(env.STMQ_CONFIG));
  validateTopologyOptions(defaults.options);
  validateTopologyOptions(overrides);
  if (env.STMQ_ADDON !== '1') {
    validateOptionFields(defaults.options, defaults.schema);
    validateOptionFields(overrides, defaults.schema);
  }
  return { options: mergeOptions(defaults.options, overrides), defaults, paths };
}

function snapshot(path) {
  let descriptor;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > MAX_CONFIGURATION_BYTES) throw new Error('invalid-file');
    const bytes = readFileSync(descriptor);
    if (bytes.length > MAX_CONFIGURATION_BYTES) throw new Error('invalid-file');
    return { options: parseOptions(bytes.toString('utf8')), bytes, digest: createHash('sha256').update(bytes).digest('hex'),
      device: stat.dev, inode: stat.ino, size: stat.size, modified: stat.mtimeMs };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.message.startsWith('Configuration')) throw error;
    throw new Error('The import must be a readable regular secrets.json file, at most 1 MiB.');
  } finally { if (descriptor !== undefined) closeSync(descriptor); }
}

function sameFile(left, right) {
  return left && right && ['digest', 'device', 'inode', 'size', 'modified'].every(key => left[key] === right[key]);
}

function readReceipt(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (/^[a-f0-9]{64}$/.test(value.digest) && ['saving', 'saved', 'applied'].includes(value.state)
      && ['merge', 'replace'].includes(value.operation)
      && (value.operation !== 'replace' || /^[a-f0-9-]{36}$/.test(value.backupId))
      && (value.state !== 'saving' || [value.previousDigest, value.optionsDigest].every(digest => /^[a-f0-9]{64}$/.test(digest)))
      && ['device', 'inode', 'size', 'modified'].every(key => Number.isFinite(value[key]))) return value;
    throw new Error('invalid-receipt');
  } catch (error) { if (error.code !== 'ENOENT') throw new Error('The private configuration import receipt is unreadable or incompatible. Preserve and move configuration-import.json aside, then review the import again.'); }
  return null;
}

function receiptFor(file, state, extra = {}) {
  const { digest, device, inode, size, modified } = file;
  return { digest, device, inode, size, modified, state, ...extra };
}

function writeReceipt(path, receipt) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(receipt)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, path);
  } catch {
    try { unlinkSync(temporary); } catch { /* No credentials are stored here. */ }
    throw new Error('The private configuration import receipt could not be saved.');
  }
}

function optionsDigest(options) {
  const canonical = value => Array.isArray(value) ? value.map(canonical)
    : object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  return createHash('sha256').update(JSON.stringify(canonical(options))).digest('hex');
}

function replacementBackupPath(receiptPath, backupId) {
  return resolve(dirname(receiptPath), 'configuration-backups', backupId);
}

function preserveReplacement(receiptPath, backupId, current, file) {
  const directory = replacementBackupPath(receiptPath, backupId);
  try {
    mkdirSync(dirname(directory), { recursive: true, mode: 0o700 });
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(resolve(directory, 'supervisor-options.json'), `${JSON.stringify(current)}\n`, { mode: 0o600, flag: 'wx' });
    writeFileSync(resolve(directory, 'secrets.json'), file.bytes, { mode: 0o600, flag: 'wx' });
    return directory;
  } catch { throw new Error('The existing Home Assistant settings and import file could not be preserved. No replacement was saved.'); }
}

function visitValues(options, visit, path = '') {
  for (const [key, value] of Object.entries(options)) {
    const field = path ? `${path}.${key}` : key;
    if (object(value) || Array.isArray(value)) visitValues(value, visit, field);
    else visit(value, field);
  }
}

function validateHomeAssistantValues(options, { allowSecretReferences = false } = {}) {
  visitValues(options, (value, field) => {
    if (value === null) throw new Error(`Home Assistant does not support null: ${field}. Use an empty string for optional text, or remove the field in Home Assistant settings.`);
    if (!allowSecretReferences && typeof value === 'string' && value.startsWith('!secret '))
      throw new Error(`Use the actual value in secrets.json instead of a Home Assistant secret reference: ${field}.`);
  });
}

function containsReferences(options) {
  let found = false;
  visitValues(options, value => { found ||= typeof value === 'string' && value.startsWith('!secret '); });
  return found;
}

// All private options, token headers and import fingerprints remain in closures.
// The callbacks separate validation, persistence and application so main can
// reject startup-only changes and restore equipment before saving an import.
export function createConfigurationSource({ env, cwd, buildConfig, paths = configurationPaths(env, cwd),
  fetchImpl = (...args) => fetch(...args), startupWait = { timeoutMs: 0, retryMs: 2_000 } }) {
  const environment = { ...env }, addon = env.STMQ_ADDON === '1';
  let slug = null, supervisorIngressPort;
  // Reference mount used by Advanced SSH & Web Terminal. The official Terminal
  // & SSH app exposes the same relative folder under /app_configs; UI guidance
  // names both tools. Neither path changes the app's own /config import owner.
  const publicInfo = () => ({ environment: addon ? 'home-assistant' : 'ubuntu', defaultsPath: paths.defaultsPath,
    privatePath: paths.privatePath, importPath: paths.importPath, receiptPath: paths.receiptPath,
    privateFileRole: addon ? 'startup-fallback' : 'permanent-overrides',
    externalImportPath: slug ? `/addon_configs/${slug}/secrets.json` : null });
  // Supervisor can be busy or restarting while it starts this app, as after a
  // power cut. Only an unanswered read is repeated, before startup gives up.
  async function supervisorRead(endpoint, deadline) {
    for (;;) {
      try { return await supervisor('GET', endpoint); }
      catch (error) {
        if (!error.supervisorUnavailable || performance.now() >= deadline) throw error;
        await delay(startupWait.retryMs);
      }
    }
  }
  const unavailable = message => Object.assign(new Error(message), { supervisorUnavailable: true });
  async function supervisor(method, endpoint, body) {
    if (!environment.SUPERVISOR_TOKEN) throw new Error('Supervisor authentication is unavailable.');
    let response;
    try {
      response = await fetchImpl(`http://supervisor/addons/self/${endpoint}`, { method,
        headers: { Authorization: `Bearer ${environment.SUPERVISOR_TOKEN}`, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000), redirect: 'error' });
    } catch { throw unavailable('The Home Assistant Supervisor could not be reached.'); }
    let result;
    try { result = await response.json(); } catch { throw unavailable('Supervisor returned an invalid configuration response.'); }
    if (response.status >= 500) throw unavailable('The Home Assistant Supervisor is not ready.');
    if (!response.ok || result.result !== 'ok') throw new Error(`Supervisor could not ${method === 'POST' ? 'save' : 'read'} the configuration.`);
    return result.data;
  }
  async function supervisorInfo(deadline = 0) {
    const info = await supervisorRead('info', deadline);
    if (!object(info)) throw new Error('Supervisor did not return this app’s information.');
    if (typeof info.slug === 'string' && /^[a-zA-Z0-9_-]+$/.test(info.slug)) slug = info.slug;
    supervisorIngressPort = info.ingress_port;
    return info;
  }
  async function currentOptions(deadline) {
    const info = await supervisorInfo(deadline);
    if (!object(info?.options)) throw new Error('Supervisor did not return this app’s settings.');
    // A replacement must be able to preserve invalid saved fields without
    // interpreting them. Validation still precedes every use as configuration.
    return structuredClone(info.options);
  }
  const source = {
    publicInfo,
    async recoveryInfo() {
      if (addon) await supervisorInfo();
      return { ...publicInfo(), ingressPort: addon && Number.isInteger(supervisorIngressPort)
        && supervisorIngressPort >= 1 && supervisorIngressPort <= 65535 ? supervisorIngressPort : null };
    },
    async prepare({ startup = false, replacement = false } = {}) {
      const defaults = manifest(paths.defaultsPath);
      fromSource('defaults', () => validateOptionFields(defaults.options, defaults.schema));
      if (!addon) {
        if (replacement) throw new Error('Standalone configuration is corrected in its permanent private file.');
        const overrides = privateOptions(paths.privatePath, Boolean(environment.STMQ_CONFIG));
        fromSource('private-file', () => validateOptionFields(overrides, defaults.schema));
        const options = mergeOptions(defaults.options, overrides);
        return { config: buildConfig(options, publicInfo(), source), imported: false, replacement: false,
          recoveryChanges: configurationSourceChanges(defaults.options, options, defaults.schema),
          reviewFingerprint: optionsDigest({ options, overrides }), backupPath: null,
          async persist() {}, async complete() { return { cleanupPending: false }; } };
      }
      fromSource('defaults', () => validateHomeAssistantValues(defaults.options));
      const file = fromSource('import-file', () => snapshot(paths.importPath));
      if (replacement && !file) throw new Error('Upload a current secrets.json file before reviewing replacement of Home Assistant settings.');
      let current;
      supervisorIngressPort = undefined;
      const deadline = startup ? performance.now() + startupWait.timeoutMs : 0;
      try { current = await currentOptions(deadline); }
      catch (error) {
        if (!startup || file) throw error;
        current = privateOptions(paths.privatePath, Boolean(environment.STMQ_CONFIG));
      }
      const runtime = {};
      if (defaults.ingress_port === 0 && environment.STMQ_INGRESS_PORT === undefined) {
        if (!Number.isInteger(supervisorIngressPort) || supervisorIngressPort < 1 || supervisorIngressPort > 65535)
          throw new Error('Home Assistant Supervisor must provide an assigned ingress port before the application can start. Check Supervisor availability and restart the app.');
        runtime.ingressPort = supervisorIngressPort;
      }
      const receipt = file ? fromSource('import-receipt', () => readReceipt(paths.receiptPath)) : null;
      const sameReceipt = sameFile(file, receipt);
      const currentDigest = optionsDigest(current);
      const uncertain = sameReceipt && receipt.state === 'saving';
      if (uncertain && ![receipt.previousDigest, receipt.optionsDigest].includes(currentDigest))
        throw new Error('Home Assistant settings changed during an interrupted import. Remove the retained import file to load the current settings.');
      const saved = sameReceipt && (!uncertain || currentDigest === receipt.optionsDigest);
      const requestedOperation = replacement ? 'replace' : 'merge';
      if (sameReceipt && receipt.operation !== requestedOperation && !saved)
        throw new Error('An interrupted import used a different operation. Review that same import operation again, or preserve and remove the retained file before proceeding.');
      if (sameReceipt && saved && replacement && receipt.operation !== requestedOperation)
        throw new Error('This file has already been merged. Upload a new copy before reviewing replacement of Home Assistant settings.');
      if (file && !saved) {
        fromSource('import-file', () => {
          validateOptionFields(file.options, defaults.schema);
          validateHomeAssistantValues(file.options);
        });
      }
      const input = file && !saved ? replacement ? file.options : mergeOptions(current, file.options) : current;
      // Supervisor removes unknown fields from options/config. Check the raw
      // candidate before resolving saved scalar references so that retired
      // fields and invalid ordinary values cannot disappear during resolution.
      // Uploaded values and defaults were already checked without references.
      fromSource('home-assistant-options', () => {
        validateFields(input, defaults.schema, '', true);
        validateHomeAssistantValues(input, { allowSecretReferences: true });
      });
      const options = homeAssistantOptions(mergeOptions(defaults.options, input), defaults.schema);
      let resolvedCurrent = current;
      if (!(replacement && !saved) && containsReferences(current)) {
        resolvedCurrent = await supervisorRead('options/config', deadline);
        fromSource('home-assistant-options', () => {
          validateOptionFields(resolvedCurrent, defaults.schema);
          validateHomeAssistantValues(resolvedCurrent);
        });
      }
      const runtimeOptions = homeAssistantOptions(mergeOptions(defaults.options,
        file && !saved ? replacement ? file.options : mergeOptions(resolvedCurrent, file.options) : resolvedCurrent), defaults.schema);
      // Saved !secret references may resolve to any supported scalar type.
      // Validate their actual values only after Supervisor has resolved them.
      fromSource('home-assistant-options', () => {
        validateOptionFields(runtimeOptions, defaults.schema);
        validateHomeAssistantValues(runtimeOptions);
      });
      const config = buildConfig(runtimeOptions, publicInfo(), source, runtime);
      let persisted = !file || saved;
      const operation = saved ? receipt.operation : requestedOperation;
      const backupId = operation === 'replace' ? saved ? receipt.backupId : randomUUID() : null;
      const receiptDetails = { operation, ...(backupId ? { backupId } : {}) };
      const transaction = { config, imported: Boolean(file), replacement: operation === 'replace',
        recoveryChanges: configurationSourceChanges(current, options, defaults.schema),
        reviewFingerprint: optionsDigest({ current, options, runtimeOptions, operation: requestedOperation,
          file: file ? receiptFor(file, 'review') : null }),
        backupPath: saved && backupId ? replacementBackupPath(paths.receiptPath, backupId) : null,
        async persist() {
          if (persisted) return;
          if (!sameFile(file, snapshot(paths.importPath))) throw new Error('The import file changed. Apply the reviewed configuration again.');
          // Do not replace HA settings changed while main checked the runtime.
          if (!isDeepStrictEqual(await currentOptions(), current)) throw new Error('Home Assistant settings changed. Apply the reviewed configuration again.');
          if (replacement) transaction.backupPath = preserveReplacement(paths.receiptPath, backupId, current, file);
          writeReceipt(paths.receiptPath, receiptFor(file, 'saving', {
            ...receiptDetails,
            // Supervisor preserves !secret references in its saved options.
            // Receipts compare that representation, while runtime values are
            // resolved separately through options/config.
            previousDigest: currentDigest, optionsDigest: optionsDigest(options) }));
          await supervisor('POST', 'options', { options });
          const verified = mergeOptions(defaults.options, await currentOptions());
          if (!isDeepStrictEqual(verified, options)) throw new Error('Supervisor settings could not be verified. The import file was retained.');
          writeReceipt(paths.receiptPath, receiptFor(file, 'saved', receiptDetails));
          persisted = true;
        },
        async complete() {
          if (!file) return { cleanupPending: false };
          if (!persisted) throw new Error('Configuration must be saved before completing its import.');
          try {
            writeReceipt(paths.receiptPath, receiptFor(file, 'applied', receiptDetails));
            const present = snapshot(paths.importPath);
            if (sameFile(file, present)) unlinkSync(paths.importPath);
            return { cleanupPending: Boolean(present && !sameFile(file, present)) };
          } catch { return { cleanupPending: true }; }
        },
      };
      return transaction;
    },
  };
  return source;
}
