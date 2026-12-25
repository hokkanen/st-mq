import { storageOperationHealth } from '../storage/operation-health.js';
import { Worker } from 'node:worker_threads';
import { replicationError } from './publication.js';
import { storageFailure } from './storage-failure.js';
export { matchingCheckpoint as sameCheckpoint, validCheckpoint } from '../storage/journal.js';

export const JOURNAL_DIGEST = 'sha256-transaction-journal-v2';

/** Checkpoint reads validate the current storage contract off the event loop. */
export function journalOperation(operation, { dbPath, signal, ...args }) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? replicationError('stopped'));
  const observation = storageOperationHealth.begin('replication-worker', { scope: 'shared' });
  let observedResult, observedFailure = false, worker;
  try { worker = new Worker(new URL('./incremental-worker.js', import.meta.url), {
    workerData: { operation, dbPath, ...args },
    ...(process.execArgv.some(value => value.startsWith('--input-type')) ? { execArgv: [] } : {}),
  }); } catch (error) { observation.finish('failed', { reason: 'operation-failed' }); throw error; }
  worker.once('message', message => { observedResult = message; });
  worker.once('error', () => { observedFailure = true; });
  worker.once('exit', code => observation.finish(signal?.aborted ? 'cancelled'
    : !observedFailure && code === 0 && observedResult?.ok ? 'completed' : 'failed',
    { reason: signal?.aborted ? 'cancelled' : !observedFailure && code === 0 && observedResult?.ok ? null : 'worker-lost' }));
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(value);
    };
    const abort = () => { void worker.terminate().then(() => finish(signal.reason ?? replicationError('stopped'))); };
    signal?.addEventListener('abort', abort, { once: true });
    worker.once('message', message => {
      if (signal?.aborted) return; // Cancellation joins the terminated worker.
      finish(message.ok ? null : Object.assign(replicationError(message.error?.code ?? 'verification_failed'), message.error), message.value);
    });
    worker.once('error', error => { if (!signal?.aborted) finish(replicationError(storageFailure(error) ? 'storage_failed' : 'verification_failed')); });
    // terminate() resolves after exit. Preserve the cancellation reason when
    // that event wins, rather than reporting an intact replica as unverified.
    worker.once('exit', () => {
      if (!settled) finish(signal?.aborted ? signal.reason ?? replicationError('stopped') : replicationError('verification_failed'));
    });
  });
}

export const databaseCheckpoint = options => journalOperation('checkpoint', options);
