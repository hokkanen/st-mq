// A full disk, a failed read or a held lock says nothing about the history
// itself. Reporting it as failed verification would protect an intact slave and
// stop its mirroring until someone reviews it.
const SYSTEM = new Set(['ENOSPC', 'EDQUOT', 'EIO', 'EROFS', 'EMFILE', 'ENFILE', 'ENOMEM', 'EACCES', 'EPERM', 'EBUSY',
  'ERR_WORKER_OUT_OF_MEMORY', 'ERR_WORKER_INIT_FAILED']);
// SQLITE_BUSY, LOCKED, NOMEM, READONLY, IOERR and FULL. CANTOPEN is left out: it
// also means a missing database file, which no retry brings back.
const SQLITE = new Set([5, 6, 7, 8, 10, 13]);

export const storageFailure = error => error?.code === 'storage_failed' || SYSTEM.has(error?.code)
  || error?.code === 'ERR_SQLITE_ERROR' && Number.isSafeInteger(error.errcode) && SQLITE.has(error.errcode & 0xff);
