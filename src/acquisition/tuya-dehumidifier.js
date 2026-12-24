import { createHash } from 'node:crypto';
import mqtt from 'mqtt';
import TuyaDevice from 'tuyapi';
import { runtimeLog } from '../app/runtime-log.js';

// Direct local connection to the verified electriQ DESD8LW dehumidifier. Its
// protocol and data points were checked on the device; do not reuse this map
// for another model because its values look alike. The appliance accepts one
// connection, which belongs to the controlling computer.
const PROTOCOL = '3.3';
const COMMANDS = { status: 8, query: 10 };
const POLL_MS = 30_000, REPLY_RETRY_MS = 2000, READBACK_MS = 1000, COMMAND_MAX_AGE_MS = 10_000, POWER_MAX_AGE_MS = 180_000;
const RECONNECT_MS = [1000, 2000, 5000, 10_000, 30_000];
// The appliance now and then closes a working connection and accepts a new one
// at once. Received values keep their own clocks, so that alone withdraws none.
const RECONNECT_GRACE_MS = 5000;
const HUMIDITIES = [30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80];
const FAN_SPEEDS = { low: 'low', mid: 'medium', high: 'high' };
const FIELDS = {
  power: { dp: '1', read: value => value === true ? 'on' : value === false ? 'off' : null,
    write: value => value === 'on' ? true : value === 'off' ? false : undefined },
  targetHumidity: { dp: '2', read: value => HUMIDITIES.includes(value) ? value : null,
    write: value => HUMIDITIES.includes(value) ? value : undefined },
  fanSpeed: { dp: '4', read: value => Object.hasOwn(FAN_SPEEDS, value) ? FAN_SPEEDS[value] : null,
    write: value => Object.keys(FAN_SPEEDS).find(key => FAN_SPEEDS[key] === value) },
  humidity: { dp: '6', read: value => Number.isFinite(value) && value >= 0 && value <= 100 ? value : null },
};
const CAPABILITIES = { power: ['off', 'on'], fanSpeed: ['low', 'medium', 'high'], targetHumidity: HUMIDITIES };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Publishes the appliance's received values on the dehumidifier MQTT topics
 * and applies commands from them. MQTT request or snapshot delivery is never an
 * observation: every field keeps the time its value arrived from the device. */
export function startTuyaDehumidifier({ settings, equipment, connection, clock = Date.now, canControl = () => true,
  connectMqtt = mqtt.connect, createDevice = options => new TuyaDevice(options), log = runtimeLog }) {
  const { topic: stateTopic, mqtt: { availabilityTopic, commandTopic, requestTopic } } =
    equipment.devices.find(device => device.id === settings.equipmentId);
  const identity = createHash('sha256').update(settings.deviceId).digest('hex');
  const publication = { qos: 1, retain: false };
  let observations = {}, device = null, ready = false, polling = null, replies = 0, pollFailures = 0, readbackDue = false, lastRequestedAt = -Infinity;
  let reconnects = 0, reconnectTimer = null, pollTimer = null, graceTimer = null, closed = false, reported = null;
  const client = connectMqtt(connection.address, { username: connection.user, password: connection.pw, reconnectPeriod: 5000,
    clean: true, connectTimeout: 10_000, queueQoSZero: false, resubscribe: false,
    will: { topic: availabilityTopic, payload: 'offline', ...publication } });

  const active = () => !closed && canControl();
  const available = () => ready && typeof observations.power?.value === 'string';
  const report = (status, cause) => {
    if (status === reported) return;
    reported = status;
    log[status === 'connected' ? 'info' : 'warn']({ event: 'dehumidifier-connection', reason: status, ...(cause ? { cause } : {}) });
  };
  // Disconnected clients would queue an old snapshot for a later connection.
  const publish = (topic, payload) => { if (client.connected) client.publish(topic, payload, publication, () => {}); };
  function publishSnapshot() {
    if (!active() || graceTimer) return;
    publish(availabilityTopic, available() ? 'online' : 'offline');
    if (!ready) return;
    const values = Object.fromEntries(Object.keys(FIELDS).map(field => [field, observations[field]?.value ?? null]));
    const fieldTimestamps = Object.fromEntries(Object.keys(FIELDS).map(field => [field, observations[field]?.at ?? null]));
    const times = Object.values(fieldTimestamps).filter(Number.isFinite);
    publish(stateTopic, JSON.stringify({ identity, ...values, temperature: null, timestamp: times.length ? Math.max(...times) : null,
      fieldTimestamps: { ...fieldTimestamps, temperature: null }, capabilities: CAPABILITIES, available: available() }));
  }
  function receive(source, payload, command) {
    if (source !== device || !active()) return;
    const values = payload?.dps;
    if (!object(values) || payload.devId !== undefined && payload.devId !== settings.deviceId) return;
    const complete = command === COMMANDS.query;
    if (complete && typeof values[FIELDS.power.dp] !== 'boolean') return;
    // Partial reports cannot establish the other settings of a new connection.
    if (!complete && !ready) return;
    const at = clock(), next = complete ? {} : { ...observations };
    for (const [field, { dp, read }] of Object.entries(FIELDS))
      if (Object.hasOwn(values, dp)) next[field] = { value: read(values[dp]), at };
    observations = next;
    if (complete) { clearTimeout(graceTimer); graceTimer = null; ready = true; replies++; pollFailures = 0; reconnects = 0; report('connected'); }
    publishSnapshot();
  }
  function withdraw() {
    clearTimeout(graceTimer); graceTimer = null; observations = {};
    publishSnapshot();
  }
  function drop(source, reason, cause) {
    if (source !== device) return;
    const interrupted = ready && reason === 'disconnected';
    device = null; ready = false; polling = null; pollFailures = 0; readbackDue = false;
    clearTimeout(pollTimer);
    try { source?.disconnect(); } catch { /* A failed socket is already closed. */ }
    if (!closed) report(reason, cause);
    if (interrupted) graceTimer = setTimeout(withdraw, RECONNECT_GRACE_MS);
    // Failed attempts to reconnect neither end nor extend the time already allowed.
    else if (closed || !graceTimer) withdraw();
    reopenAfter(RECONNECT_MS[Math.min(reconnects++, RECONNECT_MS.length - 1)]);
  }
  const reopenAfter = delay => { if (!closed) { clearTimeout(reconnectTimer); reconnectTimer = setTimeout(open, delay); } };
  const pollAfter = delay => { clearTimeout(pollTimer); pollTimer = setTimeout(poll, delay); };
  async function poll() {
    const source = device;
    if (!source || polling === source) return;
    if (!active()) { drop(source, 'control-ended'); return; }
    polling = source;
    const before = replies;
    let replied = false;
    // Without a connection the library would connect again and send later.
    try { if (source.isConnected()) { await source.get({ schema: true }); replied = replies !== before; } }
    catch { /* Counted below. */ }
    if (source !== device) return;
    polling = null;
    if (!replied && (++pollFailures >= 2 || !source.isConnected())) { drop(source, 'no-reply'); return; }
    // A reply already under way when a command was sent cannot show its result.
    pollAfter(readbackDue ? READBACK_MS : replied ? POLL_MS : REPLY_RETRY_MS);
    readbackDue = false;
  }
  function open() {
    if (closed || device) return;
    if (!canControl()) { reopenAfter(RECONNECT_MS.at(-1)); return; }
    const source = createDevice({ ip: settings.address, id: settings.deviceId, key: settings.localKey, version: PROTOCOL,
      issueGetOnConnect: false, issueRefreshOnConnect: false, issueRefreshOnPing: false });
    device = source;
    source.on('data', (payload, command) => receive(source, payload, command));
    source.on('dp-refresh', (payload, command) => receive(source, payload, command));
    // The library reports every end alike. Without a socket event it closed the
    // connection itself, because a heartbeat was not answered.
    let cause = 'no-heartbeat-reply';
    source.on('disconnected', () => drop(source, 'disconnected', cause));
    // Damaged replies never reach the handlers above. The next poll decides
    // whether the connection still works.
    source.on('error', () => {});
    // An accepted socket is not yet a working connection: the appliance also
    // accepts and then closes a second one. Only a full reply makes it ready.
    source.connect().then(() => {
      if (source !== device) return;
      source.client?.prependOnceListener('end', () => { cause = 'closed-by-appliance'; });
      source.client?.prependOnceListener('error', error => { cause = /^E[A-Z]+$/.test(error?.code) ? error.code : 'socket-error'; });
      void poll();
    }, () => drop(source, 'connection-failed'));
  }
  function command(payload, packet) {
    if (packet?.retain || !active() || !available() || !device.isConnected() || payload.length > 1024) return;
    let input;
    try { input = JSON.parse(payload.toString()); } catch { return; }
    if (!object(input) || Object.keys(input).length !== 4 || input.identity !== identity) return;
    const { requestedAt, expiresAt } = input, now = clock();
    if (!Number.isFinite(requestedAt) || !Number.isFinite(expiresAt) || requestedAt <= lastRequestedAt || requestedAt > now
      || expiresAt <= now || expiresAt - requestedAt > COMMAND_MAX_AGE_MS || now - observations.power.at >= POWER_MAX_AGE_MS) return;
    const field = Object.keys(CAPABILITIES).find(key => Object.hasOwn(input, key));
    const value = field && FIELDS[field].write(input[field]);
    if (value === undefined) return;
    lastRequestedAt = requestedAt;
    // The connection was checked above and the library cancels a request when
    // that connection closes, so a command cannot reach a later connection.
    Promise.resolve(device.set({ dps: Number(FIELDS[field].dp), set: value, shouldWaitForResponse: false }))
      .catch(() => log.warn({ event: 'dehumidifier-command', reason: 'not-sent' }));
    if (polling) readbackDue = true; else pollAfter(READBACK_MS);
  }

  client.on('error', () => {});
  client.on('connect', () => {
    if (closed) return;
    client.subscribe([commandTopic, requestTopic], { qos: 1 }, (error, granted) => {
      // Readings would still look healthy while no command could arrive.
      if (client.connected && (error || granted?.some(row => ![0, 1, 2].includes(row.qos)))) log.warn({ event: 'dehumidifier-connection', reason: 'subscription-failed' });
      publishSnapshot();
    });
  });
  client.on('message', (topic, payload, packet) => {
    if (topic === commandTopic) command(payload, packet);
    else if (topic === requestTopic && !packet?.retain && payload.toString() === '{}') publishSnapshot();
  });
  // Repeats carry the original clocks and let a reconnected reader catch up.
  const republish = setInterval(publishSnapshot, POLL_MS);
  republish.unref?.();
  open();

  // The next controlling computer can connect only after this socket closes.
  function release() {
    if (closed) return;
    closed = true;
    clearTimeout(reconnectTimer); clearTimeout(pollTimer); clearInterval(republish);
    const source = device;
    if (canControl()) publish(availabilityTopic, 'offline');
    drop(source, 'closed');
  }
  return { revoke: release, async close() {
    release();
    await new Promise(resolve => {
      const timer = setTimeout(() => { try { client.stream?.destroy(); } catch {} resolve(); }, 1000);
      try { client.end(false, {}, () => { clearTimeout(timer); resolve(); }); }
      catch { clearTimeout(timer); resolve(); }
    });
  } };
}
