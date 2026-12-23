import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { evaluateCounterfactualPermission } from '@safety-net/orchestration';
import { projectDashboardBundle, type ShiftMode } from '@safety-net/reports';
import { CatalogError, createBundleCatalog, isPublicId, type SealedShift } from './catalog.js';
import { dashboardCss, dashboardHtml, dashboardJs } from './dashboard.js';
import { readBuiltFavicon, readBuiltWebAsset, readBuiltWebIndex } from './web-assets.js';

export { bundlePath, CatalogError, createBundleCatalog, isPublicId, shiftModes } from './catalog.js';
export type { SealedShift } from './catalog.js';

export interface ReadOnlyServerOptions {
  stateDir: string;
  host?: string;
  port?: number;
  shiftId?: string;
  mode?: ShiftMode;
  webDistDir?: string;
}

class RequestError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

const uiQueryParams = ['shift', 'page', 'case', 'theme', 'queue', 'withhold', 'stale'] as const;
const receiptPattern = /^[a-z0-9-]{1,64}$/u;
const revisionPattern = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;
const caseRevisionPattern = /^[\w@.:/#-]{1,128}$/u;

const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
};

function send(req: IncomingMessage, res: ServerResponse, status: number, content: string | Buffer,
  type = 'application/json; charset=utf-8', extra: Record<string, string> = {}) {
  const length = Buffer.isBuffer(content) ? content.length : Buffer.byteLength(content);
  res.writeHead(status, { ...headers, ...extra, 'Content-Type': type, 'Content-Length': length });
  res.end(req.method === 'HEAD' ? undefined : content);
}

function rawTarget(raw: string) {
  const separator = raw.indexOf('?');
  const path = separator < 0 ? raw : raw.slice(0, separator);
  if (raw.length > 2048 || !path.startsWith('/') || /[%\\#\s]/u.test(path) || path.includes('//') ||
      path.split('/').some(part => part === '.' || part === '..')) throw new RequestError(400, 'INVALID_PATH');
  return { path, query: new URLSearchParams(separator < 0 ? '' : raw.slice(separator + 1)) };
}

function validateQueryKeys(query: URLSearchParams, allowed: readonly string[] = []) {
  for (const [name] of query) {
    if (!allowed.includes(name) || query.getAll(name).length !== 1) throw new RequestError(400, 'INVALID_QUERY');
  }
}

function options(query: URLSearchParams, allowed: readonly string[] = []) {
  validateQueryKeys(query, allowed);
  const number = (name: string, fallback: number, min: number, max: number) => {
    const value = query.get(name);
    if (value === null) return fallback;
    const parsed = Number(value);
    if (!/^\d+$/u.test(value) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new RequestError(400, 'INVALID_QUERY');
    return parsed;
  };
  return {
    offset: number('offset', 0, 0, Number.MAX_SAFE_INTEGER),
    limit: number('limit', 100, 1, 100),
    after: number('after', -1, 0, Number.MAX_SAFE_INTEGER),
  };
}

function optionalQuery(query: URLSearchParams, name: string, pattern: RegExp): string | undefined {
  const value = query.get(name);
  if (value === null) return undefined;
  if (!pattern.test(value)) throw new RequestError(400, 'INVALID_QUERY');
  return value;
}

function requireId(id: string) {
  if (!isPublicId(id)) throw new RequestError(400, 'INVALID_ID');
  return id;
}

function counterfactualOptions(query: URLSearchParams) {
  const withheldReceiptId = optionalQuery(query, 'withhold', receiptPattern);
  const targetRevision = optionalQuery(query, 'targetRevision', revisionPattern);
  const caseRevision = optionalQuery(query, 'caseRevision', caseRevisionPattern);
  return {
    ...(withheldReceiptId === undefined ? {} : { withheldReceiptId }),
    ...(targetRevision === undefined ? {} : { targetRevision }),
    ...(caseRevision === undefined ? {} : { caseRevision }),
  };
}

const withArtifacts = ({ manifest, summary, artifacts }: SealedShift) => ({
  manifest,
  summary,
  artifacts: artifacts.map(item => ({ path: item.path, digest: item.digest })),
});

async function routeShiftApi(catalog: ReturnType<typeof createBundleCatalog>, id: string | undefined, sub: string | undefined,
  query: URLSearchParams) {
  if (id === undefined) {
    const { offset, limit } = options(query, ['offset', 'limit']);
    return catalog.list(offset, limit);
  }
  requireId(id);
  if (sub === undefined) {
    validateQueryKeys(query);
    return withArtifacts(await catalog.byShift(id));
  }
  if (sub === 'dashboard') {
    validateQueryKeys(query, ['case']);
    const selectedCaseId = query.get('case');
    if (selectedCaseId !== null) requireId(selectedCaseId);
    const shift = await catalog.byShift(id);
    const dashboard = projectDashboardBundle(
      { manifest: shift.manifest, summary: shift.summary, events: shift.events, cases: shift.cases },
      selectedCaseId === null ? {} : { selectedCaseId },
    );
    return {
      dashboard,
      manifest: shift.manifest,
      summary: shift.summary,
      cases: shift.cases,
      events: shift.events,
      artifacts: shift.artifacts.map(item => ({ path: item.path, digest: item.digest })),
    };
  }
  if (sub === 'counterfactual') {
    validateQueryKeys(query, ['case', 'withhold', 'targetRevision', 'caseRevision']);
    const selectedCaseId = query.get('case');
    if (selectedCaseId !== null) requireId(selectedCaseId);
    const shift = await catalog.byShift(id);
    const sorted = [...shift.cases].sort((a, b) => a.caseId.localeCompare(b.caseId));
    const entry = selectedCaseId === null
      ? sorted[0]
      : sorted.find(item => item.caseId === selectedCaseId);
    if (selectedCaseId !== null && !entry) throw new CatalogError('NOT_FOUND');
    const replay = evaluateCounterfactualPermission(entry?.permissionDecisionSnapshot, counterfactualOptions(query));
    return {
      shiftId: shift.manifest.shiftId,
      caseId: entry?.caseId ?? null,
      snapshot: entry?.permissionDecisionSnapshot ?? null,
      replay,
    };
  }
  if (sub === 'cases') {
    const { offset, limit } = options(query, ['offset', 'limit']);
    const { cases } = await catalog.byShift(id);
    return { cases: cases.slice(offset, offset + limit), total: cases.length };
  }
  if (sub === 'events') {
    const { after, limit } = options(query, ['after', 'limit']);
    const { events, manifest } = await catalog.byShift(id);
    const page = events.filter(event => event.sequence > after).slice(0, limit);
    return { shiftId: id, mode: manifest.mode, events: page, nextAfter: page.at(-1)?.sequence ?? (after < 0 ? null : after) };
  }
  throw new RequestError(404, 'NOT_FOUND');
}

async function routeCaseApi(catalog: ReturnType<typeof createBundleCatalog>, id: string | undefined, sub: string | undefined,
  query: URLSearchParams) {
  if (id === undefined) throw new RequestError(404, 'NOT_FOUND');
  const safeId = requireId(id);
  if (sub === undefined) {
    validateQueryKeys(query);
    return { case: await catalog.byCase(safeId), replay: 'stored evidence' };
  }
  if (sub === 'counterfactual') {
    validateQueryKeys(query, ['withhold', 'targetRevision', 'caseRevision']);
    const entry = await catalog.byCase(safeId);
    const replay = evaluateCounterfactualPermission(entry.permissionDecisionSnapshot, counterfactualOptions(query));
    return { caseId: entry.caseId, snapshot: entry.permissionDecisionSnapshot ?? null, replay };
  }
  throw new RequestError(404, 'NOT_FOUND');
}

function parseApiSegments(path: string): readonly string[] | undefined {
  const parts = path.slice(1).split('/');
  if (parts[0] !== 'api') return undefined;
  if (parts[1] === 'v1') return parts.slice(2);
  if (parts[1] === 'shifts') return parts.slice(1);
  return undefined;
}

async function routeStatic(path: string, query: URLSearchParams, webDistDir: string | undefined,
  req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  if (path === '/') {
    validateQueryKeys(query, uiQueryParams);
    const built = await readBuiltWebIndex(webDistDir);
    send(req, res, 200, built ?? dashboardHtml, 'text/html; charset=utf-8');
    return true;
  }
  if (path === '/favicon.svg') {
    validateQueryKeys(query);
    const icon = await readBuiltFavicon(webDistDir);
    if (!icon) throw new RequestError(404, 'NOT_FOUND');
    send(req, res, 200, icon, 'image/svg+xml; charset=utf-8');
    return true;
  }
  if (path === '/dashboard.js' || path === '/dashboard.css') {
    validateQueryKeys(query);
    send(req, res, 200, path === '/dashboard.js' ? dashboardJs : dashboardCss,
      path === '/dashboard.js' ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8');
    return true;
  }
  if (path.startsWith('/assets/')) {
    validateQueryKeys(query);
    const segments = path.slice('/assets/'.length).split('/');
    if (segments.length !== 1 || !segments[0]) throw new RequestError(404, 'NOT_FOUND');
    const asset = await readBuiltWebAsset(segments[0], webDistDir);
    if (!asset) throw new RequestError(404, 'NOT_FOUND');
    send(req, res, 200, asset.content, asset.contentType);
    return true;
  }
  return false;
}

async function route(catalog: ReturnType<typeof createBundleCatalog>, webDistDir: string | undefined,
  req: IncomingMessage, res: ServerResponse) {
  const json = (payload: unknown) => send(req, res, 200, JSON.stringify(payload));
  const { path, query } = rawTarget(req.url ?? '');
  if (await routeStatic(path, query, webDistDir, req, res)) return;
  const apiSegments = parseApiSegments(path);
  if (!apiSegments || apiSegments.length > 3) throw new RequestError(404, 'NOT_FOUND');
  const [resource, id, sub] = apiSegments;
  if (resource === 'shifts') return json(await routeShiftApi(catalog, id, sub, query));
  if (resource === 'cases') return json(await routeCaseApi(catalog, id, sub, query));
  if (resource === 'artifacts' && id !== undefined && sub === undefined) {
    validateQueryKeys(query);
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

export function createReadOnlyServer({ stateDir, host = '127.0.0.1', port = 4317, shiftId, mode, webDistDir }: ReadOnlyServerOptions) {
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
    void route(catalog, webDistDir, req, res).catch((error: unknown) => handleError(error, req, res));
  });
  server.on('connect', (_req, socket) => socket.end('HTTP/1.1 405 Method Not Allowed\r\nAllow: GET, HEAD\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
  return {
    start: () => new Promise<{ url: string; close(): Promise<void> }>((done, reject) => {
      server.once('error', reject);
      server.listen({ host, port, ipv6Only: host === '::1' }, () => {
        server.removeListener('error', reject);
        const address = server.address();
        if (!address || typeof address === 'string') { server.close(); reject(new Error('INVALID_SERVER_ADDRESS')); return; }
        done({
          url: `http://${host === '::1' ? '[::1]' : host}:${address.port}`,
          close: () => new Promise<void>((closed, failed) => server.close(error => error ? failed(error) : closed())),
        });
      });
    }),
  };
}

export const startReadOnlyServer = (options: ReadOnlyServerOptions) => createReadOnlyServer(options).start();
