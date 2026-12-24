import { confirmAction } from './confirmation.js';
import { helperAuthorizationUrl } from '../src/https/authorization-url.js';
import { actionReceiptRecent } from './action-receipts.js';
export { helperAuthorizationUrl };

const phases = {
  disabled: ['Disabled', 'HTTPS is disabled. Recovery access has separate readiness.'],
  preparing: ['Preparing', 'Preparing the certificate helper.'],
  authorization_required: ['Authorization required', 'Authorize this computer’s dedicated certificate helper in Tailscale.'],
  approval_or_connection_pending: ['Approval or connection pending', 'Tailscale has not confirmed the helper connection. Check device approval or Tailnet Lock in Tailscale, then recheck.'],
  certificate_settings_required: ['Tailscale setup required', 'Enable MagicDNS and HTTPS certificates in Tailscale DNS settings, then retry certificate issuance.'],
  renewal_pending: ['Certificate pending', 'Waiting for a certificate.'],
  ready: ['HTTPS ready locally', 'The local HTTPS listener is ready.'],
  degraded: ['Needs attention', 'HTTPS needs attention. Review the reported problem and retry.'],
  repair_required: ['Setup needs attention', 'The saved HTTPS setup could not be used. Review the next step below; your previous setup is preserved.'],
  peer_certificate_pending: ['Peer certificate pending', 'Waiting for the paired certificate owner to provide a valid certificate.'],
};
const replacementCauses = {
  https_pair_owner_setup_required: 'This HTTPS setup belongs to a standalone computer, and this installation is now paired.',
  https_certificate_owner_fixed: 'The selected certificate owner differs from the saved HTTPS owner.',
  https_pair_identity_changed: 'The saved HTTPS pair or certificate owner no longer matches these computers.',
  https_state_invalid: 'The saved HTTPS setup is damaged or unsupported.',
  https_state_size_exceeded: 'The saved HTTPS setup is too large to use safely.',
  certificate_generation_invalid: 'The saved certificate files do not match the recorded setup.',
  certificate_integrity_failed: 'The saved certificate does not match its recorded identity.',
  https_lock_recovery_required: 'The saved HTTPS setup contains an obsolete process lock.',
  helper_identity_marker_invalid: 'The saved helper identity cannot be validated.',
  helper_identity_missing: 'The saved helper identity is missing.',
  helper_unowned_identity_present: 'This installation cannot safely use the identity in its helper storage.',
  helper_stateful_update_requires_repair: 'The helper update left an unusable identity.',
  https_setup_replacement_invalid: 'The saved preparation for replacing HTTPS is damaged or unsupported.',
};
const storageProblems = {
  https_storage_full: { title: 'Free storage space', cause: 'HTTPS storage is full; the saved setup is preserved.',
    remedy: 'Free space on the affected disk while keeping the saved HTTPS files in place.' },
  https_storage_permission_denied: { title: 'Restore private storage access', cause: 'The application cannot access its private HTTPS storage; the saved setup is preserved.',
    remedy: 'Have the administrator restore the application’s permissions for its private HTTPS and helper-identity storage.' },
  https_storage_read_only: { title: 'Restore writable storage', cause: 'HTTPS storage is read-only; the saved setup is preserved.',
    remedy: 'Have the administrator restore writable storage for HTTPS and its helper identity, keeping the saved files in place.' },
  https_storage_cross_device: { title: 'Use one filesystem for HTTPS storage', cause: 'HTTPS storage and its helper identity are on different filesystems; the saved setup is preserved.',
    remedy: 'Have the administrator place the managed HTTPS storage and its helper identity on the same filesystem, preserving their saved contents.' },
};
const failures = {
  ...replacementCauses,
  ...Object.fromEntries(Object.entries(storageProblems).map(([code, problem]) => [code, problem.cause])),
  credentials_required: 'Configure an admin password of at least 24 characters before enabling a network entrance.',
  tls_port_unavailable: 'The HTTPS port is already in use. Change web.https_port in private configuration and restart, then retry.',
  http_port_unavailable: 'The LAN HTTP backup port is already in use. Review web.lan_http_port in private configuration.',
  invalid_certificate: 'The replacement certificate could not be validated. A previous valid certificate stays in use where available.',
  https_management_unavailable: 'HTTPS management is unavailable on this computer. Recovery access has separate readiness.',
  https_operation_interrupted: 'The previous web access operation was interrupted. Review its current status and retry.',
  https_manager_already_running: 'Another running application instance owns this computer’s certificate manager. Stop the duplicate instance, then restart this application. Keep the saved helper identity and certificates.',
  https_lock_unavailable: 'The certificate manager could not acquire its Linux process lock. Check local Unix-socket support and application permissions before restarting. Recovery access has separate readiness.',
  identity_restore_required: 'This saved identity belongs to a different installation. Restore it only after its previous owner is stopped and cannot restart. You can also preserve it and start fresh below.',
  helper_storage_outside_checkout_required: 'HTTPS needs private storage outside the checkout. Configure web.https_directory with an external private path and restart before setup.',
  https_setup_required: 'Set up HTTPS on the certificate owner before installing a helper update.',
  https_helper_owner_required: 'Manage certificate helper updates on the paired certificate-owner computer.',
  https_pair_reauthorization_required: 'The pair changed or its approval is missing. Refresh Web access and review the current pair before authorizing it.',
  https_peer_owner_conflict: 'The two computers selected different certificate owners. Open Web access on both computers, prepare a fresh setup where the saved choice must change, then set up the selected owner first.',
  https_peer_owner_not_configured: 'The selected certificate owner has not completed its setup. Open Web access on that computer and select This computer as owner. Return here and select Paired computer after it is ready.',
  https_pair_not_ready: 'The paired computers are not ready for HTTPS setup. Finish pairing first, then return to Web access. This does not require changing household controls.',
  https_peer_identity_mismatch: 'The paired computer changed while HTTPS was being reviewed. Refresh Web access on both computers and review their current identities before trying again.',
  https_peer_unavailable: 'The paired computer cannot be reached. Check that it is running and connected, then select Recheck. Any valid local certificate has separate readiness above.',
  peer_unavailable: 'The paired computer could not be reached during the last check. Check that it is running and connected, then select Recheck. Any valid local certificate has separate readiness above.',
  peer_busy: 'The paired computer was starting or changing roles during the last check. Any valid local certificate has separate readiness above. If this continues, select Recheck.',
  https_peer_fresh_setup_required: 'Start fresh HTTPS setup on the receiving computer first, then return here to prepare the certificate owner. Its previous setup is preserved.',
  https_peer_recovery_required: 'The paired computer must be reachable before replacing its certificate owner. Reconnect it or complete pairing recovery first, then return to Web access. The saved renewal responsibility stays in place.',
  https_peer_setup_unavailable: 'The paired computer’s saved HTTPS setup is not ready to use. Open Web access on that computer and finish setup or preserve it with Start fresh HTTPS setup, then return here. Let any running preparation finish first. Current local certificate readiness is shown separately above.',
  https_peer_hostname_changed: 'The paired owner supplied an unexpected HTTPS address. Open Web access on the certificate owner and Recheck; the saved address remains in place.',
  certificate_not_current: 'The saved certificate is not currently valid. Select Recheck on its certificate owner to renew it. Use recovery access until HTTPS is ready.',
  https_state_unsafe: 'The saved HTTPS files have unsafe permissions, ownership or links. Ask the administrator to correct access to the application’s private HTTPS storage, then restart. The application will not follow or replace unsafe paths.',
  https_directory_unsafe: 'The HTTPS storage directory has unsafe permissions, ownership or links. Ask the administrator to correct its private storage access, then restart. The saved setup is preserved.',
  helper_directory_unsafe: 'The helper identity directory has unsafe permissions, ownership or links. Ask the administrator to correct its private storage access, then retry. The saved identity is preserved.',
  helper_api_timeout: 'The certificate helper did not reply in time. Select Recheck to reconnect. If this continues, check this computer’s network connection and Tailscale status.',
  helper_api_unavailable: 'The certificate helper is unavailable. Select Recheck to reconnect. If this continues, check this computer’s network connection and Tailscale status.',
  helper_userspace_start_failed: 'The dedicated Tailscale connection could not start. Check this computer’s network connection, then select Retry setup. The saved identity is preserved.',
  helper_userspace_start_timeout: 'The dedicated Tailscale connection did not become ready in time. Check this computer’s network connection, then select Retry setup. The saved identity is preserved.',
  helper_restrictions_not_confirmed: 'The helper’s required security settings could not be confirmed, so its connection was stopped. Select Retry setup to check them again. The saved identity is preserved.',
  helper_runtime_missing: 'The installed certificate helper is missing. Select Retry setup to prepare it again; the saved identity is preserved.',
  https_state_write_failed: 'The HTTPS operation could not be saved. Check available disk space and application storage permissions, then retry. The operation is not confirmed.',
  https_manager_busy: 'Another web access operation is running. Wait for its result; status updates automatically.',
  https_recovery_entrance_required: 'Open Web access through Home Assistant ingress or an available HTTP recovery entrance before starting fresh. This keeps access open while HTTPS is replaced.',
  https_setup_replacement_changed: 'The setup changed while you were reviewing it. Refresh Web access and review Start fresh HTTPS setup again. No new approval has been assumed.',
  https_setup_replacement_confirmation_required: 'Review Start fresh HTTPS setup again and confirm that any previous process using the saved identity is stopped and cannot restart.',
  https_setup_replacement_unsafe: 'Some HTTPS files cannot be preserved safely because their ownership, links or storage location changed. Ask the administrator to correct private storage access, then review the replacement again.',
  https_setup_replacement_too_large: 'The HTTPS storage contains more files than this recovery operation can safely handle. Its contents are preserved. Ask the administrator to inspect the private HTTPS storage before continuing.',
  https_setup_replacement_pending: 'Preparation for fresh HTTPS setup is unfinished. Wait for recovery to finish, then continue with the normal setup steps.',
  helper_socket_unsafe: 'The helper connection has unsafe ownership or is not a local socket. Ask the administrator to check for a duplicate helper and correct its private runtime access before retrying.',
  helper_already_running: 'Another certificate helper is still running. Stop the duplicate process and prevent it from restarting, then select Recheck. The saved identity is preserved.',
  helper_authorization_start_failed: 'The certificate helper could not start Tailscale authorization. No sign-in link was received. Choose Retry setup; the installed helper and saved identity are preserved.',
  helper_remote_target_invalid: 'The private HTTPS destination is unavailable. Review the configured HTTPS listener and shared pair address, then select Recheck.',
  helper_remote_forwarding_unavailable: 'The private Tailscale connection could not be configured. Select Recheck on the certificate-owner computer. Local HTTPS has separate readiness.',
  helper_hostname_changed: 'The certificate name changed in Tailscale. Select Recheck to issue a matching certificate and update the HTTPS address. The saved address changes only after successful publication; update household DNS afterward.',
  helper_tailnet_changed: 'The certificate helper reports a different Tailscale network. Restore its original account and network before selecting Recheck; this action cannot adopt a different network or reset the saved identity.',
  helper_update_not_available: 'No eligible newer helper release is available. Check releases again later; Set up HTTPS owns initial installation.',
  helper_major_or_version_unsupported: 'The observed release is outside this helper’s supported update contract. The installed helper remains in place; review Tailscale releases and security bulletins.',
};
const failure = (value, environment) => {
  if (value === 'helper_installation_binding_unavailable') return environment === 'home-assistant'
    ? 'The Supervisor host identity is unavailable. Check Home Assistant Supervisor health and this add-on’s Supervisor API access, then Retry setup. The saved helper identity is preserved; do not delete its directory.'
    : 'This computer’s installation identity could not be confirmed. Restore read access to /etc/machine-id, /sys/class/dmi/id/product_uuid or /sys/firmware/devicetree/base/serial-number, then Retry setup. The saved helper identity is preserved; do not delete its directory.';
  return typeof value !== 'string' || !value ? '' : (Object.hasOwn(failures, value) ? failures[value] : null)
    ?? (/^[a-z][a-z0-9_]+$/.test(value) ? 'Web access could not complete its last check. Select Recheck to update the result. If it continues, the diagnostic details below identify the problem; your saved setup is preserved.' : value);
};
const date = value => {
  if (value === null || value === undefined || value === '') return 'Unknown';
  const at = new Date(value);
  return Number.isFinite(at.getTime()) ? new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Helsinki',
    dateStyle: 'medium', timeStyle: 'short' }).format(at) : 'Unknown';
};
function keyExpiry(value, now) {
  if (value === null || value === undefined || value === '') return 'Not reported';
  const at = new Date(value).getTime();
  if (!Number.isFinite(at)) return 'Not reported';
  const hours = Math.floor((at - now) / 3_600_000);
  const remaining = at <= now ? 'Expired' : hours >= 24 ? `${Math.floor(hours / 24)}d ${hours % 24}h left`
    : hours >= 1 ? `${hours}h left` : 'Less than 1 hour left';
  return `${date(at)} · ${remaining}`;
}

function ipv4(value) {
  return typeof value === 'string' && /^(?:\d{1,3}\.){3}\d{1,3}$/.test(value)
    && value.split('.').every(part => String(Number(part)) === part && Number(part) <= 255)
    && value !== '0.0.0.0' ? value : null;
}
const port = value => Number.isInteger(value) && value > 0 && value <= 65535 ? value : null;
function loopbackUrl(listener) {
  const host = listener?.address?.address, number = port(listener?.address?.port);
  if (listener?.listening !== true || !number || !['127.0.0.1', '::1'].includes(host)) return null;
  return `http://${host === '::1' ? '[::1]' : host}:${number}`;
}

function versionParts(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(typeof value === 'string' ? value : '');
  return match && match.slice(1).every(part => Number.isSafeInteger(Number(part)) && String(Number(part)) === part)
    ? match.slice(1).map(Number) : null;
}
function releaseDifference(candidate, installed) {
  const next = versionParts(candidate), current = versionParts(installed);
  if (!next || !current || next[0] !== 1 || next[1] % 2 !== 0) return null;
  for (let i = 0; i < 3; i++) if (next[i] !== current[i]) return Math.sign(next[i] - current[i]);
  return 0;
}

const actionLabels = { enable: 'Enable HTTPS', disable: 'Disable HTTPS', retry: 'Retry setup', recheck: 'Recheck',
  'check-updates': 'Check releases', 'update-now': 'Install helper update', 'set-update-policy': 'Change update policy',
  'restore-identity': 'Restore saved identity', 'reauthorize-pair': 'Authorize current pair', 'start-fresh': 'Start fresh HTTPS setup' };

function acceptedOperation(value, action) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => ['id', 'action', 'state', 'stage', 'startedAt', 'completedAt', 'error'].includes(key))
    && typeof value.id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value.id)
    && value.action === action && ['running', 'completed', 'failed', 'interrupted'].includes(value.state)
    && typeof value.stage === 'string' && value.stage.length > 0
    && Number.isSafeInteger(value.startedAt) && value.startedAt >= 0
    && (value.state === 'running' ? value.completedAt === null : Number.isSafeInteger(value.completedAt) && value.completedAt >= 0)
    && (value.error === null || typeof value.error === 'string');
}

function operationReceipt(operation, now) {
  if (!operation || !Object.hasOwn(actionLabels, operation.action) || !['completed', 'failed', 'interrupted'].includes(operation.state)) return null;
  const at = operation.completedAt;
  if (!actionReceiptRecent(at, now)) return null;
  return { at, error: operation.error ?? '', text: `Last action · ${actionLabels[operation.action]} request ${
    operation.state === 'completed' ? 'processed' : operation.state === 'interrupted' ? 'interrupted' : 'failed'} · ${date(at)}.` };
}

const replacementProblems = new Set(Object.keys(replacementCauses).filter(code => code !== 'https_pair_identity_changed'));


function nextStep(state, { tlsReady, certificateValid, certificateExpired, unconfirmed, peerOwner, retainedRenewal, savedSetup, authorizationUrl, errorCode }) {
  if (state.operation?.state === 'running') {
    const progress = {
      enable: { title: savedSetup ? 'Enabling HTTPS' : 'Setting up HTTPS',
        help: 'Preparing this computer’s HTTPS access. Current listener readiness is shown separately.' },
      recheck: { title: 'Checking web access',
        help: 'Checking the existing HTTPS setup and household DNS. Pending certificate maintenance may finish as part of this check. Results update automatically.' },
      retry: { title: 'Retrying HTTPS setup',
        help: 'Retrying the saved HTTPS setup. Results update automatically.' },
      disable: { title: 'Disabling HTTPS',
        help: 'Closing this computer’s HTTPS listener. Retained certificate-owner duties are shown separately.' },
      'check-updates': { title: 'Checking helper releases',
        help: 'Checking which signed helper releases are eligible. Results update automatically.' },
      'update-now': { title: 'Updating the certificate helper',
        help: 'Installing the selected eligible helper release. Current HTTPS readiness is shown separately.' },
      'set-update-policy': { title: 'Saving the update policy',
        help: 'Saving the selected helper update policy. Results update automatically.' },
      'restore-identity': { title: 'Restoring the saved certificate identity',
        help: 'Restoring the confirmed saved identity on this computer. Current HTTPS readiness is shown separately.' },
      'reauthorize-pair': { title: 'Authorizing the current pair',
        help: 'Authorizing the reviewed paired identities while retaining the existing HTTPS owner and saved setup.' },
      'start-fresh': { title: 'Preparing fresh HTTPS setup',
        help: 'Preserving the previous setup and preparing this computer for normal HTTPS setup.' },
    };
    return Object.hasOwn(progress, state.operation.action) ? progress[state.operation.action]
      : { title: 'Processing web access request', help: 'The current web access request is running. Results update automatically.' };
  }
  if (state.phase === 'preparing') return { title: 'Setting up HTTPS',
    help: 'Preparing this computer’s certificate access. Status updates when the operation completes.' };
  if (state.busy === true) return { title: 'Checking web access',
    help: 'Background web access maintenance is running. Actions become available when it finishes; current listener readiness is shown separately.' };
  if (Object.hasOwn(storageProblems, errorCode)) return { title: storageProblems[errorCode].title,
    help: `${storageProblems[errorCode].remedy} ${state.operation?.action === 'start-fresh'
      && ['interrupted', 'failed'].includes(state.operation.state) ? 'Then continue fresh HTTPS setup below.' : 'Then select Recheck.'}` };
  if (state.operation?.action === 'start-fresh' && ['interrupted', 'failed'].includes(state.operation.state)
    && state.recovery?.fresh) return { title: 'Continue preparing HTTPS setup',
    help: 'Preparation was interrupted. Open Start fresh HTTPS setup below to continue the same operation; the previous setup remains preserved.' };
  if (errorCode === 'https_pair_identity_changed' || state.pair?.reauthorization) return {
    title: 'Review the current paired computers',
    help: state.pair?.reauthorization
      ? 'Authorize the current pair on each computer. The selected certificate owner, saved identity and HTTPS address are retained. This does not change heating or charging authority.'
      : 'The saved certificate owner or pair no longer matches. Open Start fresh HTTPS setup below to preserve the previous setup and choose the owner for the current pair.',
  };
  if (replacementProblems.has(errorCode)) return { title: 'Set up HTTPS again',
    help: 'Choose Start fresh HTTPS setup below to preserve this setup and return to normal setup.' };
  if (errorCode === 'https_peer_owner_conflict') return { title: 'Agree on one certificate owner',
    help: 'Choose the same certificate owner on both computers. Prepare a fresh setup on a computer whose saved choice needs to change, then set up the owner first.' };
  if (['https_peer_fresh_setup_required', 'https_peer_recovery_required', 'https_peer_setup_unavailable'].includes(errorCode)) return {
    title: errorCode === 'https_peer_recovery_required' ? 'Reconnect the paired computer first' : 'Prepare the paired computer first',
    help: errorCode === 'https_peer_fresh_setup_required'
      ? 'Open Web access on the computer receiving this owner’s certificate and choose Start fresh HTTPS setup. Return here after its previous setup has been preserved.'
      : errorCode === 'https_peer_setup_unavailable'
        ? 'Open Web access on the paired computer. Complete or repair its saved setup before continuing here.'
        : 'Finish reconnecting or recovering the pair before continuing replacement on this certificate owner.',
  };
  if (errorCode === 'https_peer_owner_not_configured' || errorCode === 'https_pair_not_ready') return {
    title: errorCode === 'https_pair_not_ready' ? 'Finish pairing first' : 'Set up the certificate owner first',
    help: errorCode === 'https_pair_not_ready' ? 'Complete pairing before returning to HTTPS setup.'
      : 'Complete Web access setup on the selected owner, then enable HTTPS here using Paired computer.',
  };
  if (errorCode === 'helper_hostname_changed') return { title: 'Update the HTTPS hostname',
    help: failures.helper_hostname_changed };
  if (errorCode === 'helper_tailnet_changed') return { title: 'Review the Tailscale network',
    help: failures.helper_tailnet_changed };
  if (errorCode) return { title: errorCode === 'identity_restore_required' ? 'Review the saved identity' : 'Resolve the setup problem',
    help: errorCode === 'identity_restore_required'
      ? 'Use Restore saved identity after confirming its previous owner cannot restart, or start fresh below to authorize a distinct identity.'
      : 'Follow the explanation below, then select Recheck to confirm the result. Current access remains shown above.' };
  if (state.setup?.credentialsReady === false) return { title: 'Set an admin password first',
    help: 'In Configuration, set controller.web_token to at least 24 characters. If a family password is configured, it must also have at least 24 characters and differ from the admin password.' };
  if (!state.enabled && state.phase === 'disabled' && !retainedRenewal) return { title: savedSetup ? 'Re-enable HTTPS' : 'Set up secure browser access',
    help: peerOwner ? 'Select Enable HTTPS to use the certificate from the already selected paired owner. Complete any certificate renewal on that computer.'
      : state.pair?.paired && !state.pair.ownerId
      ? 'Choose which computer will issue and renew the certificate, then select Set up HTTPS. This choice stays separate from the master/slave role.'
      : savedSetup ? 'Select Enable HTTPS to reuse the saved HTTPS setup. Its helper identity and any saved certificate stay in place. Renewed authorization uses the current sign-in link displayed in this panel.'
      : 'Select Set up HTTPS, then sign in to Tailscale using the displayed authorization link. An existing host or Home Assistant Tailscale connection does not enroll this dedicated certificate helper.' };
  if (certificateExpired && state.helper?.state !== 'authorization_required') return { title: peerOwner ? 'Renew the certificate on the paired computer' : 'Renew the certificate',
    help: peerOwner ? 'The saved certificate has expired. Open Web access on the paired certificate owner to renew it, then select Recheck on this computer.'
      : 'The saved certificate has expired. Select Recheck to request renewal, then review any reported problem. Recovery access has separate readiness.' };
  if (certificateValid && state.enabled === true && state.transport?.https?.listening === false && ['ready', 'degraded'].includes(state.phase))
    return { title: 'Recover the HTTPS listener', help: 'A valid certificate is saved, but this computer’s HTTPS listener is stopped. Select Recheck, then review any listener or port problem reported below.' };
  if (peerOwner && !tlsReady) return { title: 'Finish setup on the paired computer',
    help: 'Open Web access on the paired certificate owner. This computer receives its certificate from that owner; it does not need a separate Tailscale sign-in.' };
  if (state.phase === 'authorization_required' || state.helper?.state === 'authorization_required')
    return authorizationUrl ? { title: 'Sign in to Tailscale',
      help: 'Open the authorization link below and complete any required approval for this dedicated certificate node, then select Recheck.' }
      : { title: 'Authorization link unavailable',
        help: 'No authorization link was received from the certificate helper. Select Retry setup to request one. Its installed runtime and saved identity are preserved.' };
  if (state.phase === 'approval_or_connection_pending' || state.helper?.state === 'approval_or_connection_pending') return { title: 'Check Tailscale approval',
    help: 'Tailscale has not confirmed this helper’s connection. Check Machines for device approval or Tailnet Lock requirements, then select Recheck.' };
  if (state.phase === 'certificate_settings_required') return { title: 'Enable certificates in Tailscale',
    help: 'Open Tailscale DNS settings below, enable MagicDNS and HTTPS certificates, then select Retry setup. Certificate issuance is independent of household DNS.' };
  if (tlsReady) return null;
  if (!state.enabled && retainedRenewal) return { title: 'Paired access remains enabled',
    help: 'Local HTTPS is disabled here. This computer remains responsible for the pair’s certificate renewal and Tailscale entrance until the peer confirms HTTPS is disabled. Current forwarding status is shown above.' };
  if (unconfirmed) return { title: 'Confirm HTTPS readiness', help: 'Current certificate or listener evidence is missing. Select Recheck to refresh it; recovery access has separate readiness.' };
  return { title: 'Finish certificate setup', help: 'Complete Tailscale sign-in and certificate settings, then select Recheck. Certificate issuance does not require household router DNS.' };
}

export function httpsAccessUrl(value, hostname) {
  if (typeof hostname !== 'string' || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/.test(hostname)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === hostname && !url.username && !url.password
      && (!url.port || port(Number(url.port))) && url.pathname === '/' && !url.search && !url.hash ? url.href : null;
  } catch { return null; }
}

export function insecureWebWarning(transport, { protocol, hostname, ingress = false } = {}) {
  const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname);
  if (!ingress && protocol === 'http:' && !loopback)
    return 'Unencrypted connection. Passwords and household data can be intercepted or modified on the network. Use HTTPS when available.';
  if (transport?.lanHttp?.configured === true || transport?.lanHttp?.enabled === true)
    return 'Unencrypted LAN HTTP backup is enabled. Passwords and household data can be intercepted or modified on that connection.';
  return '';
}

/** Pairing reset changes this computer's identity. Only a fresh admin read can
 * establish which HTTPS recovery path applies; certificate presence alone
 * never establishes ownership or preserves a pair binding. */
export function pairingResetHttpsNotice(status, currentNodeId) {
  const notice = message => ({ title: 'Web access after reset', message });
  const unknown = notice('Reset changes this computer’s identity and may block HTTPS listeners and the certificate helper until review. HTTPS setup could not be confirmed. After reset, open Web access on both computers through recovery access to see the required next step.');
  if (!status || status.version !== 1 || status.stale === true || status.available === false || status.managementError
    || status.busy === true || status.operation?.state === 'running' || !Object.hasOwn(phases, status.phase)) return unknown;
  const saved = status.enabled === true || Boolean(status.certificate || status.hostname || status.pair?.ownerId
    || status.updates?.installed || status.helper?.version);
  if (!saved && status.enabled === false && status.phase === 'disabled' && status.recovery?.kind === 'fresh')
    return notice('This computer has no HTTPS setup to recover, so no extra HTTPS setup is needed here. If the paired computer uses HTTPS, review Web access there after its peer’s identity changes.');
  if (!saved || typeof currentNodeId !== 'string' || !currentNodeId || status.pair?.paired !== true
    || typeof status.pair.ownerId !== 'string' || !status.pair.ownerId
    || status.error === 'https_pair_identity_changed' && !status.pair.reauthorization
    || status.phase === 'repair_required') return unknown;
  if (status.pair.localOwner === true && status.pair.ownerId === currentNodeId)
    return notice('Reset changes the certificate owner’s identity and blocks saved HTTPS listeners and the helper until review. Start fresh HTTPS setup on the receiving computer first, then on this computer, and follow normal setup. The HTTPS address may change; household DNS and browser sign-in may need updating.');
  if (status.pair.localOwner === false && status.pair.ownerId !== currentNodeId)
    return notice('Reset changes this computer’s identity and blocks saved HTTPS listeners and the certificate helper until review. If the same pair and certificate owner remain, use Authorize current pair in Web access on both computers to preserve the address, identity and certificates. Web access will explain any other required setup.');
  return unknown;
}

/** Missing listener evidence remains unknown, even if a certificate exists. */
export function secureWebAccessView(state = {}, { admin = false, now = Date.now() } = {}) {
  const transport = state.transport ?? {}, tls = transport.https;
  const phase = phases[state.phase] ?? ['Status unavailable', 'This computer’s HTTPS status is unavailable.'];
  const busy = state.busy === true || state.operation?.state === 'running' || state.phase === 'preparing';
  const certificate = state.certificate;
  const expiresAt = new Date(certificate?.expiresAt ?? NaN).getTime();
  const certificateValid = Number.isFinite(expiresAt) && expiresAt > now;
  const certificateExpired = Number.isFinite(expiresAt) && expiresAt <= now;
  const tlsReady = state.enabled === true && tls?.listening === true && certificateValid;
  const unavailable = state.enabled === true && ['ready', 'degraded'].includes(state.phase)
    && (tls?.listening === false || Number.isFinite(expiresAt) && expiresAt <= now);
  const unconfirmed = state.enabled === true && state.phase === 'ready' && !unavailable && !tlsReady;
  const url = admin ? httpsAccessUrl(state.url, state.hostname) : null;
  const hostname = url ? state.hostname : null;
  const dns = state.dns ?? {};
  const dnsText = { not_configured: 'Check not configured', ready: 'Reported address matches', mismatch: 'Address does not match',
    unavailable: 'Check unavailable', address_confirmation_required: 'Address needs confirmation' }[dns.state] ?? 'Not checked';
  const dnsChecked = dns.state !== 'not_configured' && dns.checkedAt != null;
  const retainedRenewal = admin && state.pair?.localOwner === true && state.pair.peerRenewalRequired === true;
  const peerOwner = state.pair?.ownerId && state.pair.localOwner === false;
  const helperManagementAvailable = admin && !peerOwner;
  const remoteUnavailable = admin && !peerOwner && state.remoteAccess?.state === 'unavailable' && (state.enabled === true || retainedRenewal);
  const savedSetup = Boolean(state.pair?.ownerId || state.updates?.installed || state.certificate)
    && !(state.pair?.paired === true && !state.pair.ownerId);
  const errorCode = state.error ?? state.managementError ?? tls?.error ?? state.updates?.error ?? '';
  const fresh = admin && typeof state.recovery?.fresh?.token === 'string' && state.recovery.fresh.token
    ? state.recovery.fresh : null;
  const continuingReplacement = Boolean(fresh && state.operation?.action === 'start-fresh'
    && ['interrupted', 'failed'].includes(state.operation.state));
  const replacementNeeded = replacementProblems.has(errorCode)
    || errorCode === 'https_pair_identity_changed' && !state.pair?.reauthorization || continuingReplacement;
  const summaryProblem = Object.hasOwn(storageProblems, errorCode) ? storageProblems[errorCode].cause
    : replacementNeeded && Object.hasOwn(replacementCauses, errorCode) ? replacementCauses[errorCode] : null;
  const problemInSummary = admin && !busy && Boolean(summaryProblem);
  const receipt = admin ? operationReceipt(state.operation, now) : null;
  const authorizationUrl = admin && !peerOwner && (state.enabled === true || retainedRenewal)
    && errorCode !== 'helper_authorization_start_failed' && state.helper?.state === 'authorization_required'
    ? helperAuthorizationUrl(state.helper?.authorizationUrl) : null;
  const expectedAddress = admin ? ipv4(dns.expectedAddress) : null;
  const localDestination = expectedAddress?.startsWith('127.') === true;
  const householdAddress = localDestination ? null : expectedAddress;
  const recoveryUrl = admin ? loopbackUrl(transport.recovery) : null;
  const dnsPending = admin && state.phase === 'ready' && tlsReady && dns.state !== 'ready';
  const newerRelease = releaseDifference(state.updates?.candidate, state.updates?.installed) === 1;
  const checkedRelease = releaseDifference(state.updates?.latest, state.updates?.installed);
  const checkClockKnown = typeof state.updates?.lastSuccessfulCheck === 'number'
    && Number.isFinite(state.updates.lastSuccessfulCheck) && state.updates.lastSuccessfulCheck >= 0;
  const listener = value => value?.listening === true ? `Listening${port(value.address?.port) ? ` · port ${value.address.port}` : ''}`
    : value?.enabled === false ? 'Disabled' : value?.listening === false ? 'Unavailable' : 'Unknown';
  return {
    label: unavailable ? 'HTTPS unavailable' : unconfirmed ? 'HTTPS not confirmed' : remoteUnavailable ? 'Needs attention' : retainedRenewal && !state.enabled ? 'Disabled · peer renewal retained'
      : dnsPending ? dns.state === 'mismatch' ? 'HTTPS ready · DNS mismatch' : 'HTTPS ready · DNS not verified' : phase[0],
    tone: unavailable || remoteUnavailable || ['degraded', 'repair_required', 'authorization_required', 'certificate_settings_required'].includes(state.phase)
      ? 'attention' : state.phase === 'ready' && !unconfirmed ? 'available' : 'pending',
    summary: problemInSummary ? summaryProblem : unavailable ? Number.isFinite(expiresAt) && expiresAt <= now
      ? 'The certificate has expired. HTTPS is unavailable; recovery access remains separate. Review certificate renewal below.'
      : 'The HTTPS listener is unavailable. Recovery access remains separate; review the reported problem and retry.'
      : unconfirmed ? 'Current listener or certificate evidence is missing. Recheck to confirm HTTPS readiness; recovery access has separate readiness.'
      : remoteUnavailable ? tlsReady ? 'Local HTTPS is ready. Tailscale access needs attention; review the connection problem below.'
        : 'Tailscale access needs attention. Local HTTPS is shown separately; review the connection problem below.'
      : dnsPending ? dns.state === 'mismatch' ? 'HTTPS is running, but the checked DNS address does not match the expected LAN address. Review household DNS below.'
        : 'This computer has a valid certificate and its HTTPS listener is running. Household DNS has not been verified.' : phase[1],
    https: state.enabled === true && tls?.listening === false ? 'Not listening' : listener(tls), expiry: date(certificate?.expiresAt),
    remote: !admin ? '' : peerOwner ? 'Managed on the paired computer'
      : state.remoteAccess?.state === 'configured' ? 'Forwarding configured'
      : state.remoteAccess?.state === 'unavailable' ? 'Unavailable'
      : state.remoteAccess?.state === 'configuring' ? 'Configuring' : state.remoteAccess?.state === 'disabled' ? 'Disabled' : 'Not checked',
    hasCertificate: certificate?.expiresAt !== undefined && certificate?.expiresAt !== null,
    http: transport.lanHttp?.enabled === true ? `${listener(transport.lanHttp)} · unencrypted` : listener(transport.lanHttp),
    recovery: listener(transport.recovery), ingress: listener(transport.ingress),
    admin, enabled: state.enabled === true, busy, url, hostname,
    addressHelp: !url ? '' : `${localDestination
      ? 'The reported destination is loopback and reaches only this computer. Household access needs a LAN listener and matching DNS.'
      : 'At home, household DNS must point this hostname to the LAN destination. Away, connect your device to the same Tailscale network.'} Remote access requires ${state.pair?.paired ? 'the certificate owner' : 'this computer'} to stay running. See Household DNS & recovery below for connection checks.`,
    enableLabel: savedSetup ? 'Enable HTTPS' : 'Set up HTTPS',
    pairSetup: admin && state.pair?.paired === true && !state.pair.ownerId,
    owner: admin && state.pair?.paired === true && state.pair.ownerId
      ? `HTTPS owner · ${state.pair.localOwner === true ? 'This computer' : 'Paired computer'}` : '',
    peerRenewal: retainedRenewal && !state.enabled ? 'This computer retains responsibility for certificate renewal and the Tailscale entrance until the peer confirms HTTPS is disabled. Forwarding uses the shared address, independently of controller roles.' : '',
    authorizationUrl,
    next: admin && Object.hasOwn(phases, state.phase) ? nextStep(state, { tlsReady, certificateValid, certificateExpired, unconfirmed, peerOwner, retainedRenewal, savedSetup, authorizationUrl, errorCode }) : null,
    setupAvailable: Object.hasOwn(phases, state.phase) && state.setup?.credentialsReady !== false && !replacementNeeded,
    recheckAvailable: !replacementNeeded && !state.pair?.reauthorization && errorCode !== 'identity_restore_required',
    retryAvailable: state.enabled === true && !replacementNeeded && !state.pair?.reauthorization && !['helper_hostname_changed', 'helper_tailnet_changed', 'https_pair_identity_changed', 'https_peer_owner_conflict', 'https_peer_owner_not_configured', 'https_pair_not_ready'].includes(errorCode) && (Boolean(errorCode) || unavailable
      || ['degraded', 'repair_required', 'certificate_settings_required'].includes(state.phase)
      || state.phase === 'authorization_required' && !authorizationUrl),
    accountLinks: admin && !peerOwner && ['approval_or_connection_pending', 'certificate_settings_required'].includes(state.phase),
    dnsText: dnsChecked ? `${dnsText} · ${date(dns.checkedAt)}` : dnsText,
    networkNotice: localDestination ? 'This loopback destination cannot provide household access. Confirm the reserved server LAN address or shared pair VIP.' : '',
    dnsHelp: hostname ? 'Certificate issuance does not require router DNS changes. A successful check on this computer does not verify other household devices.'
      : 'Certificate issuance can be completed before configuring household DNS.',
    dnsResolver: admin ? ipv4(dns.resolver) ?? 'Not configured' : '',
    expectedAddress: expectedAddress ? `${expectedAddress}${localDestination ? ' · this computer only' : ''}` : 'Confirm the reserved LAN IPv4 address',
    dnsA: admin ? Array.isArray(dns.a) && dns.a.length ? dns.a.join(', ') : dnsChecked && dns.state !== 'unavailable' ? 'No answers' : 'Not checked' : '',
    dnsAAAA: admin ? Array.isArray(dns.aaaa) && dns.aaaa.length ? dns.aaaa.join(', ') : dnsChecked && dns.state !== 'unavailable' ? 'No answers' : 'Not checked' : '',
    hostsEntry: hostname && householdAddress ? `${householdAddress} ${hostname}` : '',
    curlCommand: url && householdAddress ? `curl --resolve '${hostname}:${new URL(url).port || '443'}:${householdAddress}' '${url}'` : '',
    browserInstructions: !admin ? '' : 'Configure the hostname mapping and check the connection in Household DNS & recovery. Open the full HTTPS address on each intended device and sign in normally; a new address has its own browser session.',
    recoveryHelp: !admin ? '' : recoveryUrl ? `The reported loopback endpoint is ${recoveryUrl} ${state.environment === 'home-assistant'
      ? 'inside this application’s network namespace. Home Assistant ingress is a separate recovery entrance; another SSH add-on does not automatically share this listener.'
      : 'on this application’s computer. Remote loopback recovery requires an SSH tunnel to that listener.'}`
      : 'The recovery endpoint is not confirmed. Recovery and Home Assistant ingress have separate status; a wildcard listener is not a client address.',
    lanBackupHelp: admin ? 'To enable LAN HTTP backup, set web.lan_http_enabled to true in this computer’s private configuration, then restart. It is disabled by default.' : '',
    dnsInstructions: localDestination ? 'A loopback destination cannot provide household access. Confirm the reserved server LAN IPv4 address or shared pair VIP before configuring the hostname mapping.'
      : hostname ? `Add a local DNS A-record for ${hostname} pointing to ${householdAddress ?? 'the server’s reserved LAN IPv4 address'}.${state.pair?.paired ? ' Use the shared pair VIP rather than either computer’s individual address.' : ' Reserve that address in DHCP.'}`
      : `After certificate setup, map the exact certificate hostname to ${state.pair?.paired ? 'the shared pair VIP' : 'the server’s reserved LAN IPv4 address'}.`,
    helper: admin ? state.updates?.installed ?? state.helper?.version ?? 'Not installed' : null,
    keyExpiry: admin ? state.helper?.nodeKeyExpired === true ? 'Expired (reported by Tailscale)' : keyExpiry(state.helper?.nodeKeyExpiresAt, now) : null,
    keyExpired: admin && (state.helper?.nodeKeyExpired === true || Number.isFinite(new Date(state.helper?.nodeKeyExpiresAt ?? NaN).getTime())
      && new Date(state.helper.nodeKeyExpiresAt).getTime() <= now),
    securityWarning: admin && state.helper?.securityUpdate === true
      ? 'An urgent security update for this helper was reported by Tailscale. Check eligible signed releases; advisory coverage is incomplete.' : '',
    securityReported: admin && state.helper?.securityUpdate === true && state.helper?.securityObservedAt
      ? `Vendor signal reported ${date(state.helper.securityObservedAt)}.` : '',
    securityStatus: admin ? state.helper?.securityUpdate === true ? 'Urgent update reported'
      : state.helper?.securityUpdate === false ? 'No urgent update reported' : 'Not reported' : null,
    tested: admin ? state.updates?.testedVersion ?? 'Not reported' : null,
    installed: admin ? state.updates?.installed ?? null : null,
    latest: admin ? state.updates?.latest ?? 'Not checked' : null,
    checked: admin ? checkClockKnown ? date(state.updates.lastSuccessfulCheck) : 'Not checked' : null,
    policy: state.updates?.policy === 'manual' ? 'manual' : 'automatic',
    updateAvailable: helperManagementAvailable && newerRelease,
    releaseSummary: helperManagementAvailable ? !state.updates?.installed ? 'Set up HTTPS to install the tested helper release.'
      : newerRelease ? 'A newer eligible release is available.' : checkedRelease === 0 ? checkClockKnown
        ? 'Up to date with the last checked release.' : 'Installed and observed release match; check time unknown.'
      : checkedRelease === -1 ? checkClockKnown
        ? 'The installed helper is newer than the last checked release.'
        : 'The installed helper is newer than the observed release; check time unknown.'
      : 'Check releases to compare the installed helper with the current supported release.' : '',
    helperManagementAvailable,
    updateSummary: peerOwner ? 'Certificate renewal and helper updates are managed on the paired certificate-owner computer.'
      : state.updates?.policy === 'manual' ? 'Signed stable releases wait for explicit installation approval.'
      : 'Signed stable releases are checked and installed automatically. Existing HTTPS can keep using a valid stored certificate after a helper update fails; some helper failures require repair.',
    restoreIdentity: admin && errorCode === 'identity_restore_required',
    pairReauthorization: admin ? state.pair?.reauthorization ?? null : null,
    fresh, replacementNeeded, continuingReplacement, problemInSummary,
    replacementVisible: admin && Boolean(fresh || state.recovery?.error),
    replacementError: admin ? failure(state.recovery?.error, state.environment) : '',
    receipt,
    problemCode: admin && typeof errorCode === 'string' && errorCode ? errorCode : receipt?.error ?? '',
    historicalProblem: !errorCode && Boolean(receipt?.error),
    error: admin ? errorCode === 'https_pair_identity_changed' && !state.pair?.reauthorization
      ? replacementCauses.https_pair_identity_changed
      : failure(errorCode, state.environment) : '',
  };
}

/** This panel owns computer-local web management. It deliberately has no
 * equipment write scope, so an administrator on the slave can manage web access. */
export function createSecureWebAccessPanel({ document, request, getAccess = () => null,
  onAccess = () => {}, ingress = false, now = Date.now, confirm = confirmAction }) {
  const $ = id => document.getElementById(id), fold = $('secure-web-access-details');
  const location = document.defaultView?.location ?? {};
  let state = {}, overview, pending = false, pendingAction = null, policyDraft = null, readFailure = '', reading, epoch = 0, lastRead = 0, status, localReceipt, replacementContext;
  const recoverySession = () => ingress || getAccess()?.source === 'ingress' || location.protocol === 'http:'
    && (state.transport?.recovery?.listening === true || state.transport?.lanHttp?.listening === true);
  const setText = (id, text) => { const node = $(id); if (node && node.textContent !== text) node.textContent = text; };
  function render() {
    const admin = getAccess()?.role === 'admin';
    const view = secureWebAccessView(state, { admin, now: now() });
    const waiting = admin && pendingAction;
    const next = waiting && !view.busy
      ? { title: `${pendingAction === 'enable' ? view.enableLabel : actionLabels[pendingAction]} request in progress`, help: 'Waiting for the request result. Current HTTPS readiness is shown separately above.' }
      : view.next;
    if (!pending && (!view.busy || state.operation?.action !== 'set-update-policy' || state.updates?.policy === policyDraft)) policyDraft = null;
    setText('secure-web-access-state', readFailure ? 'Status unavailable' : view.label);
    $('secure-web-access-state').dataset.state = readFailure ? 'attention' : view.tone;
    setText('secure-web-access-remote', view.remote);
    $('secure-web-access-remote-row').hidden = !admin;
    setText('secure-web-access-summary', readFailure
      ? 'Latest web access status could not be confirmed. Values below are from the last successful status read.' : view.summary);
    for (const field of ['https', 'expiry', 'http', 'recovery', 'ingress']) setText(`secure-web-access-${field}`, view[field]);
    $('secure-web-access-expiry-row').hidden = !view.hasCertificate;
    $('secure-web-access-admin').hidden = !admin;
    $('secure-web-access-standby').hidden = status?.readOnly !== true && status?.role !== 'slave';
    setText('secure-web-access-standby', status?.role === 'slave' ? 'Slave · web access can be managed here.'
      : 'Web access can be managed here while household control is unavailable.');
    $('secure-web-access-owner-choice').hidden = !view.pairSetup;
    $('secure-web-access-owner').hidden = !view.owner;
    setText('secure-web-access-owner', view.owner);
    setText('secure-web-access-peer-renewal', view.peerRenewal);
    $('secure-web-access-peer-renewal').hidden = !view.peerRenewal;
    setText('secure-web-access-security-help', view.securityWarning);
    setText('secure-web-access-security-reported', view.securityReported);
    $('secure-web-access-security-warning').hidden = !view.securityWarning;
    const available = admin && !pending && !view.busy && !readFailure && Object.hasOwn(phases, state.phase);
    for (const action of ['enable', 'recheck', 'retry', 'disable', 'check-updates', 'update-now', 'restore-identity', 'reauthorize-pair'])
      $(`secure-web-access-${action}`).disabled = !available || action === 'update-now' && !view.updateAvailable
        || action === 'check-updates' && !view.helperManagementAvailable
        || action === 'enable' && !view.setupAvailable;
    $('secure-web-access-restore-identity').hidden = !view.restoreIdentity;
    $('secure-web-access-restore-identity').disabled = !available || !view.restoreIdentity;
    $('secure-web-access-reauthorize-pair').hidden = !view.pairReauthorization;
    $('secure-web-access-reauthorize-pair').disabled = !available || !view.pairReauthorization;
    const replacement = $('secure-web-access-replacement-details');
    replacement.hidden = !view.replacementVisible;
    $('secure-web-access-setup-guide').hidden = view.replacementNeeded;
    const currentReplacementContext = view.replacementNeeded ? state.recovery?.kind ?? state.error ?? state.managementError : null;
    if (currentReplacementContext && currentReplacementContext !== replacementContext) {
      $('secure-web-access-setup-details').open = true;
      replacement.open = true;
    }
    replacementContext = currentReplacementContext;
    $('secure-web-access-start-fresh').disabled = !available || !view.fresh || !recoverySession();
    $('secure-web-access-replacement-intro').hidden = view.replacementNeeded;
    setText('secure-web-access-start-fresh', view.continuingReplacement ? 'Continue fresh HTTPS setup' : 'Start fresh HTTPS setup');
    setText('secure-web-access-replacement-help', !view.replacementVisible ? '' : recoverySession()
      ? 'Recovery access is open. Any other process using the old identity must be stopped and prevented from restarting. This computer stops its own helper.'
      : state.environment === 'home-assistant'
        ? 'Open this application through Home Assistant ingress, then return to Web access and start fresh there. This keeps your connection available while HTTPS closes.'
        : 'Open this computer’s HTTP recovery entrance, then return to Web access and start fresh there. See Household DNS & recovery below for the available entrance. This keeps your connection available while HTTPS closes.');
    setText('secure-web-access-replacement-error', view.replacementError);
    $('secure-web-access-replacement-error').hidden = !view.replacementError;
    $('secure-web-access-enable').hidden = view.enabled || view.replacementNeeded;
    $('secure-web-access-recheck').hidden = !view.recheckAvailable;
    setText('secure-web-access-enable', view.enableLabel);
    $('secure-web-access-disable').hidden = !view.enabled;
    $('secure-web-access-retry').hidden = !view.retryAvailable || view.restoreIdentity;
    $('secure-web-access-update-groups').hidden = !view.helperManagementAvailable;
    $('secure-web-access-update-controls').hidden = !view.helperManagementAvailable;
    $('secure-web-access-update-policy').disabled = !available || !view.helperManagementAvailable;
    $('secure-web-access-update-now').hidden = !view.updateAvailable;
    $('secure-web-access-owner-select').disabled = !available || !view.pairSetup;
    const policy = policyDraft ?? view.policy;
    if ($('secure-web-access-update-policy').value !== policy) $('secure-web-access-update-policy').value = policy;
    const authorization = $('secure-web-access-authorize');
    $('secure-web-access-authorization').hidden = !view.authorizationUrl;
    if (view.authorizationUrl) authorization.setAttribute('href', view.authorizationUrl); else authorization.removeAttribute('href');
    $('secure-web-access-next').hidden = !next;
    setText('secure-web-access-next-title', next?.title ?? '');
    setText('secure-web-access-next-help', next?.help ?? '');
    $('secure-web-access-account-links').hidden = !view.accountLinks;
    const link = $('secure-web-access-url'); link.hidden = !view.url; $('secure-web-access-address').hidden = !view.url;
    if (view.url) link.setAttribute('href', view.url); else link.removeAttribute('href');
    setText('secure-web-access-url', view.url ?? '');
    setText('secure-web-access-address-help', view.addressHelp);
    setText('secure-web-access-dns', admin ? view.dnsText : 'Not checked');
    setText('secure-web-access-network-notice', view.networkNotice);
    $('secure-web-access-network-notice').hidden = !view.networkNotice;
    setText('secure-web-access-dns-help', admin ? view.dnsHelp : 'Certificate issuance can be completed before configuring household DNS.');
    for (const [field, id] of [['dnsResolver', 'dns-resolver'], ['expectedAddress', 'expected-address'], ['dnsA', 'dns-a'], ['dnsAAAA', 'dns-aaaa']])
      setText(`secure-web-access-${id}`, admin ? view[field] : '');
    setText('secure-web-access-dns-instructions', admin ? view.dnsInstructions : '');
    setText('secure-web-access-browser-instructions', admin ? view.browserInstructions : '');
    setText('secure-web-access-recovery-help', admin ? view.recoveryHelp : '');
    setText('secure-web-access-lan-backup-help', admin ? view.lanBackupHelp : '');
    $('secure-web-access-hosts-help').hidden = !view.hostsEntry;
    setText('secure-web-access-hosts-entry', view.hostsEntry);
    $('secure-web-access-curl-help').hidden = !view.curlCommand;
    setText('secure-web-access-curl-command', view.curlCommand);
    $('secure-web-access-connection-tests-details').hidden = !view.hostsEntry && !view.curlCommand;
    setText('secure-web-access-helper', view.helper ?? 'Not installed');
    setText('secure-web-access-key-expiry', view.keyExpiry ?? 'Not reported');
    $('secure-web-access-key-expiry').classList.toggle('form-error', Boolean(view.keyExpired));
    setText('secure-web-access-tested', view.tested ?? 'Not reported');
    setText('secure-web-access-latest', view.latest ?? 'Not checked');
    setText('secure-web-access-update-check', view.checked ?? 'Not checked');
    setText('secure-web-access-security-status', view.securityStatus ?? 'Not reported');
    setText('secure-web-access-release-summary', view.releaseSummary);
    setText('secure-web-access-update-summary', admin ? view.updateSummary : '');
    setText('secure-web-access-problem-code', view.problemCode);
    setText('secure-web-access-problem-label', (view.busy || waiting || readFailure) && view.error ? 'Last reported problem code'
      : view.historicalProblem ? 'Last action problem code' : 'Current problem code');
    $('secure-web-access-problem-row').hidden = !view.problemCode;
    setText('secure-web-access-last-error', (view.busy || waiting) && view.error ? `Last reported problem · ${view.error}` : '');
    $('secure-web-access-last-error').hidden = !(view.busy || waiting) || !view.error;
    if (localReceipt && !actionReceiptRecent(localReceipt.at, now())) localReceipt = null;
    setText('secure-web-access-receipt', view.receipt?.text ?? '');
    $('secure-web-access-receipt').hidden = !view.receipt;
    setText('secure-web-access-request-receipt', admin ? localReceipt?.text ?? '' : '');
    $('secure-web-access-request-receipt').hidden = !admin || !localReceipt;
    if (!pending || waiting) {
      const message = readFailure || (view.busy || waiting ? next ? '' : 'A web access operation is running. Status updates automatically.'
        : view.problemInSummary ? '' : view.error);
      setText('secure-web-access-message', message);
      $('secure-web-access-message').classList.toggle('form-error', Boolean(readFailure) || !view.busy && !waiting && Boolean(message));
    }
    const warning = insecureWebWarning(state.transport, { protocol: location.protocol, hostname: location.hostname, ingress })
      || (!overview?.transport && typeof overview?.warning === 'string' ? overview.warning : '');
    setText('web-unsafe-warning', warning); $('web-unsafe-warning').hidden = !warning;
  }
  async function refresh({ force = false } = {}) {
    if (getAccess()?.role === 'family') return;
    if (reading) return reading;
    if (!force && lastRead && now() - lastRead < 15_000) return;
    const generation = epoch;
    reading = (async () => {
      try {
        const next = await request('/api/web-access');
        if (generation !== epoch) return;
        if (!next || next.version !== 1) throw new Error('The Web access status format is unsupported. Use matching application versions before continuing.');
        if (next.webAccess) onAccess(next.webAccess);
        state = next; lastRead = now(); readFailure = ''; render();
      } catch (error) {
        if (generation !== epoch || error.status === 401) return;
        readFailure = `Web access status could not be refreshed. ${failure(error.code ?? error.message, state.environment) || 'The latest result is not confirmed.'}`;
        lastRead = now(); render();
      } finally { if (generation === epoch) reading = null; }
    })();
    return reading;
  }
  async function run(action, extra = {}) {
    if (!Object.hasOwn(actionLabels, action) || pending || readFailure || state.operation?.state === 'running' || getAccess()?.role !== 'admin' || !Object.hasOwn(phases, state.phase)) return false;
    const actionView = secureWebAccessView(state, { admin: true });
    if (actionView.busy) return false;
    if (action === 'enable' && !actionView.setupAvailable) return false;
    if (action === 'recheck' && !actionView.recheckAvailable) return false;
    if (action === 'update-now' && !actionView.updateAvailable
        || ['check-updates', 'set-update-policy'].includes(action) && !actionView.helperManagementAvailable) return false;
    if (action === 'restore-identity' && !secureWebAccessView(state, { admin: true }).restoreIdentity) return false;
    if (action === 'reauthorize-pair' && !actionView.pairReauthorization) return false;
    if (action === 'start-fresh' && (!actionView.fresh || !recoverySession())) return false;
    const pairToken = actionView.pairReauthorization?.token;
    const freshToken = actionView.fresh?.token;
    const generation = epoch;
    const previousFocus = document.activeElement;
    pending = true;
    if (!['disable', 'restore-identity', 'reauthorize-pair', 'start-fresh'].includes(action)) render();
    try {
      if (action === 'disable' && !await confirm({ document, title: 'Disable HTTPS on this computer?',
        message: 'The HTTPS entrance closes. The certificate helper identity and valid certificate stay saved for re-enabling. Loopback recovery, Home Assistant ingress and any explicitly configured LAN HTTP backup remain available.'
          + (state.pair?.localOwner === true
            ? ' Certificate renewal and Tailscale forwarding to the shared address remain on this computer if the peer needs HTTPS. They close after the peer confirms that its HTTPS is disabled.'
            : state.pair?.localOwner === false ? ' The paired certificate owner manages remote access separately.' : ' Its private Tailscale forwarding also closes.'),
        action: 'Disable HTTPS' })) return false;
      if (action === 'restore-identity' && !await confirm({ document, title: 'Restore the saved certificate identity here?',
        message: 'Continue only after the previous certificate-owner process is stopped and fenced from restarting. This rebinds the saved certificate helper identity to this computer. Running the old owner at the same time could allow two computers to use the same identity. Confirm that the previous owner is fenced before restoring.',
        action: 'Previous owner fenced · restore identity' })) return false;
      if (action === 'reauthorize-pair' && !await confirm({ document, title: 'Authorize HTTPS for the current pair?',
        message: 'Confirm that these are the intended paired computers. This authorizes their current identities for HTTPS and retains the existing certificate owner, saved helper identity, certificates and address. It does not grant heating or charging authority. Complete this review on both computers.',
        action: 'Authorize current pair' })) return false;
      if (action === 'start-fresh' && !await confirm({ document, title: 'Start fresh HTTPS setup on this computer?',
        message: 'The previous HTTPS setup and saved helper identity will be preserved. HTTPS on this computer will close, then the normal setup steps let you choose the certificate owner and authorize a new identity. The HTTPS address may change; update household DNS and sign in again afterward. Confirm that any other process using the previous identity is stopped and cannot restart. This computer stops its own helper. Heating, charging, history and pairing roles keep their own settings.',
        action: 'Previous owner stopped · start fresh' })) return false;
      if (generation !== epoch || getAccess()?.role !== 'admin') return false;
      if (action === 'restore-identity' && !secureWebAccessView(state, { admin: true }).restoreIdentity) return false;
      if (action === 'reauthorize-pair' && pairToken !== secureWebAccessView(state, { admin: true }).pairReauthorization?.token) return false;
      if (action === 'start-fresh' && (!recoverySession() || freshToken !== secureWebAccessView(state, { admin: true }).fresh?.token)) return false;
      pendingAction = action;
      if (action === 'set-update-policy' && ['automatic', 'manual'].includes(extra.policy)) policyDraft = extra.policy;
      localReceipt = null;
      render();
      const owner = action === 'enable' && state.pair?.paired === true && !state.pair.ownerId
        ? { owner: $('secure-web-access-owner-select').value } : {};
      const accepted = await request('/api/web-access', { action, ...owner, ...extra,
        ...(action === 'reauthorize-pair' ? { token: pairToken, confirmed: true } : {}),
        ...(action === 'start-fresh' ? { token: freshToken, confirmed: true, confirmedPreviousOwnerStopped: true } : {}),
        ...(action === 'restore-identity' ? { confirmedPeerFenced: true } : {}) });
      if (generation !== epoch) return false;
      if (!acceptedOperation(accepted, action)) throw new Error('The action reply did not contain a valid operation receipt. Its result must be checked before trying again.');
      state = { ...state, operation: accepted }; render();
      if (reading) await reading;
      lastRead = 0;
      await refresh({ force: true });
      return true;
    } catch (error) {
      if (generation === epoch && error.status !== 401) {
        localReceipt = { at: now(), text: `Last request · ${actionLabels[action] ?? 'Web access'} · ${date(now())}. ${failure(error.code ?? error.message, state.environment) || 'The reply could not be confirmed.'}` };
        if (reading) await reading;
        await refresh({ force: true });
      }
      return false;
    } finally {
      if (generation === epoch) {
        pending = false; pendingAction = null;
        render();
        const visible = node => node?.isConnected && !node.disabled && node.getClientRects().length;
        if (document.activeElement === document.body || !visible(document.activeElement)) {
          const destination = visible(previousFocus) ? previousFocus
            : visible($('secure-web-access-authorize')) ? $('secure-web-access-authorize')
              : visible($('secure-web-access-enable')) ? $('secure-web-access-enable') : $('secure-web-access-recheck');
          if (visible(destination)) destination.focus({ preventScroll: true });
        }
      }
    }
  }
  for (const action of ['enable', 'recheck', 'retry', 'disable', 'check-updates', 'update-now', 'restore-identity', 'reauthorize-pair', 'start-fresh'])
    $(`secure-web-access-${action}`).addEventListener('click', () => { void run(action); });
  $('secure-web-access-update-policy').addEventListener('change', () => {
    void run('set-update-policy', { policy: $('secure-web-access-update-policy').value });
  });
  fold.addEventListener('toggle', () => { if (fold.open) void refresh({ force: true }); });
  render();
  return {
    refresh, run,
    tick() {
      if (getAccess()?.role === 'admin' && fold.open && fold.checkVisibility?.() !== false && document.visibilityState !== 'hidden'
        && (readFailure || state.busy === true || state.operation?.state === 'running') && now() - lastRead >= 2000)
        return refresh({ force: true });
    },
    update(next) {
      status = next;
      overview = next?.webTransport;
      if (getAccess()?.role === 'family' && overview) state = {
        enabled: overview.enabled, phase: overview.phase, certificate: overview.certificate,
        transport: { https: { enabled: overview.enabled, listening: overview.secure },
          lanHttp: { enabled: Boolean(overview.warning) } },
      };
      render();
      if (fold.open || !lastRead) void refresh();
    },
    clear() {
      ++epoch; state = {}; overview = undefined; status = undefined; reading = null; lastRead = 0; pending = false; pendingAction = null; policyDraft = null; readFailure = ''; localReceipt = null;
      replacementContext = undefined; $('secure-web-access-replacement-details').open = false;
      $('secure-web-access-owner-select').value = 'local'; render();
    },
  };
}
