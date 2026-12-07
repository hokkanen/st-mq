import { validateChargingRuntimeStorage } from './runtime-storage.js';
import { readChargingDiagnosticState, readChargingReportRemovals } from './session-diagnostics.js';
import { validateChargingPhysicalTestState } from './physical-tests.js';
import { validateChargingOwnershipState } from './controller.js';
import { validateOcppChargingOwnershipState } from './ocpp.js';
import { validateShellyAcquisitionState, validateShellyOwnershipState } from './shelly-evse.js';
import { validateOcppTransactionState } from '../domain/ocpp-transaction-state.js';
import { isOcppSetupState } from '../acquisition/easee-ocpp-setup.js';

/** Read-only startup/preflight gate. These are the same validators used by the
 * corresponding runtime readers, including state for inactive associations.
 * Valid persisted state remains historical intent, never fresh control evidence. */
export function validateSavedChargingState(db) {
  try { validateChargingRuntimeStorage(db); }
  catch { throw Object.assign(new Error('Unsupported or unreadable saved charging state. Preserve this database and resolve outstanding equipment restoration before using an intact current-version backup or a new empty database. The existing database was not changed.'),
    { code: 'database_state_incompatible' }); }
  const diagnostic = /^charging:(?:(?:simulated|offline|mqtt|providers):)?session-diagnostics$/;
  const removals = /^(charging:(?:(?:simulated|offline|mqtt|providers):)?session-diagnostics):removals$/;
  const physical = /^charging:(?:(?:simulated|offline|mqtt|providers):)?physical-tests$/;
  const ownership = /^charging:(?:simulated|offline|mqtt|providers):(charger[12]):([^:]+):ownership(:ocpp)?$/;
  for (const row of db.prepare("SELECT key,value FROM state WHERE key GLOB 'charging:*' OR key IN ('easee:ocpp','easee:ocpp-setup')").iterate()) {
    const native = row.key.match(ownership);
    const removal = row.key.match(removals);
    if (!diagnostic.test(row.key) && !removal && !physical.test(row.key)
      && !row.key.startsWith('charging:shelly:') && !native && !['easee:ocpp','easee:ocpp-setup'].includes(row.key)) continue;
    try {
      const saved = JSON.parse(row.value);
      if (row.key === 'easee:ocpp') validateOcppTransactionState(saved);
      else if (row.key === 'easee:ocpp-setup') {
        if (!isOcppSetupState(saved, saved?.scope)) throw new Error('Unsupported native setup state.');
      }
      else if (diagnostic.test(row.key)) readChargingDiagnosticState(db, row.key, saved);
      else if (removal) readChargingReportRemovals(db, removal[1]);
      else if (physical.test(row.key)) { if (saved != null) validateChargingPhysicalTestState(saved); }
      else if (row.key.startsWith('charging:shelly:'))
        validateShellyAcquisitionState(saved, row.key.slice('charging:shelly:'.length));
      else if (native[3]) validateOcppChargingOwnershipState(saved);
      else if (native[1] === 'charger2') validateShellyOwnershipState(saved, native[2]);
      else validateChargingOwnershipState(saved);
    } catch {
      // Neither private keys nor raw JSON/parser errors belong in diagnostics.
      throw Object.assign(new Error('Unsupported or unreadable saved charging state. Preserve this database and resolve outstanding equipment restoration before using an intact current-version backup or a new empty database. The existing database was not changed.'),
        { code: 'database_state_incompatible' });
    }
  }
}
