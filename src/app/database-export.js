import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { publishDatabaseFile } from '../storage/publication.js';
import { removeAbandonedStaging } from '../storage/backup.js';
import { storageOperationHealth } from '../storage/operation-health.js';

const errors = {
  backup_source_incompatible: 'This database uses an unsupported format, learning algorithm or saved control state. Keep it intact and use matching application software or a supported backup. No backup was published.',
  backup_source_invalid: 'The database could not be verified as intact. Keep the original files and use a verified backup. No backup was published.',
  backup_space_insufficient: 'There is not enough free disk space for a copy of this database. Free some space or choose another backup folder, then retry. No backup was published.',
  backup_failed: 'The database backup could not be completed. Check available storage space, filesystem permissions and other database work, then retry.',
};
export const databaseExportErrorMessage = code => typeof code === 'string' && Object.hasOwn(errors, code) ? errors[code] : null;

/** The SQLite backup API includes committed WAL pages without pausing recording.
 * Keep one private snapshot until its download or server-side publication ends.
 * An accepted server save outlives its request: copying and checking a large
 * database takes longer than browsers wait for an answer, and a phone drops the
 * connection sooner. Its result stays in backup health. A download needs its client. */
export function createDatabaseExport({ getDirectory, onBackupEvent = () => {} }) {
  storageOperationHealth.register('backup-save');
  storageOperationHealth.register('backup-download');
  let busy = false, closed = false, cancelActive = null, running = null;
  const perform = async ({ store, response, authorized, save = false }) => {
    const kind = save ? 'backup-save' : 'backup-download';
    if (busy) {
      storageOperationHealth.refuse(kind);
      throw Object.assign(new Error('A database export is already in progress. Retry when it finishes.'), { statusCode: 409 });
    }
    busy = true;
    const operationId = randomUUID();
    const cancellation = new AbortController();
    cancelActive = () => cancellation.abort();
    const disconnected = () => cancellation.abort();
    if (!save) response.once?.('close', disconnected);
    const abandoned = () => cancellation.signal.aborted || !save && response.destroyed;
    let directory, publishedPath, preservePublished = false, saved = false, completed = false, bytes, backupPhase;
    let operation, outcome = 'cancelled', reason = 'cancelled', committed = null;
    const notify = (phase, extra = {}) => {
      backupPhase = phase;
      // Health reporting cannot turn a completed backup into a failed operation.
      try { onBackupEvent({ operationId, phase, kind: save ? 'saved-copy' : 'download', at: Date.now(), ...extra }, store); } catch {}
    };
    const fail = error => {
      if (response.headersSent || response.destroyed) { response.destroy(); return; }
      const code = databaseExportErrorMessage(error?.code) ? error.code : 'backup_failed';
      throw Object.assign(new Error(databaseExportErrorMessage(code)), { statusCode: 503, code });
    };
    try {
      if (abandoned() || !authorized()) return;
      operation = storageOperationHealth.begin(kind, { scope: 'shared' });
      operation.progress('copying');
      notify('start');
      const destination = save ? resolve(getDirectory()) : tmpdir();
      if (save) await mkdir(destination, { recursive: true, mode: 0o700 });
      await removeAbandonedStaging(destination);
      // Staging alongside the destination permits atomic, no-overwrite linking
      // even when the system temporary directory is on a different filesystem.
      directory = await mkdtemp(join(destination, '.stmq-export-'));
      const path = join(directory, 'history.sqlite');
      await store.backup(path, { signal: cancellation.signal });
      const { size } = await stat(path);
      bytes = size;
      if (abandoned() || !authorized()) return;
      const stem = `stmq-${new Date().toISOString().replaceAll(':', '-').replace('.', '-')}`;
      let filename = `${stem}.sqlite`;
      if (save) {
        operation.progress('publishing');
        for (let collision = 1; ; collision++) {
          if (abandoned() || !authorized()) return;
          const candidate = join(destination, filename);
          try { await publishDatabaseFile(path, candidate); publishedPath = candidate; committed = true; break; }
          catch (error) {
            if (error.published) { publishedPath = candidate; preservePublished = true; }
            if (!['EEXIST', 'database_destination_occupied'].includes(error.code)) throw error;
            filename = `${stem}-${collision + 1}.sqlite`;
          }
        }
        await rm(directory, { recursive: true, force: true });
        directory = undefined;
        if (abandoned() || !authorized()) return;
        saved = true;
        completed = true;
        return { filename, path: publishedPath };
      }
      operation.progress('reading');
      response.writeHead(200, { 'content-type': 'application/vnd.sqlite3',
        'content-disposition': `attachment; filename="${filename}"`,
        'content-length': size, 'cache-control': 'no-store' });
      await pipeline(createReadStream(path), response);
      completed = true;
    } catch (error) {
      // pipeline also destroys the response for disk read errors. Only a known
      // aborted connection is cancellation; an I/O failure must remain visible.
      const cancelled = cancellation.signal.aborted && error === cancellation.signal.reason
        || !save && response.destroyed && ['ERR_STREAM_PREMATURE_CLOSE', 'ABORT_ERR', 'ECONNRESET'].includes(error?.code);
      const unconfirmed = error?.code === 'database_publication_unconfirmed' || error?.durability === 'unknown';
      outcome = unconfirmed ? 'unconfirmed' : cancelled ? 'cancelled' : 'failed';
      reason = unconfirmed ? 'durability-unconfirmed' : committed === true ? 'committed-followup-failed'
        : cancelled ? 'cancelled' : 'operation-failed';
      notify(cancelled ? 'cancelled' : 'failed',
        { errorCode: typeof error?.code === 'string' && /^[a-z_0-9-]{1,80}$/i.test(error.code) ? error.code : 'backup_failed' });
      fail(error);
    } finally {
      operation?.progress('cleanup');
      try {
        // A failed directory flush leaves a complete verified artifact whose
        // crash durability is uncertain. Preserve that evidence without claiming
        // success; only ordinary cancelled publication is disposable here.
        try {
          if (publishedPath && !saved && !preservePublished) { await rm(publishedPath, { force: true }); committed = null; }
        }
        finally { if (directory) await rm(directory, { recursive: true, force: true }); }
      } catch {
        outcome = preservePublished ? 'unconfirmed' : 'failed';
        reason = preservePublished ? 'durability-unconfirmed' : 'cleanup-failed';
        completed = false;
        notify('failed', { errorCode: 'backup_cleanup_failed' });
        fail();
      } finally {
        response.removeListener?.('close', disconnected);
        if (backupPhase === 'start') notify(completed ? 'complete' : 'cancelled', completed ? { bytes } : {});
        operation?.finish(completed ? 'completed' : outcome, { reason: completed ? null : reason, committed });
        busy = false; cancelActive = null;
      }
    }
  };
  const exportDatabase = async options => {
    if (closed) throw Object.assign(new Error('The application is stopping. Retry the database copy after it has started again.'), { statusCode: 409 });
    if (busy) return perform(options);
    const operation = perform(options);
    running = operation.catch(() => {});
    return operation;
  };
  /** Shutdown and pairing reset own the storage next: stop the copy and join its cleanup. */
  exportDatabase.close = async () => { closed = true; cancelActive?.(); await running; };
  return exportDatabase;
}
