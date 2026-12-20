// The last target humidity selected through ST-MQ, kept by the controlling
// computer. Owner-approved 2026-12-20: a different native target is set back,
// whoever or whatever changed it. No other native setting is held this way.
export const DEHUMIDIFIER_TARGET_HUMIDITIES = Object.freeze(Array.from({ length: 11 }, (_, index) => 30 + index * 5));

// The first correction is immediate. A refused or repeatedly lost target is
// retried each minute, then every ten minutes until it holds.
const RETRY_MS = 60_000, SLOW_RETRY_MS = 600_000, FAST_RETRIES = 5;
export const targetHumidityRetryMs = attempts => attempts > FAST_RETRIES ? SLOW_RETRY_MS : RETRY_MS;
export const TARGET_HUMIDITY_SETTLED_MS = SLOW_RETRY_MS;

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const caravanTargetHumidityKey = id => `equipment:dehumidifier-target-humidity:v1:${id}`;

export function validateCaravanTargetHumidity(value) {
  if (value === null || value === undefined) return null; // No target was selected through ST-MQ yet.
  if (typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'identity,signature,targetHumidity'
    || !digest(value.identity) || !digest(value.signature)
    || !DEHUMIDIFIER_TARGET_HUMIDITIES.includes(value.targetHumidity))
    throw new Error('Equipment saved dehumidifier target humidity is invalid');
  return value;
}

export function validateSavedCaravanTargetHumidity(db) {
  for (const row of db.prepare("SELECT key,value FROM state WHERE key GLOB 'equipment:dehumidifier-target-humidity:*'").iterate()) {
    try {
      if (!/^equipment:dehumidifier-target-humidity:v1:[^:]+$/.test(row.key)
        || !validateCaravanTargetHumidity(JSON.parse(row.value))) throw new Error('invalid target key or absent saved row');
    } catch {
      throw Object.assign(new Error('Unsupported or unreadable Caravan target humidity. Preserve this database and use an intact current-version backup or a deliberate fresh development start. The existing database was not changed.'),
        { code: 'database_state_incompatible' });
    }
  }
}
