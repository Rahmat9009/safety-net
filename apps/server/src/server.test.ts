import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { writeShiftBundle, type ShiftMode } from '@safety-net/reports';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bundlePath, createReadOnlyServer, startReadOnlyServer } from './index.js';

let root: string;
const servers: Array<Awaited<ReturnType<typeof startReadOnlyServer>>> = [];
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'safety-net-server-')); });
afterEach(async () => {
  try { await Promise.all(servers.splice(0).map(server => server.close())); }
  finally { await rm(root, { recursive: true, force: true }); }
});
const hostile = '<script>alert(1)</script> <img src=x onerror="alert(2)">';
const digest = (content: string) => createHash('sha256').update(content).digest('hex');
const ts = '2026-12-21T00:00:00Z';
async function seed(mode: ShiftMode, directoryMode = mode, shiftId = `shift-${mode}`, empty = false) {
  const identity = { shiftId, mode };
  const caseId = `${mode}-held`;
  const outputDir = bundlePath(root, directoryMode, shiftId);
  return { outputDir, ...await writeShiftBundle({ outputDir, shift: { ...identity, targetRepo: 'fixture/repo', targetRevision: 'exact-revision',
    startedAtUtc: ts, endedAtUtc: ts, budget: { totalLocalRequests: 4, verifiedFreeRequests: 0, paidSpendUsdCents: 0 } },
  cases: empty ? [] : [{ ...identity, caseId, reason: hostile, outcome: 'HELD', eligible: true, investigated: true },
    { ...identity, caseId: `${mode}-failed`, reason: 'Failed check', outcome: 'INFRA_FAILED', eligible: true, investigated: true },
    { ...identity, caseId: `${mode}-stale`, reason: 'Old revision', outcome: 'STALE', eligible: true, investigated: true }],
  events: empty ? [] : [1, 5, 9].map(sequence => ({ ...identity, sequence, ts, caseId, kind: 'CASE_STATUS', summary: hostile })) }) };
}
async function start(shiftId?: string) {
  const server = await startReadOnlyServer({ stateDir: root, port: 0, ...(shiftId === undefined ? {} : { shiftId }) });
  servers.push(server);
  return server.url;
}
async function json(base: string, path: string) {
  const response = await fetch(base + path);
  expect(response.status).toBe(200);
  return response.json();
}
function raw(base: string, path: string, method = 'GET', host?: string) {
  return new Promise<{ status: number | undefined; allow: string | undefined; body: string }>((done, reject) => {
    const req = request(base, { path, method, ...(host ? { headers: { Host: host } } : {}) }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (part: string) => { body += part; });
      res.once('end', () => done({ status: res.statusCode, allow: res.headers.allow, body }));
      res.once('error', reject);
    });
    req.once('error', reject);
    req.end();
  });
}

describe('D10: read-only state and public artifacts', () => {
  it('allows only exact loopback configurations and refuses nonlocal Host headers', async () => {
    for (const host of ['0.0.0.0', '::', '192.168.0.4', '127.0.0.2', 'localhost', 'example.invalid']) {
      expect(() => createReadOnlyServer({ stateDir: root, host })).toThrow('LOOPBACK_REQUIRED');
    }
    expect(() => createReadOnlyServer({ stateDir: root, host: '::1', port: 0 })).not.toThrow();
    const url = await start();
    expect(new URL(url).hostname).toBe('127.0.0.1');
    expect((await raw(url, '/', 'GET', 'example.invalid')).status).toBe(400);
  });

  it('rejects mutating verbs and gives HEAD the same headers with no body', async () => {
    const base = await start();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE']) {
      expect(await raw(base, '/api/v1/shifts', method)).toMatchObject({ status: 405, allow: 'GET, HEAD' });
    }
    const get = await fetch(`${base}/api/v1/shifts`);
    const head = await fetch(`${base}/api/v1/shifts`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe(get.headers.get('content-length'));
    expect(await head.text()).toBe('');
    expect(await get.json()).toEqual({ shifts: [], total: 0 });
  });

  it('serves exact sealed totals, outcomes and artifacts by digest, not by disk path', async () => {
    const local = await seed('local');
    await seed('drill', 'drill', 'empty', true);
    const base = await start();
    const info = await json(base, '/api/v1/shifts/shift-local');
    expect(info).toMatchObject({ manifest: local.manifest, summary: local.summary });
    expect(await json(base, '/api/v1/shifts/empty/cases')).toEqual({ cases: [], total: 0 });
    expect(await json(base, '/api/v1/shifts?limit=1&offset=1')).toMatchObject({ total: 2, shifts: [{ manifest: local.manifest }] });
    const list = await json(base, '/api/v1/shifts/shift-local/cases');
    expect(list.total).toBe(3);
    expect(list.cases.map((item: { outcome: string }) => item.outcome)).toEqual(['INFRA_FAILED', 'HELD', 'STALE']);
    expect(await json(base, '/api/v1/cases/local-held')).toEqual({ case: list.cases[1], replay: 'stored evidence' });
    const artifact = info.artifacts.find((item: { path: string }) => item.path === 'cases/local-held/outcome.json');
    const publicBytes = await readFile(join(local.outputDir, artifact.path), 'utf8');
    expect(artifact.digest).toBe(digest(publicBytes));
    const returned = await fetch(`${base}/api/v1/artifacts/${artifact.digest}`);
    expect(returned.headers.get('content-disposition')).toBe('attachment');
    expect(await returned.text()).toBe(publicBytes);
    const privateInput = 'sealed private comparison';
    await writeFile(join(root, 'private.json'), privateInput);
    expect((await raw(base, `/api/v1/artifacts/${digest(privateInput)}`)).status).toBe(404);
    for (const path of ['%2e%2e%2fprivate.json', '../private.json', 'abc', 'a'.repeat(65)]) {
      expect((await raw(base, `/api/v1/artifacts/${path}`)).status).toBe(400);
    }
    await writeFile(join(local.outputDir, 'cases/local-held/outcome.json'), '{}');
    expect((await raw(base, `/api/v1/artifacts/${artifact.digest}`)).status).toBe(409);
  });
});

describe('D11: isolated polling and inert offline dashboard', () => {
  it('paginates a strictly increasing timeline by cursor and never merges modes', async () => {
    await seed('local');
    await seed('drill');
    await seed('live');
    const base = await start();
    expect(await json(base, '/api/v1/shifts/shift-local/events?limit=1')).toMatchObject({ mode: 'local', nextAfter: 1 });
    const { events } = await json(base, '/api/v1/shifts/shift-local/events?after=1');
    expect(events.map((event: { sequence: number }) => event.sequence)).toEqual([5, 9]);
    expect(events.every((event: { shiftId: string; mode: string }) => event.mode === 'local' && event.shiftId === 'shift-local')).toBe(true);
    expect(await json(base, '/api/v1/shifts/shift-local/events?after=9')).toMatchObject({ events: [], nextAfter: 9 });
    for (const query of ['after=-1', 'after=1&after=5', 'after=1.5', 'limit=101', 'mode=live']) {
      expect((await raw(base, `/api/v1/shifts/shift-local/events?${query}`)).status).toBe(400);
    }
    await seed('drill', 'live', 'misfiled');
    expect((await raw(base, '/api/v1/shifts/misfiled/events')).status).toBe(409);
    await seed('drill', 'drill', 'shift-local');
    expect((await raw(base, '/api/v1/shifts/shift-local/events')).status).toBe(409);
    const scoped = await start('shift-live');
    expect((await raw(scoped, '/api/v1/shifts/shift-drill/events')).status).toBe(404);
  });

  it('refuses a synthetic heartbeat even if the bundle inventory was updated to match', async () => {
    const { outputDir } = await seed('drill');
    const base = await start();
    const events = join(outputDir, 'events.jsonl');
    const log = (await readFile(events, 'utf8')).replace('CASE_STATUS', 'IDLE_HEARTBEAT');
    expect(log).toContain('IDLE_HEARTBEAT');
    await writeFile(events, log);
    const seal = join(outputDir, 'checksums.sha256');
    await writeFile(seal, (await readFile(seal, 'utf8')).replace(/^[a-f0-9]{64}(?= {2}events\.jsonl$)/mu, digest(log)));
    expect((await raw(base, '/api/v1/shifts/shift-drill/events')).status).toBe(409);
  });

  it('executes the served dashboard against its own API using text nodes for hostile data', async () => {
    await seed('local');
    const base = await start();
    const page = await fetch(`${base}/`);
    const html = await page.text();
    expect(html).not.toMatch(/(?:https?:)?\/\//iu);
    expect(html).toContain('href="#evidence"');
    expect(html).toContain('role="status"');
    expect(page.headers.get('content-security-policy')).toContain("connect-src 'self'");
    const css = await (await fetch(`${base}/dashboard.css`)).text();
    for (const required of ['max-width:768px', 'overflow-wrap:anywhere', ':focus-visible', 'prefers-reduced-motion:reduce']) {
      expect(css).toContain(required);
    }
    class Element {
      textContent = '';
      value = '';
      href = '';
      className = '';
      children: Element[] = [];
      append(...nodes: Element[]) { this.children.push(...nodes); }
      replaceChildren() { this.children = []; }
      addEventListener() { /* The initial selection and timer are driven below. */ }
      set innerHTML(_value: string) { throw new Error('INTERPRETED_HOSTILE_TEXT'); }
    }
    const elements = new Map(['shift', 'summary', 'cases', 'events', 'artifacts', 'status'].map(id => [id, new Element()]));
    const urls: string[] = [];
    let poll: (() => Promise<void>) | undefined;
    const script = await (await fetch(`${base}/dashboard.js`)).text();
    runInNewContext(script, { document: { getElementById: (id: string) => elements.get(id), createElement: () => new Element() },
      setInterval: (handler: () => Promise<void>) => { poll = handler; }, fetch: (path: string) => {
        expect(path.startsWith('/api/v1/')).toBe(true);
        urls.push(path);
        return fetch(base + path);
      } });
    await vi.waitFor(() => expect(elements.get('status')?.textContent).toBe('local · verified stored evidence'));
    expect(elements.get('cases')?.children[1]?.children[3]?.textContent).toBe(hostile);
    expect(elements.get('events')?.children[0]?.textContent).toContain(hostile);
    expect(elements.get('events')?.children).toHaveLength(3);
    expect(elements.get('artifacts')?.children[0]?.children[0]?.href).toMatch(/^\/api\/v1\/artifacts\/[a-f0-9]{64}$/u);
    await poll?.();
    expect(urls.at(-1)).toBe('/api/v1/shifts/shift-local/events?after=9');
    expect(elements.get('events')?.children).toHaveLength(3);
  });
});
