import { randomUUID } from 'node:crypto';
import { createServer, request, type ClientRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { validateOllamaModel, validateOllamaTarget, validWorkerTimeout } from '@safety-net/workers';
import { BudgetExhaustedError, TIRION_METADATA_LIMIT, TIRION_REQUEST_LIMIT,
  type ModelBudgetStore, type ReservationSettlement, type TirionSessionReservation } from './budget-store.js';

export { TIRION_METADATA_LIMIT, TIRION_REQUEST_LIMIT } from './budget-store.js';
const defaultTarget = 'http://127.0.0.1:11434';
const maxBytes = 8 * 1024 * 1024;

export interface BudgetedOllamaProxyOptions extends TirionSessionReservation {
  readonly budgetStore: ModelBudgetStore;
  readonly upstreamUrl?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly maxRequests?: number;
  readonly maxMetadataRequests?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

interface RequestCounts {
  reserved: number;
  succeeded: number;
  /** All reserved requests that did not complete successfully, including uncertain outcomes. */
  failed: number;
  denied: number;
}

export interface OllamaProxyStats extends RequestCounts {
  metadataReserved: number;
  metadataSucceeded: number;
  metadataFailed: number;
  metadataDenied: number;
}

export function ollamaOrigin(target = defaultTarget): URL {
  const url = validateOllamaTarget(target);
  if (url.port === '0') throw new Error('UNSAFE_OLLAMA_TARGET');
  return url;
}

function reply(res: ServerResponse, status: number, error: string): void {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify({ error }));
}

function requestBody(bytes: Buffer, pinnedModel?: string): Buffer | undefined {
  try {
    const body: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!body || typeof body !== 'object' || Array.isArray(body) || !('model' in body) || typeof body.model !== 'string' ||
        (pinnedModel !== undefined && body.model !== pinnedModel) ||
        Object.keys(body).some(key => /^name$/i.test(key) || (key !== 'model' && /^model$/i.test(key)))) return undefined;
    validateOllamaModel(body.model);
    return Buffer.from(JSON.stringify(body));
  } catch { return undefined; }
}

/** A single writer's budget boundary. The caller must reserve its session before opening the listener. */
export async function createBudgetedOllamaProxy(options: BudgetedOllamaProxyOptions) {
  const { budgetStore, shiftId, caseId, role, sessionKey, upstreamUrl, provider = 'ollama', model,
    maxRequests = TIRION_REQUEST_LIMIT, maxMetadataRequests = TIRION_METADATA_LIMIT, timeoutMs = 600_000, signal } = options;
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('WORKER_ABORTED');
  const target = ollamaOrigin(upstreamUrl);
  if (model !== undefined) validateOllamaModel(model);
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 0 || maxRequests > TIRION_REQUEST_LIMIT ||
      !Number.isSafeInteger(maxMetadataRequests) || maxMetadataRequests < 0 || maxMetadataRequests > TIRION_METADATA_LIMIT ||
      !validWorkerTimeout(timeoutMs)) throw new Error('INVALID_OLLAMA_PROXY_OPTIONS');

  const inferenceCounts: RequestCounts = { reserved: 0, succeeded: 0, failed: 0, denied: 0 };
  const metadataCounts: RequestCounts = { ...inferenceCounts };
  const pending = new Set<() => void>();
  let settlementError: unknown;
  let closing: Promise<void> | undefined;

  function handle(req: IncomingMessage, res: ServerResponse): void {
    const path = req.url;
    const get = req.method === 'GET' && path === '/api/ps';
    const post = req.method === 'POST' && (path === '/api/show' || path === '/api/chat');
    if (!get && !post) { reply(res, 403, 'OLLAMA_ROUTE_DENIED'); return; }
    const metadata = path !== '/api/chat';
    const counts = metadata ? metadataCounts : inferenceCounts;
    let outgoing: ClientRequest | undefined;
    let incoming: IncomingMessage | undefined;
    let reservationId: string | undefined;
    let done = false;
    const started = performance.now();
    const stop = () => abort(503, 'OLLAMA_PROXY_CLOSED');
    const timer = setTimeout(() => abort(504, 'OLLAMA_REQUEST_TIMEOUT'), timeoutMs);
    pending.add(stop);

    function finish(status: ReservationSettlement['status']): boolean {
      if (done) return false;
      done = true;
      clearTimeout(timer);
      pending.delete(stop);
      if (reservationId !== undefined) {
        try { budgetStore.settleReservation(reservationId, { status, durationMs: Math.round(performance.now() - started) }); }
        catch (error) { counts.failed++; settlementError ??= error; return false; }
        if (status === 'succeeded') counts.succeeded++;
        else counts.failed++;
      }
      return true;
    }
    function abort(code: number, reason: string): void {
      if (done) return;
      const settled = finish('uncertain');
      outgoing?.destroy();
      incoming?.destroy();
      reply(res, settled ? code : 503, settled ? reason : 'OLLAMA_BUDGET_UNAVAILABLE');
    }
    function deny(): void {
      counts.denied++;
      abort(429, 'MODEL_BUDGET_EXHAUSTED');
    }

    res.once('close', () => abort(502, 'OLLAMA_CLIENT_DISCONNECTED'));
    req.once('error', () => abort(400, 'OLLAMA_BAD_REQUEST'));
    const chunks: Buffer[] = [];
    let received = 0;
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      received += chunk.length;
      if (received > maxBytes || (get && received > 0)) abort(413, 'OLLAMA_REQUEST_TOO_LARGE');
      else chunks.push(chunk);
    });
    req.once('end', () => {
      if (done) return;
      const body = post ? requestBody(Buffer.concat(chunks, received), model) : Buffer.alloc(0);
      if (!body) { abort(403, 'OLLAMA_MODEL_DENIED'); return; }
      if (body.length > maxBytes) { abort(413, 'OLLAMA_REQUEST_TOO_LARGE'); return; }
      if (closing || signal?.aborted || settlementError !== undefined) { abort(503, 'OLLAMA_BUDGET_UNAVAILABLE'); return; }
      if (!metadata && counts.reserved >= maxRequests) { deny(); return; }
      const key = randomUUID();
      const reservation = { shiftId, caseId, role, sessionKey, provider, reservationId: key };
      try {
        const reserved = metadata ? budgetStore.reserveTirionMetadataRequest(reservation, maxMetadataRequests)
          : budgetStore.reserveTirionRequest(reservation);
        if (!reserved) {
          abort(503, 'OLLAMA_BUDGET_UNAVAILABLE'); return;
        }
      } catch (error) {
        if (error instanceof BudgetExhaustedError) deny();
        else abort(503, 'OLLAMA_BUDGET_UNAVAILABLE');
        return;
      }
      reservationId = key;
      counts.reserved++;
      try {
        outgoing = request(new URL(path, target), { method: req.method, agent: false,
          headers: post ? { 'content-type': 'application/json', 'content-length': body.length } : {} }, upstream => {
          incoming = upstream;
          const status = upstream.statusCode ?? 502;
          res.statusCode = status;
          const contentType = upstream.headers['content-type'];
          if (contentType) res.setHeader('content-type', contentType);
          let bytes = 0;
          upstream.on('error', () => abort(502, 'OLLAMA_UPSTREAM_ABORTED'));
          upstream.once('aborted', () => abort(502, 'OLLAMA_UPSTREAM_ABORTED'));
          upstream.on('data', (chunk: Buffer) => {
            if (done) return;
            bytes += chunk.length;
            if (bytes > maxBytes) abort(502, 'OLLAMA_RESPONSE_TOO_LARGE');
            else if (!res.write(chunk)) upstream.pause();
          });
          res.on('drain', () => upstream.resume());
          upstream.once('end', () => {
            if (finish(status >= 200 && status < 300 ? 'succeeded' : 'failed')) res.end();
            else reply(res, 503, 'OLLAMA_BUDGET_UNAVAILABLE');
          });
        });
        outgoing.on('error', () => abort(502, 'OLLAMA_UPSTREAM_UNAVAILABLE'));
        outgoing.end(body);
      } catch { abort(502, 'OLLAMA_UPSTREAM_UNAVAILABLE'); }
    });
  }

  const server = createServer(handle);
  server.requestTimeout = 0; // The total deadline above includes streaming and client backpressure.
  server.on('connect', (_req, socket) => socket.destroy());
  server.on('upgrade', (_req, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('OLLAMA_PROXY_ADDRESS_UNAVAILABLE');
  const onAbort = () => { for (const stop of pending) stop(); };
  signal?.addEventListener('abort', onAbort, { once: true });
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    stats: (): OllamaProxyStats => ({ ...inferenceCounts, metadataReserved: metadataCounts.reserved,
      metadataSucceeded: metadataCounts.succeeded, metadataFailed: metadataCounts.failed, metadataDenied: metadataCounts.denied }),
    close: () => closing ??= new Promise<void>((resolve, reject) => {
      signal?.removeEventListener('abort', onAbort);
      server.close(error => {
        if (error || settlementError !== undefined) reject(error ?? settlementError);
        else resolve();
      });
      for (const stop of pending) stop();
      server.closeAllConnections();
    }),
  };
}
