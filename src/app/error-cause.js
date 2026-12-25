import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
const errorCodes = new Map([
  ['STORAGE_WRITE_CANCELLED', 'write_cancelled'], ['STORAGE_WRITE_STALE', 'write_stale'],
  ['STORAGE_QUEUE_FULL', 'write_queue_full'], ['CONTROL_CLOCK_BEHIND', 'clock_behind_history'],
]);

/** What failed, in fields that are safe to record: a fixed category and a place
 * in this repository's own source. Error messages, function names, external
 * paths and arbitrary error codes may contain installation data and must never
 * enter a recorded event or the runtime log. */
export function errorCause(cause, unknown) {
  const sqliteCode = Number.isSafeInteger(cause?.errcode) ? cause.errcode : null;
  const errorCategory = errorCodes.get(cause?.code)
    ?? (sqliteCode !== null ? [5, 6].includes(sqliteCode & 255) ? 'database_busy' : 'database_error'
      : cause instanceof TypeError ? 'type_error' : cause instanceof RangeError ? 'range_error'
        : cause instanceof ReferenceError ? 'reference_error' : cause instanceof SyntaxError ? 'syntax_error'
          : unknown);
  const location = typeof cause?.stack === 'string' ? cause.stack.split('\n').slice(1).flatMap(line => {
    if (!/^\s+at /.test(line)) return [];
    const path = line.match(/(?:\(|\s)(?:file:\/\/)?(\/[^()\n]+\.js:\d+:\d+)\)?$/)?.[1];
    const relative = path?.startsWith(sourceRoot) ? path.slice(sourceRoot.length) : null;
    return relative && /^[a-zA-Z0-9_/-]+\.js:\d+:\d+$/.test(relative)
      && existsSync(path.replace(/:\d+:\d+$/, '')) ? [`src/${relative}`] : [];
  })[0] : null;
  return { errorCategory, ...(location ? { location } : {}) };
}

/** Admits the first failure with a given cause, then one per interval with the
 * number left out since. A failure repeated every minute must not fill history. */
export function createCauseLimit({ intervalMs = 3_600_000, limit = 32, monotonic = () => performance.now() } = {}) {
  const causes = new Map();
  return cause => {
    const key = JSON.stringify([cause.errorCategory, cause.location ?? null]), now = monotonic(), previous = causes.get(key);
    if (previous && now - previous.at < intervalMs) { previous.omitted++; return null; }
    causes.delete(key);
    if (causes.size >= limit) causes.delete(causes.keys().next().value);
    causes.set(key, { at: now, omitted: 0 });
    return previous?.omitted ? { ...cause, omittedRepeats: previous.omitted } : cause;
  };
}
