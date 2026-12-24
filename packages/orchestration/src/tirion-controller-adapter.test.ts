import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTirionAttempt, runScopedSourceEdit, runScopedTestEdit, type TirionLoopbackOptions, type WorkerDriver,
  type WorkerInvocation } from '@safety-net/workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BudgetExhaustedError, ModelBudgetStore, type ModelBudgetOptions } from './budget-store.js';
import { DurableToolJournal } from './durable-tool-journal.js';
import { createBudgetedOllamaProxy, createControllerTirionDriver, type ControllerTirionOptions } from './tirion-controller-adapter.js';

let directory: string;
const cleanup: Array<() => Promise<unknown> | void> = [];
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'local-fixture-budgeted-tirion-')); });
afterEach(async () => {
  try { for (const close of cleanup.splice(0).reverse()) await close(); }
  finally { await rm(directory, { recursive: true, force: true }); }
});

const session = { shiftId: 'shift', caseId: 'case', role: 'Net Builder' as const, sessionKey: 'attempt-1' };
const model = 'fixture-local';
const workerExit = { code: 0, stdout: JSON.stringify({ schema_version: 1, exit_code: 0, outcome: { status: 'completed' },
  session_id: 'fixture-session', sandbox_degraded: false, approval_bypass: false, tools: { denials: 0 },
  permissions: { mode: 'fail-on-ask' }, provider: 'ollama', effective_model: model }) };
const oldTest = "import { price } from './source.js';\nimport { test, expect } from 'vitest';\ntest('below', () => expect(price(0)).toBe(0));\n";
const newTest = `${oldTest}test('at boundary', () => expect(price(1)).toBe(1));\n`;
const source = 'export function price(n: number): number { return n; }\n';
const files = { 'source.ts': source, 'source.test.ts': oldTest };

function store(options?: ModelBudgetOptions) {
  const budget = new ModelBudgetStore(join(directory, 'budget.sqlite'), options);
  cleanup.push(() => budget.close());
  return budget;
}

async function upstream(listener: RequestListener) {
  const server = createServer(listener);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  cleanup.push(() => new Promise<void>((resolve, reject) => {
    server.close(error => { if (error) reject(error); else resolve(); });
    server.closeAllConnections();
  }));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture did not bind');
  return `http://127.0.0.1:${address.port}`;
}

async function proxyFor(budgetStore: ModelBudgetStore, upstreamUrl: string, options: { timeoutMs?: number; maxMetadataRequests?: number } = {}) {
  budgetStore.reserveTirionSession(session);
  const proxy = await createBudgetedOllamaProxy({ ...session, budgetStore, upstreamUrl, model, ...options });
  cleanup.push(proxy.close);
  return proxy;
}

function settled(budget: ModelBudgetStore, kind: 'inference' | 'metadata' = 'inference') {
  return budget['db'].prepare(kind === 'inference' ? "SELECT settlement FROM m55_budget_requests WHERE kind = 'tirion' ORDER BY seq"
    : 'SELECT settlement FROM m6_budget_metadata ORDER BY rowid').all()
    .map(row => typeof row['settlement'] === 'string' ? JSON.parse(row['settlement']).status as string : null);
}

function chat(baseUrl: string, signal?: AbortSignal) {
  return fetch(`${baseUrl}/api/chat`, { method: 'POST', body: JSON.stringify({ model, stream: true }), ...(signal ? { signal } : {}) });
}

describe('budgeted Ollama HTTP boundary', () => {
  it.each(['https://localhost', 'http://127.1', 'http://127.0.0.1.evil.test', 'http://10.0.0.5:11434',
    'http://127.0.0.1@remote.test', 'http://[::ffff:127.0.0.1]', 'http://localhost/api', 'http://localhost:0'])(
    'refuses upstream %s', async upstreamUrl => {
      await expect(createBudgetedOllamaProxy({ ...session, budgetStore: store(), upstreamUrl })).rejects.toThrow('UNSAFE_OLLAMA_TARGET');
    });

  it('charges the three Batch 3 routes before forwarding, streams responses, and rejects unsupported paths and models', async () => {
    const budgetStore = store();
    let calls = 0;
    const target = await upstream((req, res) => {
      const snapshot = budgetStore.getSnapshot('shift');
      expect(snapshot.tirionRequests + snapshot.tirionMetadataRequests).toBe(++calls);
      expect(snapshot.totalLocalRequests).toBe(req.url === '/api/chat' ? 1 : 0);
      expect(req.headers['authorization']).toBeUndefined();
      if (req.url === '/api/chat') {
        res.setHeader('content-type', 'application/x-ndjson');
        res.write('{"message":"first"}\n');
        res.end('{"done":true}\n');
      } else res.end('{}');
    });
    const proxy = await proxyFor(budgetStore, target.replace('127.0.0.1', 'localhost'));
    expect(proxy.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(await (await fetch(`${proxy.baseUrl}/api/ps`, { headers: { Authorization: 'Bearer fixture' } })).text()).toBe('{}');
    expect((await fetch(`${proxy.baseUrl}/api/show`, { method: 'POST', body: JSON.stringify({ model }) })).status).toBe(200);
    expect(await (await chat(proxy.baseUrl)).text()).toBe('{"message":"first"}\n{"done":true}\n');
    expect((await fetch(`${proxy.baseUrl}/api/pull`, { method: 'POST', body: JSON.stringify({ model }) })).status).toBe(403);
    expect((await fetch(`${proxy.baseUrl}/api/chat`, { method: 'POST', body: '{"model":"unapproved"}' })).status).toBe(403);
    expect((await fetch(`${proxy.baseUrl}/api/show`, { method: 'POST', body: '{"model":"unapproved"}' })).status).toBe(403);
    expect((await fetch(`${proxy.baseUrl}/api/show`, { method: 'POST', body: ' '.repeat(8 * 1024 * 1024 + 1) })).status).toBe(413);
    expect(proxy.stats()).toEqual({ reserved: 1, succeeded: 1, failed: 0, denied: 0,
      metadataReserved: 2, metadataSucceeded: 2, metadataFailed: 0, metadataDenied: 0 });
    expect(settled(budgetStore)).toEqual(['succeeded']);
    expect(settled(budgetStore, 'metadata')).toEqual(['succeeded', 'succeeded']);
    expect(calls).toBe(3);
  });

  it('keeps all eight inference slots after metadata overflow and retains both caps on reopen', async () => {
    const policy = { maxRequestsPerTirionSession: 12 };
    const budgetStore = new ModelBudgetStore(join(directory, 'budget.sqlite'), policy);
    let closed = false;
    cleanup.push(() => { if (!closed) budgetStore.close(); });
    let calls = 0;
    const target = await upstream((_req, res) => { calls++; res.end('{}'); });
    const options = { maxMetadataRequests: 2 };
    const proxy = await proxyFor(budgetStore, target, options);
    const probe = (baseUrl: string) => fetch(`${baseUrl}/api/ps`);
    expect((await probe(proxy.baseUrl)).status).toBe(200);
    expect((await fetch(`${proxy.baseUrl}/api/show`, { method: 'POST', body: JSON.stringify({ model }) })).status).toBe(200);
    expect((await probe(proxy.baseUrl)).status).toBe(429);
    const responses = await Promise.all(Array.from({ length: 10 }, () => chat(proxy.baseUrl)));
    expect(responses.map(result => result.status).sort((a, b) => a - b)).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 429, 429]);
    for (const response of responses) {
      const body: unknown = await response.json();
      if (response.status === 429) expect(body).toEqual({ error: 'MODEL_BUDGET_EXHAUSTED' });
    }
    expect(proxy.stats()).toEqual({ reserved: 8, succeeded: 8, failed: 0, denied: 2,
      metadataReserved: 2, metadataSucceeded: 2, metadataFailed: 0, metadataDenied: 1 });
    await proxy.close();
    budgetStore.close();
    closed = true;
    const reopenedStore = store(policy);
    expect(reopenedStore.getSnapshot('shift')).toMatchObject({ tirionRequests: 8, totalLocalRequests: 8,
      tirionMetadataRequests: 2, tirionMetadataRequestsBySession: { [session.sessionKey]: 2 } });
    const reopened = await proxyFor(reopenedStore, target, options);
    expect((await chat(reopened.baseUrl)).status).toBe(429);
    expect((await probe(reopened.baseUrl)).status).toBe(429);
    expect(reopened.stats()).toMatchObject({ reserved: 0, denied: 1, metadataReserved: 0, metadataDenied: 1 });
    expect(calls).toBe(10);
  });

  it('allows three metadata probes per inference turn plus startup margin, and persists both hard caps', async () => {
    const budgetStore = new ModelBudgetStore(join(directory, 'budget.sqlite'));
    let closed = false;
    cleanup.push(() => { if (!closed) budgetStore.close(); });
    const listen = vi.fn<RequestListener>((_req, res) => res.end('{}'));
    const target = await upstream(listen);
    const proxy = await proxyFor(budgetStore, target);
    const probe = (baseUrl: string) => fetch(`${baseUrl}/api/ps`);
    const show = (baseUrl: string) => fetch(`${baseUrl}/api/show`, { method: 'POST', body: JSON.stringify({ model }) });
    const succeeds = async (request: Promise<Response>) => {
      const response = await request;
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({});
    };
    const denied = async (request: Promise<Response>) => {
      const response = await request;
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error: 'MODEL_BUDGET_EXHAUSTED' });
    };
    for (let turn = 0; turn < 8; turn++) {
      await succeeds(probe(proxy.baseUrl));
      await succeeds(show(proxy.baseUrl));
      await succeeds(probe(proxy.baseUrl));
      await succeeds(chat(proxy.baseUrl));
    }
    expect(proxy.stats()).toMatchObject({ succeeded: 8, metadataSucceeded: 24 });
    await denied(chat(proxy.baseUrl));
    for (let margin = 0; margin < 8; margin++) await succeeds(probe(proxy.baseUrl));
    await denied(probe(proxy.baseUrl));
    await proxy.close();
    budgetStore.close();
    closed = true;

    const reopenedStore = store();
    expect(reopenedStore.getSnapshot('shift')).toMatchObject({ tirionRequests: 8, totalLocalRequests: 8,
      tirionMetadataRequests: 32, tirionMetadataRequestsBySession: { [session.sessionKey]: 32 } });
    const reopened = await proxyFor(reopenedStore, target);
    await denied(chat(reopened.baseUrl));
    await denied(show(reopened.baseUrl));
    expect(reopened.stats()).toMatchObject({ reserved: 0, denied: 1, metadataReserved: 0, metadataDenied: 1 });
    expect(listen).toHaveBeenCalledTimes(40);
  });

  it.each([108, 240])('honors the shared ceiling of %i, even with session space', async totalLocalCeiling => {
    const budgetStore = store({ totalLocalCeiling, roleCaps: { Scout: totalLocalCeiling } });
    for (let n = 0; n < totalLocalCeiling - 1; n++) budgetStore.reserveModelRequest({ shiftId: 'shift', caseId: 'other', role: 'Scout',
      provider: 'reasoning', kind: 'auxiliary', reservationId: `before-${n}` });
    const listen = vi.fn<RequestListener>((_req, res) => res.end('{}'));
    const proxy = await proxyFor(budgetStore, await upstream(listen));
    expect((await chat(proxy.baseUrl)).status).toBe(200);
    expect((await chat(proxy.baseUrl)).status).toBe(429);
    expect((await fetch(`${proxy.baseUrl}/api/ps`)).status).toBe(200);
    expect(listen).toHaveBeenCalledTimes(2);
    expect(budgetStore.getSnapshot('shift')).toMatchObject({ totalLocalRequests: totalLocalCeiling, tirionMetadataRequests: 1,
      remaining: { totalLocalRequests: 0, tirionRequestsBySession: { 'attempt-1': 7 } } });
  }, 20_000);

  it.each(['inference', 'metadata'] as const)('settles failed and uncertain %s without releasing capacity or following redirects', async kind => {
    const budgetStore = store();
    let calls = 0;
    const redirect = vi.fn<RequestListener>((_req, res) => res.end('{}'));
    const redirectTarget = await upstream(redirect);
    const target = await upstream((_req, res) => {
      calls++;
      if (calls === 1) res.writeHead(302, { location: `${redirectTarget}/api/chat` }).end('{}');
      if (calls === 2) res.writeHead(500).end('{}');
      if (calls === 3) res.socket?.destroy();
      // The fourth request hangs until the proxy deadline.
    });
    const proxy = await proxyFor(budgetStore, target, { timeoutMs: 1_000, maxMetadataRequests: 4 });
    const request = () => kind === 'metadata' ? fetch(`${proxy.baseUrl}/api/ps`) : chat(proxy.baseUrl);
    expect((await request()).status).toBe(302);
    expect((await request()).status).toBe(500);
    expect((await request()).status).toBe(502);
    expect((await request()).status).toBe(504);
    expect(redirect).not.toHaveBeenCalled();
    expect(settled(budgetStore, kind)).toEqual(['failed', 'failed', 'uncertain', 'uncertain']);
    if (kind === 'metadata') {
      expect((await request()).status).toBe(429);
      expect(proxy.stats()).toEqual({ reserved: 0, succeeded: 0, failed: 0, denied: 0,
        metadataReserved: 4, metadataSucceeded: 0, metadataFailed: 4, metadataDenied: 1 });
    } else {
      expect(proxy.stats()).toEqual({ reserved: 4, succeeded: 0, failed: 4, denied: 0,
        metadataReserved: 0, metadataSucceeded: 0, metadataFailed: 0, metadataDenied: 0 });
    }
    expect(budgetStore.getSnapshot('shift').remaining.tirionRequestsBySession[session.sessionKey]).toBe(kind === 'metadata' ? 8 : 4);
  });
});

async function controller(overrides: Partial<ControllerTirionOptions> = {}) {
  const root = join(directory, 'work');
  await mkdir(root, { mode: 0o700 });
  for (const [name, text] of Object.entries(files)) await writeFile(join(root, name), text);
  const invocation: WorkerInvocation = { root, testPath: 'source.test.ts', prompt: 'Edit only the test.', timeoutMs: 15_000 };
  const launch = vi.fn<WorkerDriver>(async staged => {
    expect(staged.root).not.toBe(root);
    await writeFile(join(staged.root, staged.testPath), newTest);
    return workerExit;
  });
  const options: ControllerTirionOptions = { ...session, attemptId: session.sessionKey, revision: 'rev',
    stateDir: join(directory, 'state'), budgetStore: store(), launch, ...overrides };
  return { driver: createControllerTirionDriver(options), invocation, launch, options };
}

describe('controller-side Tirion attempts', () => {
  it('returns the exact validated WorkerExit on reopen without another session reservation or writer launch', async () => {
    const { driver, invocation, launch, options } = await controller();
    expect(await driver(invocation)).toEqual(workerExit);
    expect(await readFile(join(invocation.root, invocation.testPath), 'utf8')).toBe(newTest);
    const record = await readTirionAttempt(options);
    expect(record?.receipt).toMatchObject({ session_id: 'fixture-session', attemptId: options.attemptId });
    const reopened = store();
    const reserve = vi.spyOn(reopened, 'reserveTirionSession');
    const replay = createControllerTirionDriver({ ...options, budgetStore: reopened });
    expect(await replay(invocation)).toEqual(workerExit);
    expect(reserve).not.toHaveBeenCalled();
    expect(launch).toHaveBeenCalledOnce();
    expect(reopened.getSnapshot('shift').tirionSessions).toBe(1);
    for (const changed of [{ prompt: 'changed prompt' }, { timeoutMs: 12_000 }, { testPath: 'source.ts' }]) {
      await expect(replay({ ...invocation, ...changed })).rejects.toThrow('TIRION_ATTEMPT_CONFLICT');
    }
    const otherRevision = createControllerTirionDriver({ ...options, revision: 'rev-2' });
    await expect(otherRevision(invocation)).rejects.toThrow('TIRION_ATTEMPT_CONFLICT');
    expect(launch).toHaveBeenCalledOnce();
  });

  it('enforces the six-session cap before launch', async () => {
    const { driver, invocation, launch, options } = await controller();
    for (let i = 0; i < 6; i++) options.budgetStore.reserveTirionSession({ ...session, sessionKey: `existing-${i}` });
    await expect(driver(invocation)).rejects.toMatchObject({ name: 'BudgetExhaustedError', limit: 'tirion_sessions' });
    expect(launch).not.toHaveBeenCalled();
  });

  it('launches an expanded-profile writer after six sessions and 108 requests, then holds at 24 sessions', async () => {
    const budgetStore = store({ maxTirionSessions: 24, totalLocalCeiling: 240, roleCaps: { Scout: 120 } });
    const { driver, invocation, launch, options } = await controller({ budgetStore });
    for (let i = 0; i < 23; i++) budgetStore.reserveTirionSession({ ...session, sessionKey: `earlier-${i}` });
    for (let i = 0; i < 109; i++) budgetStore.reserveModelRequest({ shiftId: 'shift', caseId: 'earlier', role: 'Scout',
      provider: 'fixture', kind: 'auxiliary', reservationId: `earlier-call-${i}` });
    expect(await driver(invocation)).toEqual(workerExit);
    const extra = createControllerTirionDriver({ ...options, attemptId: 'over-cap' });
    await expect(extra(invocation)).rejects.toMatchObject({ name: 'BudgetExhaustedError', limit: 'tirion_sessions' });
    expect(launch).toHaveBeenCalledOnce();
  }, 20_000);

  it('does not start a writer with no shared request slots', async () => {
    const budgetStore = store({ totalLocalCeiling: 0 });
    const { driver, invocation, launch } = await controller({ budgetStore });
    await expect(driver(invocation)).rejects.toBeInstanceOf(BudgetExhaustedError);
    expect(budgetStore.getSnapshot('shift').tirionSessions).toBe(0);
    expect(launch).not.toHaveBeenCalled();
  });

  it('holds an in-progress Batch 3 checkpoint instead of launching a replacement or accepting partial writeback', async () => {
    const { invocation, options, launch } = await controller();
    const journal = await DurableToolJournal.open(join(directory, 'owned.sqlite'));
    cleanup.push(() => journal.close());
    const crash = createControllerTirionDriver({ ...options, journal, loopback: { executable: '/unused/tirion', model,
      onPartialWrite: () => { throw new Error('fixture interruption'); } } });
    await expect(crash(invocation)).rejects.toThrow('fixture interruption');
    const onDisk = await readTirionAttempt(options);
    expect(onDisk).toMatchObject({ testPath: invocation.testPath });
    expect(onDisk?.receipt).toBeUndefined();
    const partial = await readFile(join(invocation.root, invocation.testPath), 'utf8');
    await expect(createControllerTirionDriver(options)(invocation)).rejects.toThrow('WRITER_RECONCILIATION_REQUIRED');
    expect(launch).toHaveBeenCalledOnce();
    expect(await readFile(join(invocation.root, invocation.testPath), 'utf8')).toBe(partial);
    expect(options.budgetStore.getSnapshot('shift').tirionSessions).toBe(1);
  });

  it('holds a second controller before a Batch 3 checkpoint exists and requires strict worker attestation', async () => {
    const { invocation, options } = await controller();
    let entered!: () => void;
    let finish!: () => void;
    const active = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { finish = resolve; });
    const launch = vi.fn<WorkerDriver>(async () => { entered(); await wait; return { code: 0, stdout: '{}' }; });
    const driver = createControllerTirionDriver({ ...options, launch, validateProduction: false });
    const first = expect(driver(invocation)).rejects.toThrow('MALFORMED_WORKER_RESULT');
    try {
      await active;
      expect(await readTirionAttempt(options)).toBeUndefined();
      await expect(driver(invocation)).rejects.toThrow('WRITER_RECONCILIATION_REQUIRED');
    } finally { finish(); await first; }
    await expect(driver(invocation)).rejects.toThrow('WRITER_RECONCILIATION_REQUIRED');
    expect(launch).toHaveBeenCalledOnce();
    expect(await readFile(join(invocation.root, invocation.testPath), 'utf8')).toBe(oldTest);
  });

  it('plugs directly into the scoped test and source runners with separate budgeted sessions', async () => {
    const { driver, launch, options } = await controller();
    const result = await runScopedTestEdit({ files, testPath: 'source.test.ts', publicModule: './source.js', publicSymbol: 'price',
      prompt: 'Append a boundary test.', timeoutMs: 15_000 }, driver);
    expect(result).toMatchObject({ test: newTest, addedTests: ['at boundary'], sessionId: 'fixture-session' });
    expect(launch).toHaveBeenCalledOnce();
    const editedSource = source.replace('return n;', 'const price = n; return price;');
    const fixer = createControllerTirionDriver({ ...options, role: 'Fixer', attemptId: 'fixer-attempt', launch: async staged => {
      expect(staged.testPath).toBe('source.ts');
      expect(await readFile(join(staged.root, 'source.test.ts'), 'utf8')).toBe(newTest);
      await writeFile(join(staged.root, staged.testPath), editedSource);
      return workerExit;
    } });
    const start = source.indexOf('return');
    const fixed = await runScopedSourceEdit({ files: { ...files, 'source.test.ts': result.test }, sourcePath: 'source.ts',
      testPath: 'source.test.ts', acceptedTreeDigest: result.after, testDiffDigest: 'fixture-proof',
      scope: { symbol: 'price', span: { start, end: start + 'return n;'.length } }, prompt: 'Edit only the source.' }, fixer);
    expect(fixed).toMatchObject({ source: editedSource, sessionId: 'fixture-session' });
    expect(options.budgetStore.getSnapshot('shift').tirionRequestsBySession).toEqual({ 'attempt-1': 0, 'fixer-attempt': 0 });
  });

  it('holds after a real SIGKILL during launch, even before Batch 3 can persist an attempt file', async () => {
    const { invocation, options, launch } = await controller();
    const fixture = fileURLToPath(new URL('../../../tests/fixtures/tirion-controller-crash-worker.ts', import.meta.url));
    const child = spawn(process.execPath, ['--import', 'tsx', fixture, directory, invocation.root], {
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TMPDIR: directory },
    });
    let ready = false;
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => child.kill('SIGKILL'), 20_000);
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString();
          if (!ready && stdout.split('\n').includes('IN_WRITER')) ready = child.pid !== undefined && process.kill(child.pid, 'SIGKILL');
        });
        child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
        child.once('error', reject);
        child.once('close', (code, signal) => {
          if (ready && code === null && signal === 'SIGKILL') resolve();
          else reject(new Error(`Fixture did not reach writer: ${code}/${signal}\n${stdout}\n${stderr}`));
        });
      });
    } finally { clearTimeout(timeout); }
    expect(await readTirionAttempt(options)).toBeUndefined();
    const restarted = store();
    await expect(createControllerTirionDriver({ ...options, budgetStore: restarted })(invocation))
      .rejects.toThrow('WRITER_RECONCILIATION_REQUIRED');
    expect(launch).not.toHaveBeenCalled();
    expect(restarted.getSnapshot('shift').tirionSessions).toBe(1);
    expect(await readFile(join(invocation.root, invocation.testPath), 'utf8')).toBe(oldTest);
  }, 25_000);

  it.each([
    { totalLocalCeiling: undefined, alreadyUsed: 106 },
    { totalLocalCeiling: 240, alreadyUsed: 238 },
  ])('caps the Batch 3 session proxy at two remaining inference requests after $alreadyUsed charges', async ({ totalLocalCeiling, alreadyUsed }) => {
    const budgetStore = store({ ...(totalLocalCeiling === undefined ? {} : { totalLocalCeiling }), roleCaps: { Scout: alreadyUsed } });
    for (let i = 0; i < alreadyUsed; i++) budgetStore.reserveModelRequest({ shiftId: session.shiftId, caseId: 'earlier', role: 'Scout',
      kind: 'auxiliary', provider: 'fixture', reservationId: `earlier-${i}` });
    const { invocation, options } = await controller({ budgetStore });
    const executable = join(directory, 'tirion');
    const socketPath = join(directory, 'ollama.sock');
    await writeFile(executable, 'fixture never run', { mode: 0o700 });
    await chmod(executable, 0o700);
    const receive = vi.fn<RequestListener>((_req, res) => res.end('{}'));
    const ollamaUrl = await upstream(receive);
    const fixture = `
      const { request } = require('node:http');
      const { writeFileSync } = require('node:fs');
      const call = (path, body) => new Promise((resolve, reject) => {
        const remote = request({ socketPath: process.argv[1], method: body ? 'POST' : 'GET', path }, response => {
          response.resume();
          response.on('end', () => resolve(response.statusCode));
        });
        remote.on('error', reject);
        remote.end(body);
      });
      async function main() {
        const chat = () => call('/api/chat', JSON.stringify({ model: process.argv[5] }));
        const statuses = [await call('/api/ps'), await chat(), await chat(), await chat()];
        if (statuses.join() !== '200,200,200,429') throw new Error('Unexpected statuses: ' + statuses.join());
        writeFileSync(process.argv[2], process.argv[3]);
        process.stdout.write(process.argv[4]);
      }
      main().catch(error => { console.error(error); process.exitCode = 1; });
    `;
    const spawnDouble: NonNullable<TirionLoopbackOptions['spawn']> = (file, argv, spawnOptions) => {
      expect(file).toBe('/usr/bin/bwrap');
      expect(argv[argv.indexOf('--max-model-requests') + 1]).toBe('8');
      const stagedRoot = String(spawnOptions.cwd);
      return spawn(process.execPath, ['-e', fixture, socketPath, join(stagedRoot, invocation.testPath), newTest, workerExit.stdout, model],
        { stdio: ['pipe', 'pipe', 'inherit'] });
    };
    const driver = createControllerTirionDriver({ shiftId: options.shiftId, caseId: options.caseId, revision: options.revision,
      role: options.role, attemptId: options.attemptId, stateDir: options.stateDir, budgetStore: options.budgetStore,
      loopback: { executable, model, socketPath, ollamaUrl, spawn: spawnDouble } });
    expect(await driver(invocation)).toEqual(workerExit);
    expect(receive).toHaveBeenCalledTimes(3);
    expect(settled(options.budgetStore)).toEqual(['succeeded', 'succeeded']);
    expect(settled(options.budgetStore, 'metadata')).toEqual(['succeeded']);
    expect(options.budgetStore.getSnapshot('shift').remaining.totalLocalRequests).toBe(0);
  }, 20_000);

  it('propagates lease-cancellation AbortSignal to abort in-flight Ollama proxy and child worker preserving STALE_LEASE_TOKEN', async () => {
    const budgetStore = store();
    const { invocation, options } = await controller({ budgetStore });
    const executable = join(directory, 'tirion');
    const socketPath = join(directory, 'ollama.sock');
    await writeFile(executable, 'fixture never run', { mode: 0o700 });
    await chmod(executable, 0o700);
    let upstreamHit!: () => void;
    const hit = new Promise<void>(resolve => { upstreamHit = resolve; });
    const upstreamClosed = vi.fn();
    const ollamaUrl = await upstream((_req, res) => {
      upstreamHit();
      res.once('close', upstreamClosed);
      // Hang intentionally until lease cancellation aborts the worker and proxy.
    });
    const hangScript = `
      const { request } = require('node:http');
      const req = request({ socketPath: process.argv[1], method: 'POST', path: '/api/chat' }, res => { res.resume(); });
      req.on('error', () => {});
      req.end(JSON.stringify({ model: process.argv[2] }));
      setInterval(() => {}, 10_000);
    `;
    const spawnDouble: NonNullable<TirionLoopbackOptions['spawn']> = (_file, _argv, spawnOptions) =>
      spawn(process.execPath, ['-e', hangScript, socketPath, model], { stdio: ['pipe', 'pipe', 'pipe'], cwd: spawnOptions.cwd });
    const abort = new AbortController();
    const driver = createControllerTirionDriver({
      shiftId: options.shiftId, caseId: options.caseId, revision: options.revision,
      role: options.role, attemptId: options.attemptId, stateDir: options.stateDir, budgetStore,
      signal: abort.signal,
      loopback: { executable, model, socketPath, ollamaUrl, spawn: spawnDouble },
    });
    const pending = driver(invocation);
    await hit;
    const leaseError = new Error('STALE_LEASE_TOKEN');
    abort.abort(leaseError);
    await expect(pending).rejects.toBe(leaseError);
    await expect.poll(() => upstreamClosed.mock.calls.length, { timeout: 2_000 }).toBe(1);
    expect(settled(budgetStore)).toEqual(['uncertain']);
  }, 15_000);
});
