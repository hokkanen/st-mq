/** Keep application requests under the document's deployment prefix, including
 * Home Assistant ingress. Callers can use logical /api paths. */
export function applicationUrl(path, base = document.baseURI) {
  return new URL(String(path).replace(/^\/+/, ''), base).href;
}

// This selects the login message only. The server verifies ingress requests.
export function usesHomeAssistantLogin(pathname = location.pathname) {
  return /^\/api\/hassio_ingress\/[^/]+(?:\/|$)/.test(pathname);
}

export function authenticationMessage(ingress) {
  return ingress
    ? 'Your host session needs attention. Reopen this application from the host dashboard.'
    : 'Enter your password to view this installation.';
}

export const READ_TIMEOUT_MS = 20_000;
export const STATUS_STALE_MS = 45_000;

/** Bound the whole read, including body decoding. Promise racing also releases
 * callers when an injected/uncooperative transport ignores its AbortSignal. */
export function withReadDeadline(operation, { signal, timeoutMs = READ_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  return new Promise((resolve,reject) => {
    let settled = false, timer;
    const finish = (callback,value) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      signal?.removeEventListener('abort',cancel);
      controller.signal.removeEventListener('abort',aborted);
      callback(value);
    };
    const aborted = () => finish(reject,controller.signal.reason ?? new DOMException('Read cancelled','AbortError'));
    const cancel = () => controller.abort(signal.reason ?? new DOMException('Read cancelled','AbortError'));
    controller.signal.addEventListener('abort',aborted,{once:true});
    if (signal?.aborted) { cancel(); return; }
    signal?.addEventListener('abort',cancel,{once:true});
    timer = setTimeout(() => controller.abort(Object.assign(new Error('The read timed out before a complete response arrived.'),{name:'TimeoutError'})),timeoutMs);
    Promise.resolve().then(() => operation(controller.signal)).then(value => finish(resolve,value),error => finish(reject,error));
  });
}

/** Body failures share wording without exposing raw response fragments. */
export function responseReadError(error) {
  if (['AbortError', 'TimeoutError'].includes(error?.name)) return error;
  return error instanceof SyntaxError
    ? new SyntaxError('The server returned an unreadable response. Refresh this view to check again.')
    : Object.assign(new Error('The response ended before it could be read completely. Refresh to check the current result before trying again.'),
      { code: 'response_incomplete' });
}

/** No HTTP reply arrived. Browsers word this differently and technically, and
 * for a change the lost reply leaves its outcome unknown. */
export function transportError(error, { mutation = false } = {}) {
  if (error?.name !== 'TypeError') return error;
  return new TypeError(mutation ? 'The connection was lost before a reply arrived. Check the current state before trying again.'
    : 'The computer could not be reached.');
}

/** True when no complete HTTP reply arrived. It describes this browser's path
 * to the installation and is not evidence that the controller stopped. */
export const connectionFailure = error => error?.status === undefined
  && (['TypeError', 'TimeoutError'].includes(error?.name) || error?.code === 'response_incomplete');

/** A brief drop needs no alarm; null means reconnecting without one. */
export function connectionLossMessage({ available, stale }, { paired = false } = {}) {
  if (available && !stale) return null;
  return `${available ? 'This page has lost its connection to the installation. Readings below are the last received.'
    : 'This page could not reach the installation.'} Reconnecting continues automatically.${paired
    ? ' Access through Tailscale also pauses while the certificate owner restarts, even when it is the slave. This message alone does not mean that the master has stopped.' : ''}`;
}

export async function readJsonResponse(response) {
  // Expired HA ingress sessions return a plain-text 401 from Supervisor.
  // Authentication must not depend on decoding (or waiting for) its body.
  if (response.status === 401) {
    void response.body?.cancel().catch(() => {});
    return { response, result: {} };
  }
  let result;
  try { result = await response.json(); }
  catch (error) {
    if (response.ok) throw responseReadError(error);
    // Proxies can also return HTML/text for gateway and other HTTP errors.
    result = {};
  }
  return { response, result };
}

export function fetchJsonResponse(url, options = {}, { fetchImpl = fetch, timeoutMs = READ_TIMEOUT_MS } = {}) {
  const reading = (options.method ?? 'GET') === 'GET';
  const execute = async signal => {
    let response;
    try { response = await fetchImpl(url, { ...options, signal }); }
    catch (error) { throw transportError(error, { mutation: !reading }); }
    return readJsonResponse(response);
  };
  return reading ? withReadDeadline(execute,{signal:options.signal,timeoutMs}) : execute(options.signal);
}

/** Preserve authored API causes; never render a proxy's response body as an error. */
export function apiResponseError(response, result = {}, { mutation = false } = {}) {
  const status = response.status;
  const fallback = status === 403 ? 'Your current access does not allow this action.'
    : status === 413 ? 'The upload is larger than this connection accepts.'
      : status === 429 ? 'Too many requests. Wait briefly before trying again.'
        : status >= 500 ? mutation
          ? `The server could not confirm the request (HTTP ${status}). Check the current result before trying again.`
          : `The server could not return the requested information (HTTP ${status}).`
          : `The request was rejected (HTTP ${status}). Refresh the current state before trying again.`;
  const error = new Error(typeof result?.error === 'string' && result.error ? result.error : fallback);
  error.status = status;
  if (typeof result?.code === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,95}$/.test(result.code)) error.code = result.code;
  return error;
}

export function createCommunicationWatch({ clock = () => performance.now(), staleAfterMs = STATUS_STALE_MS } = {}) {
  const started = clock(); let receivedAt = null;
  return { received() { receivedAt = clock(); }, status() {
    const ageMs = Math.max(0,clock() - (receivedAt ?? started));
    return { available: receivedAt !== null, ageMs, stale: ageMs >= staleAfterMs };
  } };
}

/** Timer polls must not overtake a slow response indefinitely. An explicit
 * refresh (for example after login or a mutation) may still supersede it. */
export function createPollingRequest(request, { timeoutMs = READ_TIMEOUT_MS } = {}) {
  let pending;
  return ({ background = false } = {}) => {
    if (background && pending) return null;
    const current = withReadDeadline(signal => request({signal}),{timeoutMs});
    pending = current;
    const clear = () => { if (pending === current) pending = undefined; };
    current.then(clear, clear);
    return current;
  };
}
