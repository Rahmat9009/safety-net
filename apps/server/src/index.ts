import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { ShiftMode } from '@safety-net/reports';
import { CatalogError, createBundleCatalog, isPublicId, type SealedShift } from './catalog.js';
import { dashboardCss, dashboardHtml, dashboardJs } from './dashboard.js';

export { bundlePath, CatalogError, createBundleCatalog, isPublicId, shiftModes } from './catalog.js';
export type { SealedShift } from './catalog.js';

export interface ReadOnlyServerOptions { stateDir: string; host?: string; port?: number; shiftId?: string; mode?: ShiftMode }
class RequestError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}
const apiVersion = ['api', 'v1'];
const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'" };

function send(req: IncomingMessage, res: ServerResponse, status: number, content: string,
  type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(status, { ...headers, ...extra, 'Content-Type': type, 'Content-Length': Buffer.byteLength(content) });
  res.end(req.method === 'HEAD' ? undefined : content);
}

function rawTarget(raw: string) {
  const separator = raw.indexOf('?');
  const path = separator < 0 ? raw : raw.slice(0, separator);
  if (raw.length > 2048 || !path.startsWith('/') || /[%\\#\s]/u.test(path) || path.includes('//') ||
      path.split('/').some(part => part === '.' || part === '..')) throw new RequestError(400, 'INVALID_PATH');
  return { path, query: new URLSearchParams(separator < 0 ? '' : raw.slice(separator + 1)) };
}

function options(query: URLSearchParams, allowed: readonly string[] = []) {
  for (const [name] of query) {
    if (!allowed.includes(name) || query.getAll(name).length !== 1) throw new RequestError(400, 'INVALID_QUERY');
  }
  const number = (name: string, fallback: number, min: number, max: number) => {
    const value = query.get(name);
    if (value === null) return fallback;
    const parsed = Number(value);
    if (!/^\d+$/u.test(value) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new RequestError(400, 'INVALID_QUERY');
    return parsed;
  };
  return { offset: number('offset', 0, 0, Number.MAX_SAFE_INTEGER), limit: number('limit', 100, 1, 100),
    after: number('after', -1, 0, Number.MAX_SAFE_INTEGER) };
}

function requireId(id: string) {
  if (!isPublicId(id)) throw new RequestError(400, 'INVALID_ID');
  return id;
}

const withArtifacts = ({ manifest, summary, artifacts }: SealedShift) => ({ manifest, summary,
  artifacts: artifacts.map(({ path, digest }) => ({ path, digest })) });

async function route(catalog: ReturnType<typeof createBundleCatalog>, req: IncomingMessage, res: ServerResponse) {
  const json = (payload: unknown) => send(req, res, 200, JSON.stringify(payload));
  const { path, query } = rawTarget(req.url ?? '');
  if (path === '/' || path === '/dashboard.js' || path === '/dashboard.css') {
    options(query);
    if (path === '/') return send(req, res, 200, dashboardHtml, 'text/html; charset=utf-8');
    if (path === '/dashboard.js') return send(req, res, 200, dashboardJs, 'text/javascript; charset=utf-8');
    return send(req, res, 200, dashboardCss, 'text/css; charset=utf-8');
  }
  const [api, version, resource, id, sub, ...rest] = path.slice(1).split('/');
  if (api !== apiVersion[0] || version !== apiVersion[1] || rest.length) throw new RequestError(404, 'NOT_FOUND');
  if (resource === 'shifts') {
    if (id === undefined) {
      const { offset, limit } = options(query, ['offset', 'limit']);
      return json(await catalog.list(offset, limit));
    }
    requireId(id);
    if (sub === undefined) { options(query); return json(withArtifacts(await catalog.byShift(id))); }
    if (sub === 'cases') {
      const { offset, limit } = options(query, ['offset', 'limit']);
      const { cases } = await catalog.byShift(id);
      return json({ cases: cases.slice(offset, offset + limit), total: cases.length });
    }
    if (sub === 'events') {
      const { after, limit } = options(query, ['after', 'limit']);
      const { events, manifest } = await catalog.byShift(id);
      const page = events.filter(event => event.sequence > after).slice(0, limit);
      return json({ shiftId: id, mode: manifest.mode, events: page, nextAfter: page.at(-1)?.sequence ?? (after < 0 ? null : after) });
    }
  }
  if (resource === 'cases' && id !== undefined && sub === undefined) {
    options(query);
    return json({ case: await catalog.byCase(requireId(id)), replay: 'stored evidence' });
  }
  if (resource === 'artifacts' && id !== undefined && sub === undefined) {
    options(query);
    if (!/^[a-fA-F0-9]{64}$/u.test(id)) throw new RequestError(400, 'INVALID_DIGEST');
    const artifact = await catalog.artifact(id.toLowerCase());
    return send(req, res, 200, artifact.content, 'application/octet-stream', { 'Content-Disposition': 'attachment' });
  }
  throw new RequestError(404, 'NOT_FOUND');
}

function handleError(error: unknown, req: IncomingMessage, res: ServerResponse) {
  if (error instanceof RequestError) return send(req, res, error.status, JSON.stringify({ error: error.code }));
  if (error instanceof CatalogError) return send(req, res, error.code === 'NOT_FOUND' ? 404 : 409, JSON.stringify({ error: error.code }));
  return send(req, res, 500, JSON.stringify({ error: 'READ_FAILED' }));
}

export function createReadOnlyServer({ stateDir, host = '127.0.0.1', port = 4317, shiftId, mode }: ReadOnlyServerOptions) {
  if (host !== '127.0.0.1' && host !== '::1') throw new RequestError(400, 'LOOPBACK_REQUIRED');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RequestError(400, 'INVALID_PORT');
  const catalog = createBundleCatalog(stateDir, shiftId, mode);
  const allowedHost = /^(?:127\.0\.0\.1|\[::1\]|localhost)(?::\d{1,5})?$/iu;
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      send(req, res, 405, JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }), undefined, { Allow: 'GET, HEAD' });
      return;
    }
    if (!allowedHost.test(req.headers.host ?? '')) { handleError(new RequestError(400, 'INVALID_HOST'), req, res); return; }
    void route(catalog, req, res).catch((error: unknown) => handleError(error, req, res));
  });
  server.on('connect', (_req, socket) => socket.end('HTTP/1.1 405 Method Not Allowed\r\nAllow: GET, HEAD\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
  return { start: () => new Promise<{ url: string; close(): Promise<void> }>((done, reject) => {
    server.once('error', reject);
    server.listen({ host, port, ipv6Only: host === '::1' }, () => {
      server.removeListener('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') { server.close(); reject(new Error('INVALID_SERVER_ADDRESS')); return; }
      done({ url: `http://${host === '::1' ? '[::1]' : host}:${address.port}`,
        close: () => new Promise<void>((closed, failed) => server.close(error => error ? failed(error) : closed())) });
    });
  }) };
}

export const startReadOnlyServer = (options: ReadOnlyServerOptions) => createReadOnlyServer(options).start();
