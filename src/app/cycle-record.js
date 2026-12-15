import { Worker } from 'node:worker_threads';
import { attachStorageAdmission, terminateStorageWorker } from '../storage/worker-admission.js';
import { recordCycleTotals } from './cycle-evaluation.js';

const TIMEOUT_MS = 30_000;

/** Reads what the running cycle has recorded, off the controller thread and
 * without write access. The latest answer is kept while its evidence is unchanged. */
export class CycleRecordReader {
  constructor(store) { this.store = store; this.latest = null; this.worker = null; this.closed = false; }
  read(cycle) {
    if (!cycle) return Promise.resolve(null);
    const key = JSON.stringify(cycle);
    if (this.latest?.key === key) return this.latest.record;
    const previous = this.latest?.record;
    const record = Promise.resolve(previous).then(() => this.calculate(cycle))
      .catch(() => {
        if (this.latest?.key === key) this.latest = null;
        return { id: cycle.id, unavailableReason: 'recorded-part-unavailable' };
      });
    this.latest = { key, record };
    return record;
  }
  async calculate(cycle) {
    if (this.closed) throw new Error('The cycle reader is closed.');
    if (this.store.path === ':memory:') return recordCycleTotals(this.store, cycle);
    const signal = new Int32Array(new SharedArrayBuffer(4));
    const worker = this.worker = new Worker(new URL('./cycle-record-worker.js', import.meta.url), {
      execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 128 },
      workerData: { path: this.store.path, cycle, storageSignal: signal.buffer },
    });
    attachStorageAdmission(worker, signal, operation => this.store.runStorageTask(operation, { kind: 'history' }));
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        const failed = () => reject(new Error('The recorded part of the cycle could not be read.'));
        timer = setTimeout(failed, TIMEOUT_MS);
        worker.on('message', message => { if (message.record) resolve(message.record); else if (message.failed) failed(); });
        worker.once('error', failed); worker.once('exit', failed);
      });
    } finally {
      clearTimeout(timer); this.worker = null;
      void terminateStorageWorker(worker);
    }
  }
  async close() { this.closed = true; if (this.worker) await terminateStorageWorker(this.worker); }
}
