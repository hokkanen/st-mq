import { Agent as HttpAgent, createServer, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { pairError } from './state.js';
import { RECOVERY_ERROR_CODES } from '../recovery/errors.js';
import { databaseErrorDetails } from '../storage/database-errors.js';
import { storageFailure } from '../replication/storage-failure.js';
import { SCHEMA_VERSION } from '../storage/schema.js';

const MAX_BODY = 2 * 1024 * 1024;
const WINDOW = 120000;
const ROUTE = '/v2/pair';
// Both directions authenticate the one current physical database contract.
// An unauthenticated envelope field cannot select an older schema context.
const CONTEXT = `st-mq-pair-v2:POST:/v2/pair:schema:${SCHEMA_VERSION}`;

function keyFor(token) {
  if (typeof token !== 'string' || token.length < 32) throw pairError('pair_token_invalid');
  return createHash('sha256').update('st-mq paired transport\0').update(token).digest();
}

// Native idle timers cannot run while this event loop is delayed. Retire an
// expired free socket before admission too: a separate peer may already have
// closed it while its FIN is still waiting in our event queue. Reusing that
// socket can lose the first request; retrying it could repeat a physical action.
const scopedAgent = Base => class extends Base {
  idleDeadlines = new WeakMap();
  keepSocketAlive(socket) {
    if (!super.keepSocketAlive(socket)) return false;
    if (!(socket.timeout > 0)) return false;
    this.idleDeadlines.set(socket, performance.now() + socket.timeout);
    return true;
  }
  addRequest(request, options) {
    const now = performance.now();
    for (const socket of Object.values(this.freeSockets).flat())
      if (!(this.idleDeadlines.get(socket) > now)) socket.destroy();
    return super.addRequest(request, options);
  }
  reuseSocket(socket, request) {
    this.idleDeadlines.delete(socket);
    return super.reuseSocket(socket, request);
  }
};
const ScopedHttpAgent = scopedAgent(HttpAgent), ScopedHttpsAgent = scopedAgent(HttpsAgent);

export function sealEnvelope(value, key, context = CONTEXT) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(context));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return JSON.stringify({ version: 2, nonce: nonce.toString('base64'),
    data: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('base64') });
}

export function openEnvelope(raw, key, context = CONTEXT) {
  try {
    const value = JSON.parse(raw);
    if (value.version !== 2 || ![value.nonce, value.data, value.tag].every(part => typeof part === 'string')) throw Error();
    const nonce = Buffer.from(value.nonce, 'base64'), tag = Buffer.from(value.tag, 'base64');
    if (nonce.length !== 12 || tag.length !== 16) throw Error();
    const cipher = createDecipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from(context));
    cipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([cipher.update(Buffer.from(value.data, 'base64')), cipher.final()]).toString('utf8'));
  } catch { throw pairError('peer_authentication_failed'); }
}

async function readBounded(stream) {
  const chunks = [];
  let length = 0;
  for await (const part of stream) {
    const chunk = Buffer.from(part);
    length += chunk.length;
    if (length > MAX_BODY) throw pairError('peer_message_too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Long verification requests use the explicit operation deadline. Native fetch
 * has an independent five-minute response timeout that cannot be set here. */
function requestPeer(url, { method, body, headers, signal }, agents) {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:';
    const request = (secure ? httpsRequest : httpRequest)(url, {
      method, headers: { ...headers, 'Content-Length': Buffer.byteLength(body) }, signal,
      agent: secure ? agents.https : agents.http,
    }, response => resolve({
      ok: response.statusCode >= 200 && response.statusCode < 300,
      status: response.statusCode, body: response,
      dispose: () => { if (!response.readableEnded) response.destroy(); },
    }));
    // Reused sockets must not inherit any idle timeout from their agent. The
    // combined lifetime/operation AbortSignal owns cancellation throughout I/O.
    request.on('socket', socket => socket.setTimeout(0));
    request.once('error', reject);
    request.end(body);
  });
}

const PUBLIC_ERRORS = new Set(['peer_unavailable', 'peer_authentication_failed', 'peer_clock_mismatch', 'peer_message_too_large',
  'handover_shutdown_failed', 'action_interrupted',
  'peer_protocol_failed', 'peer_replay', 'peer_busy', 'not_master', 'protected_history', 'invalid_claim',
  'invalid_action', 'snapshot_unavailable', 'snapshot_failed', 'storage_failed', 'verification_failed', 'integrity_failed',
  'lineage_mismatch', 'authority_changed', 'recovery_required', 'invalid_transition', 'transfer_incomplete',
  'invalid_pair_state', 'confirmation_required', 'invalid_request_id', 'recovery_unavailable', 'snapshot_expired',
  'vip_failed', 'vip_helper_unavailable', 'vip_helper_permission', 'vip_policy_invalid', 'vip_policy_mismatch',
  'vip_interface_missing', 'vip_command_failed', 'vip_announce_failed', 'vip_release_failed',
  'mqtt_local_required', 'mqtt_resolution_failed', 'mqtt_frontend_unavailable', 'mqtt_upstream_unavailable',
  'runtime_failed', 'database_schema_mismatch', 'database_schema_invalid',
  'database_algorithm_mismatch', 'database_state_incompatible', 'database_integrity_failed',
  'database_journal_invalid', 'journal_history_expired', 'journal_checkpoint_mismatch', 'journal_hash_mismatch',
  'journal_transaction_too_large', 'journal_peer_conflict', 'journal_peer_invalid', 'journal_peer_unregistered', 'journal_peer_pending', 'journal_peer_format_incompatible', 'full_verification_checkpoint_mismatch', 'full_verification_content_mismatch',
  'ocpp_handover_not_ready', 'mqtt_handover_not_ready', 'mqtt_source_context_invalid', 'mqtt_source_contract_mismatch', 'stopped', 'timed_out',
  ...RECOVERY_ERROR_CODES]);
export function publicPairError(error) {
  const code = databaseErrorDetails(error)?.code ?? (storageFailure(error) ? 'storage_failed' : error?.code);
  return PUBLIC_ERRORS.has(code) ? code : 'peer_protocol_failed';
}

/** The LAN transport never sends the pairing secret or household data in plaintext. */
export class PairPeer {
  constructor({ token, pairId, peerUrl, listenHost = '0.0.0.0', port = 8091, timeoutMs = 10000,
    clock = Date.now, fetchImpl, handler, reportHandlerFailure = () => {} }) {
    this.key = keyFor(token);
    this.pairId = pairId;
    this.peerUrl = peerUrl;
    this.listenHost = listenHost;
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.clock = clock;
    // A finite idle budget lets the native agents apply shorter server
    // keep-alive hints. Active sockets use the operation deadline above.
    this.agents = fetchImpl ? null : {
      http: new ScopedHttpAgent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 2, timeout: timeoutMs }),
      https: new ScopedHttpsAgent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 2, timeout: timeoutMs }),
    };
    this.fetchImpl = fetchImpl ?? ((url, options) => requestPeer(url, options, this.agents));
    this.handler = handler;
    this.reportHandlerFailure = reportHandlerFailure;
    this.nonces = new Map();
    this.closed = false;
    this.abort = new AbortController();
    this.activeRequests = 0;
    this.inflight = new Set();
    this.lastNonceSweep = 0;
  }

  async start() {
    this.server = createServer((req, res) => {
      if (this.activeRequests >= 8) { req.resume(); res.writeHead(503); res.end(); return; }
      this.activeRequests++;
      const task = this.serve(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }).finally(() => { this.activeRequests--; this.inflight.delete(task); });
      this.inflight.add(task);
    });
    this.server.requestTimeout = 15000;
    this.server.headersTimeout = 10000;
    this.server.maxHeadersCount = 32;
    this.server.maxConnections = 16;
    this.server.maxRequestsPerSocket = 1000;
    await new Promise((accept, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.listenHost, () => { this.server.off('error', reject); accept(); });
    });
    this.server.on('error', () => {});
    return this.server.address();
  }

  async serve(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (this.closed || req.method !== 'POST' || req.url !== ROUTE) { res.writeHead(404); res.end(); return; }
    let request;
    try {
      if (Number(req.headers['content-length']) > MAX_BODY) throw pairError('peer_message_too_large');
      request = openEnvelope(await readBounded(req), this.key);
      if (request.pairId !== this.pairId || typeof request.id !== 'string' || request.id.length > 80 ||
          typeof request.operation !== 'string' || !Number.isSafeInteger(request.at)) throw pairError('peer_authentication_failed');
      const now = this.clock();
      if (Math.abs(now - request.at) > WINDOW) {
        // The sender holds the pairing key, but this may be a replay. Do nothing
        // except tell that request's owner the time expected here.
        this.reply(res, request.id, { ok: false, error: 'peer_clock_mismatch', at: now });
        return;
      }
      if (now - this.lastNonceSweep >= 1000 || now < this.lastNonceSweep) {
        for (const [id, expires] of this.nonces) if (expires <= now) this.nonces.delete(id);
        this.lastNonceSweep = now;
      }
      // Bound memory without throttling a large LAN catchup after a few thousand
      // chunks. Cleanup runs once per second rather than scanning per chunk.
      if (this.nonces.has(request.id) || this.nonces.size >= 65536) throw pairError('peer_replay');
      this.nonces.set(request.id, now + WINDOW * 2);
    } catch { res.writeHead(401); res.end(); return; }
    let reply;
    try { reply = { ok: true, value: await this.handler(request.operation, request.body ?? {}) }; }
    catch (error) {
      reply = { ok: false, error: publicPairError(error) };
      if (['peer_protocol_failed', 'storage_failed'].includes(reply.error) && error?.code !== reply.error) {
        try { void Promise.resolve(this.reportHandlerFailure(error, request.operation)).catch(() => {}); }
        catch { /* Diagnostics cannot replace the bounded public error reply. */ }
      }
    }
    this.reply(res, request.id, reply);
  }

  reply(res, id, reply) {
    if (res.destroyed) return;
    const body = sealEnvelope({ id, pairId: this.pairId, ...reply }, this.key, `${CONTEXT}:response:${id}`);
    if (Buffer.byteLength(body) > MAX_BODY) { res.writeHead(500); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  }

  /** A computer can start with a wrong clock after a power cut, before network
   * time is available. Roles must still be agreed then, so only a status request
   * repeats itself in the peer's time. Transfers and handover keep requiring
   * matching clocks. */
  async request(operation, body = {}, options = {}) {
    try { return await this.send(operation, body, options); }
    catch (error) {
      if (operation !== 'status' || error?.code !== 'peer_clock_mismatch' || !Number.isSafeInteger(error.peerAt)) throw error;
      return this.send(operation, body, { ...options, at: error.peerAt });
    }
  }

  async send(operation, body, { signal, timeoutMs = this.timeoutMs, at = this.clock() }) {
    if (this.closed) throw pairError('stopped');
    const id = randomUUID();
    const request = sealEnvelope({ id, pairId: this.pairId, at, operation, body }, this.key);
    if (Buffer.byteLength(request) > MAX_BODY) throw pairError('peer_message_too_large');
    const signals = [this.abort.signal, AbortSignal.timeout(timeoutMs)];
    if (signal) signals.push(signal);
    const cancellation = AbortSignal.any(signals);
    let replied = false, response, peerAt;
    try {
      const url = new URL(ROUTE, this.peerUrl);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw pairError('peer_protocol_failed');
      response = await this.fetchImpl(url, { method: 'POST', body: request,
        headers: { 'Content-Type': 'application/json' }, redirect: 'manual', signal: cancellation });
      replied = true;
      // A replying HTTP service is reachable even when it refuses the request.
      // Startup authority must not mistake refusal or redirects for an offline
      // slave and activate a second controller. Never follow redirect targets.
      if (!response.ok) throw pairError(response.status === 401 ? 'peer_authentication_failed'
        : response.status === 503 ? 'peer_busy' : 'peer_protocol_failed');
      const result = openEnvelope(await readBounded(response.body), this.key, `${CONTEXT}:response:${id}`);
      if (result.id !== id || result.pairId !== this.pairId) throw pairError('peer_authentication_failed');
      if (result.error === 'peer_clock_mismatch') peerAt = result.at;
      if (!result.ok) throw pairError(PUBLIC_ERRORS.has(result.error) ? result.error : 'peer_protocol_failed');
      return result.value;
    } catch (error) {
      const reason = cancellation.aborted ? cancellation.reason : error;
      throw Object.assign(pairError(PUBLIC_ERRORS.has(reason?.code) ? reason.code : replied ? 'peer_protocol_failed' : 'peer_unavailable'),
        peerAt === undefined ? {} : { peerAt });
    }
    finally { response?.dispose?.(); }
  }

  async close() {
    this.closed = true;
    this.abort.abort(pairError('stopped'));
    this.agents?.http.destroy();
    this.agents?.https.destroy();
    if (this.server?.listening) {
      const done = new Promise(resolve => this.server.close(resolve));
      this.server.closeAllConnections();
      await done;
    }
    await Promise.allSettled([...this.inflight]);
  }
}
