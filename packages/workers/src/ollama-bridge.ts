import { chmod } from 'node:fs/promises';
import { createServer, request, type ClientRequest, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';

export interface OllamaBridgeOptions {
  socketPath: string; target: string; model: string;
  maxRequestBytes?: number; maxResponseBytes?: number; timeoutMs?: number;
}

export function validateOllamaTarget(target: string): URL {
  const origin = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?\/?$/.exec(target);
  if (!origin || origin[0] !== target) throw new Error('UNSAFE_OLLAMA_TARGET');
  let url: URL;
  try { url = new URL(target); }
  catch { throw new Error('UNSAFE_OLLAMA_TARGET'); }
  // Do not let DNS or local resolver configuration redirect the approved host.
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return url;
}

export function validateOllamaModel(model: string): string {
  if (model.length === 0 || model.length > 200 || /[^a-z\d_.:-]/i.test(model) || /cloud$/i.test(model) ||
      !/^[a-z\d][a-z\d_.-]*(?::[a-z\d][a-z\d_.-]*)?$/i.test(model)) throw new Error('UNSAFE_OLLAMA_MODEL');
  return model;
}

function approvedBody(bytes: Buffer, model: string) {
  try {
    const body: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (typeof body !== 'object' || body === null || Array.isArray(body) || !Object.hasOwn(body, 'model') ||
        (body as Record<string, unknown>).model !== model || Object.keys(body).some(key => /^name$/i.test(key) ||
          (key !== 'model' && /^model$/i.test(key)))) return undefined;
    // Re-encode so the downstream parser cannot interpret duplicate fields differently.
    return Buffer.from(JSON.stringify(body));
  } catch { return undefined; }
}

export async function startOllamaBridge({ socketPath, target, model, maxRequestBytes = 8 * 1024 * 1024,
  maxResponseBytes = 8 * 1024 * 1024, timeoutMs = 600_000 }: OllamaBridgeOptions) {
  const upstreamTarget = validateOllamaTarget(target);
  validateOllamaModel(model);
  if (!socketPath.startsWith('/') || socketPath.includes('\0') || Buffer.byteLength(socketPath) > 107 ||
      [maxRequestBytes, maxResponseBytes, timeoutMs].some(n => !Number.isSafeInteger(n) || n < 1) || timeoutMs > 2 ** 31 - 1) {
    throw new Error('INVALID_OLLAMA_BRIDGE_OPTIONS');
  }
  const sockets = new Set<Socket>();
  const requests = new Set<ClientRequest>();
  const server = createServer((req, res) => {
    const get = req.method === 'GET' && req.url === '/api/ps';
    const post = req.method === 'POST' && (req.url === '/api/show' || req.url === '/api/chat');
    let upstream: ClientRequest | undefined;
    let response: IncomingMessage | undefined;
    let failed = false;
    function fail(status: number) {
      if (failed) return;
      failed = true;
      upstream?.destroy();
      response?.destroy();
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) res.destroy();
      else res.writeHead(status, { connection: 'close' }).end();
    }
    req.on('error', () => fail(400));
    if (!get && !post) { fail(403); return; }
    const timer = setTimeout(() => fail(504), timeoutMs);
    res.once('close', () => {
      clearTimeout(timer);
      upstream?.destroy();
      response?.destroy();
    });
    const chunks: Buffer[] = [];
    let length = 0;
    req.on('data', (chunk: Buffer) => {
      if (res.writableEnded || res.destroyed) return;
      length += chunk.length;
      if (length > maxRequestBytes) fail(413);
      else if (get && length !== 0) fail(403);
      else chunks.push(chunk);
    });
    req.once('end', () => {
      if (res.writableEnded || res.destroyed) return;
      const body = post ? approvedBody(Buffer.concat(chunks, length), model) : Buffer.alloc(0);
      if (!body) { fail(403); return; }
      if (body.length > maxRequestBytes) { fail(413); return; }
      const outgoing = request(new URL(req.url!, upstreamTarget), {
        method: req.method, agent: false,
        headers: post ? { 'content-type': 'application/json', 'content-length': body.length } : {},
      }, incoming => {
        response = incoming;
        let received = 0;
        const contentType = incoming.headers['content-type'];
        res.statusCode = incoming.statusCode ?? 502;
        if (contentType) res.setHeader('content-type', contentType);
        incoming.on('error', () => fail(502));
        incoming.once('aborted', () => fail(502));
        incoming.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (received > maxResponseBytes) { fail(502); return; }
          if (!res.write(chunk)) incoming.pause();
        });
        res.on('drain', () => incoming.resume());
        incoming.once('end', () => res.end());
      });
      upstream = outgoing;
      requests.add(outgoing);
      outgoing.once('close', () => requests.delete(outgoing));
      outgoing.on('error', () => fail(502));
      outgoing.end(body);
    });
  });
  server.requestTimeout = 0;
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const refuseUpgrade = (_request: IncomingMessage, socket: NodeJS.ReadWriteStream) => {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  };
  server.on('connect', refuseUpgrade).on('upgrade', refuseUpgrade);
  let closing: Promise<void> | undefined;
  const close = () => closing ??= new Promise<void>((resolve, reject) => {
    server.close(error => {
      if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
      else resolve();
    });
    for (const outgoing of requests) outgoing.destroy();
    for (const socket of sockets) socket.destroy();
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => { server.off('error', reject); resolve(); });
    });
    await chmod(socketPath, 0o600);
    return { close };
  } catch (error) { await close(); throw error; }
}
