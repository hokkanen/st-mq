import { parentPort, workerData } from 'node:worker_threads';
import { Store } from '../storage/store.js';
import { admittedReader, storageStep, releaseStorageLease } from '../storage/worker-admission.js';
import { recordCycleTotals } from './cycle-evaluation.js';

// One read of one cycle's recorded evidence. The parent learns only that it
// failed: SQLite messages may contain paths.
let store;
try {
  store = storageStep(() => new Store(workerData.path, { readOnly: true }));
  store.db = admittedReader(store.db);
  store.db.exec('BEGIN');
  let record;
  try { record = recordCycleTotals(store, workerData.cycle); } finally { store.db.exec('ROLLBACK'); }
  parentPort.postMessage({ record });
} catch { parentPort.postMessage({ failed: true }); }
finally { try { store?.close(); } catch { /* Worker exit releases SQLite resources. */ } releaseStorageLease(); parentPort.close(); }
