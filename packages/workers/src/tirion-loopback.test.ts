import { spawn as spawnChild, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { chmod, link, lstat, mkdtemp, open, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { startOllamaBridge } from './ollama-bridge.js';
import { runScopedSourceEdit, validateSourceEdit } from './source-policy.js';
import { validateTestEdit } from './test-policy.js';
import { createTirionLoopbackDriver, readTirionAttempt, runDurableTirionEdit, type TirionLoopbackOptions } from './tirion-loopback.js';
import { defaultAppendTestPath, defaultReplaceSourcePath, runScopedTestEdit, validateProductionWorkerResult, type WorkerDriver, type WorkerInvocation } from './worker.js';
import { withTestWorkspace } from './workspace.js';
import { commitWriteback, recoverWriteback } from './writeback.js';

// Batch 3 RED contracts. No fixture here relies on the relaxed fixture-worker result parser.
const model = 'qwen3:8b';
const bwrap = '/usr/bin/bwrap';

function findTirion() {
  const override = process.env.TIRION_BIN;
  const candidates = override === undefined
    ? [join(homedir(), '.local/bin/tirion'), '/usr/local/bin/tirion', '/usr/bin/tirion'] : [override];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      accessSync(candidate, constants.X_OK);
      const executable = realpathSync(candidate);
      if (lstatSync(executable).isFile()) return executable;
    } catch { /* This candidate cannot be used. */ }
  }
  return undefined;
}

const tirion = findTirion();
const canRunRealBwrap = tirion !== undefined && spawnSync(bwrap, [
  '--unshare-all', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
  '--', '/usr/bin/true',
], { stdio: 'ignore', timeout: 2000 }).status === 0;

const testPath = 'subject.test.ts';
const sourcePath = 'subject.ts';
const source = 'export function threshold(n: number): boolean { return n <= 5; }\n';
const fixed = source.replace('<=', '<');
const original = "import { expect, test } from 'vitest';\nimport { threshold } from './subject.js';\ntest('old', () => expect(threshold(3)).toBe(true));\n";
const edited = original + "test('boundary', () => expect(threshold(5)).toBe(false));\n";
const files = { [testPath]: original, [sourcePath]: source };
const testRequest = { files, testPath, publicModule: './subject.js', publicSymbol: 'threshold',
  prompt: 'Add the boundary test for threshold.', timeoutMs: 4000 };
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

async function withTemp<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'sn-b3-'));
  try { return await work(dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

async function fakeTirion(dir: string) {
  const executable = join(dir, 'tirion');
  await writeFile(executable, '');
  await chmod(executable, 0o755);
  return executable;
}

async function identity(path: string) {
  const { dev, ino, mode, nlink } = await lstat(path);
  return { dev, ino, mode, nlink };
}

async function expectFile(path: string, bytes: Buffer, metadata: Awaited<ReturnType<typeof identity>>) {
  expect(await readFile(path)).toEqual(bytes);
  expect(await identity(path)).toEqual(metadata);
}

const production = {
  schema_version: 1, exit_code: 0, outcome: { status: 'completed' }, session_id: 'local-session-123',
  sandbox_degraded: false, approval_bypass: false, tools: { denials: 0 },
  permissions: { mode: 'fail-on-ask' }, provider: 'ollama', effective_model: model,
};
const workerExit = (result: object) => ({ code: 0, stdout: JSON.stringify(result) });

function writebackFixture<T>(work: (fixture: { path: string; journalDir: string; originalBytes: Buffer;
  baseline: Awaited<ReturnType<typeof identity>> & { sha256: string } }) => Promise<T>) {
  return withTemp(async dir => {
    const path = join(dir, 'subject.ts');
    const journalDir = join(dir, 'journal');
    const originalBytes = Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0xc3, 0xa9, 0x00, 0xfe]);
    await writeFile(path, originalBytes, { mode: 0o640 });
    return work({ path, journalDir, originalBytes, baseline: { ...await identity(path), sha256: sha256(originalBytes) } });
  });
}

describe('in-place writeback', () => {
  const output = Buffer.from('replacement bytes');

  it.each(['dev', 'ino', 'mode', 'nlink', 'sha256'] as const)('rejects a mismatched %s without truncating or writing', async field => {
    await writebackFixture(async ({ path, journalDir, baseline, originalBytes }) => {
      let observed: { bytes: Buffer; metadata: Awaited<ReturnType<typeof identity>> } | undefined;
      // Change the entry at the actual open boundary, after any preliminary path check.
      const openTarget = vi.fn(async (target: string, flags: number) => {
        expect(target).toBe(path);
        expect(typeof flags).toBe('number');
        expect(flags & constants.O_TRUNC).toBe(0);
        if (field === 'ino') {
          await rename(path, `${path}.previous`);
          await writeFile(path, originalBytes, { mode: 0o640 });
          await chmod(path, baseline.mode & 0o7777);
        }
        if (field === 'mode') await chmod(path, 0o600);
        if (field === 'nlink') await link(path, `${path}.alias`);
        if (field === 'sha256') await writeFile(path, Buffer.alloc(originalBytes.length, 0x5a));
        observed = { bytes: await readFile(path), metadata: await identity(path) };
        const fd = await open(target, flags);
        if (field === 'dev') {
          // Inject a foreign device on fstat only; the pathname stat remains valid.
          const stat = await fd.stat();
          stat.dev += 1;
          vi.spyOn(fd, 'stat').mockResolvedValue(stat);
        }
        return fd;
      });
      await expect(commitWriteback({ path, journalDir, baseline, output }, { openTarget }))
        .rejects.toThrow('WRITEBACK_BASELINE_MISMATCH');
      expect(openTarget).toHaveBeenCalledOnce();
      expect(observed).toBeDefined();
      await expectFile(path, observed!.bytes, observed!.metadata);
      if (field === 'nlink') expect(await readFile(`${path}.alias`)).toEqual(originalBytes);
      if (field === 'ino') expect(await readFile(`${path}.previous`)).toEqual(originalBytes);
    });
  });

  it('recovers the exact original binary content, mode, and inode after a partial in-place write', async () => {
    await writebackFixture(async ({ path, journalDir, baseline, originalBytes }) => {
      const metadata = await identity(path);
      const crash = new Error('simulated interruption after first write');
      const onPartialWrite = vi.fn(() => { throw crash; });
      await expect(commitWriteback({ path, journalDir, baseline, output }, { onPartialWrite })).rejects.toBe(crash);
      expect(onPartialWrite).toHaveBeenCalledOnce();
      expect((await lstat(journalDir)).mode & 0o7777).toBe(0o700);
      expect((await lstat(join(journalDir, `${sha256(path)}.writeback.json`))).mode & 0o7777).toBe(0o600);
      const partial = await readFile(path);
      expect(partial).not.toEqual(originalBytes);
      expect(partial).not.toEqual(output);
      expect(partial.subarray(0, 1)).toEqual(output.subarray(0, 1));
      expect(await identity(path)).toEqual(metadata);

      // A fresh recovery call receives only disk locations, not the original buffer.
      await recoverWriteback({ path, journalDir });
      await expectFile(path, originalBytes, metadata);
    });
  });

  it('commits a shorter file in place and preserves workspace.verify() invariants', async () => {
    await withTemp(journalDir => withTestWorkspace(files, testPath, async workspace => {
      const path = join(workspace.root, testPath);
      const metadata = await identity(path);
      const shorter = Buffer.from('short\n');
      const openTarget = vi.fn((target: string, flags: number) => {
        expect(target).toBe(path);
        expect(typeof flags).toBe('number');
        expect(flags & constants.O_TRUNC).toBe(0);
        return open(target, flags);
      });
      await commitWriteback({ path, journalDir, baseline: { ...metadata, sha256: sha256(original) }, output: shorter }, { openTarget });
      expect(openTarget).toHaveBeenCalledOnce();
      await expectFile(path, shorter, metadata);
      const diff = await workspace.verify();
      expect(diff.before).toBe(workspace.acceptedDigest);
      expect(diff.after).not.toBe(diff.before);
      expect(diff.test).toBe(shorter.toString());
    }));
  });
});

describe('strict production result validator', () => {
  it('accepts a fully attested completed offline result', () => {
    expect(validateProductionWorkerResult(workerExit(production))).toBe(production.session_id);
  });

  it.each(['sandbox_degraded', 'approval_bypass', 'tools', 'permissions', 'provider', 'effective_model'] as const)(
    'fails closed when %s is absent', field => {
      const incomplete = Object.fromEntries(Object.entries(production).filter(([key]) => key !== field));
      expect(() => validateProductionWorkerResult(workerExit(incomplete))).toThrow('MALFORMED_WORKER_RESULT');
    },
  );

  it.each([
    ['degraded sandbox', { sandbox_degraded: true }], ['approval bypass', { approval_bypass: true }],
    ['tool denial', { tools: { denials: 1 } }], ['non-strict permissions', { permissions: { mode: 'auto-approve-ask' } }],
    ['missing denial counter', { tools: {} }], ['missing permission mode', { permissions: {} }],
    ['string boolean', { sandbox_degraded: 'false' }], ['negative count', { tools: { denials: -1 } }],
    ['empty provider', { provider: '' }], ['empty effective model', { effective_model: '' }],
  ] as const)('rejects %s even with a successful process and outcome', (_name, override) => {
    expect(() => validateProductionWorkerResult(workerExit({ ...production, ...override }))).toThrow('MALFORMED_WORKER_RESULT');
  });
});

describe('durable worker attempts', () => {
  const attemptId = 'batch-3-attempt-1';
  function withAttempt<T>(work: (input: { stateDir: string; attemptId: string; inputDigest: string;
    invocation: WorkerInvocation }, verify: () => Promise<{ before: string; after: string; test: string }>) => Promise<T>) {
    return withTemp(stateDir => withTestWorkspace(files, testPath, workspace => work({
      stateDir, attemptId, inputDigest: workspace.acceptedDigest,
      invocation: { root: workspace.root, testPath, prompt: testRequest.prompt, timeoutMs: 4000 },
    }, workspace.verify)));
  }

  function stageEdit(canonicalPath: string, candidate = edited) {
    return vi.fn<WorkerDriver>(async ({ root }) => {
      const stagedPath = join(root, testPath);
      expect(stagedPath).not.toBe(canonicalPath);
      await writeFile(stagedPath, candidate);
      expect(await readFile(canonicalPath, 'utf8')).toBe(original);
      return workerExit(production);
    });
  }

  it('persists the accepted digests and completion receipt, then replays without launching or writing', async () => {
    await withAttempt(async (input, verify) => {
      const path = join(input.invocation.root, testPath);
      const launch = stageEdit(path);
      const receipt = await runDurableTirionEdit(input, { launch });
      expect(launch).toHaveBeenCalledOnce();
      const diff = await verify();
      const expected = { session_id: production.session_id, attemptId, inputDigest: diff.before,
        acceptedOutputDigest: diff.after };
      expect(receipt).toMatchObject(expected);
      expect(await readTirionAttempt({ stateDir: input.stateDir, attemptId })).toMatchObject({ ...expected, receipt });

      const beforeReplay = await lstat(path, { bigint: true });
      const replayLaunch = vi.fn<WorkerDriver>();
      expect(await runDurableTirionEdit({ ...input }, { launch: replayLaunch })).toEqual(receipt);
      expect(replayLaunch).not.toHaveBeenCalled();
      const afterReplay = await lstat(path, { bigint: true });
      expect(afterReplay).toMatchObject({ ino: beforeReplay.ino, mode: beforeReplay.mode,
        mtimeNs: beforeReplay.mtimeNs, ctimeNs: beforeReplay.ctimeNs });
      expect(await readFile(path, 'utf8')).toBe(edited);
    });
  });

  it('does not commit staged bytes from a successful-looking worker with a tool denial', async () => {
    await withAttempt(async input => {
      const path = join(input.invocation.root, testPath);
      const metadata = await identity(path);
      const launch = vi.fn<WorkerDriver>(async ({ root }) => {
        expect(root).not.toBe(input.invocation.root);
        await writeFile(join(root, testPath), edited);
        return workerExit({ ...production, tools: { denials: 1 } });
      });
      await expect(runDurableTirionEdit(input, { launch })).rejects.toThrow('MALFORMED_WORKER_RESULT');
      expect(launch).toHaveBeenCalledOnce();
      await expectFile(path, Buffer.from(original), metadata);
    });
  });

  it('reconciles an interrupted writeback from disk before launching a retry', async () => {
    await withAttempt(async (input, verify) => {
      const path = join(input.invocation.root, testPath);
      const metadata = await identity(path);
      const candidate = `\n${edited}`; // Make a partial prefix write observable even without early truncation.
      const firstLaunch = stageEdit(path, candidate);
      const crash = new Error('controller stopped during accepted writeback');
      await expect(runDurableTirionEdit(input, {
        launch: firstLaunch, onPartialWrite: () => { throw crash; },
      })).rejects.toBe(crash);
      expect(firstLaunch).toHaveBeenCalledOnce();
      expect(await readFile(path, 'utf8')).not.toBe(original);
      expect(await readFile(path, 'utf8')).not.toBe(candidate);
      const checkpoint = await readTirionAttempt({ stateDir: input.stateDir, attemptId });
      const acceptedOutputDigest = await withTestWorkspace(files, testPath, async workspace => {
        await writeFile(join(workspace.root, testPath), candidate);
        return (await workspace.verify()).after;
      });
      expect(checkpoint).toMatchObject({ session_id: production.session_id, attemptId,
        inputDigest: input.inputDigest, acceptedOutputDigest });
      expect(checkpoint?.receipt).toBeUndefined();

      const nextSession = 'local-session-after-recovery';
      const retryLaunch = vi.fn<WorkerDriver>(async ({ root }) => {
        await expectFile(path, Buffer.from(original), metadata);
        expect(root).not.toBe(input.invocation.root);
        await writeFile(join(root, testPath), edited);
        return workerExit({ ...production, session_id: nextSession });
      });
      const receipt = await runDurableTirionEdit({ ...input }, { launch: retryLaunch });
      expect(retryLaunch).toHaveBeenCalledOnce();
      expect(receipt).toMatchObject({ session_id: nextSession, attemptId, inputDigest: input.inputDigest,
        acceptedOutputDigest: (await verify()).after });
      await expectFile(path, Buffer.from(edited), metadata);
    });
  });
});

type UpstreamRequest = { method: string; path: string; body: string };
type UpstreamHandler = (request: UpstreamRequest, response: ServerResponse) => void;

async function withOllama<T>(handler: UpstreamHandler, work: (target: string, calls: UpstreamRequest[]) => Promise<T>) {
  const calls: UpstreamRequest[] = [];
  const errors: unknown[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.once('end', () => {
      const call = { method: request.method ?? '', path: request.url ?? '', body: Buffer.concat(chunks).toString('utf8') };
      calls.push(call);
      try { handler(call, response); }
      catch (error) { errors.push(error); response.writeHead(500).end(); }
    });
    request.on('error', () => { response.destroy(); });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing mock Ollama port');
    const result = await work(`http://127.0.0.1:${address.port}`, calls);
    expect(errors).toEqual([]);
    return result;
  } finally {
    if (server.listening) {
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    }
  }
}

function requestBridge(socketPath: string, method: string, path: string, body?: string | string[]) {
  return new Promise<{ status: number; body: string; complete: boolean }>((resolve, reject) => {
    const onResponse = (response: IncomingMessage) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      // Report an interrupted stream with the actual bytes seen, for the response-cap assertion.
      response.on('error', () => undefined);
      response.once('close', () => resolve({ status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'), complete: response.complete }));
    };
    const request = httpRequest({ socketPath, method, path, agent: false, signal: AbortSignal.timeout(2000),
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' } }),
    }, onResponse);
    request.on('error', reject);
    if (Array.isArray(body)) {
      for (const chunk of body) request.write(chunk);
      request.end();
    } else request.end(body);
  });
}

function expectHttpRejection(result: { status: number; complete: boolean }) {
  expect(result.complete).toBe(true);
  expect(result.status).toBeGreaterThanOrEqual(400);
  expect(result.status).toBeLessThan(600);
}

async function expectSocketGone(socketPath: string) {
  await expect(lstat(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(requestBridge(socketPath, 'GET', '/api/ps')).rejects.toMatchObject({ code: 'ENOENT' });
}

function withBridge<T>(handler: UpstreamHandler, work: (socketPath: string, calls: UpstreamRequest[]) => Promise<T>) {
  return withTemp(dir => withOllama(handler, async (target, calls) => {
    const socketPath = join(dir, 'ollama.sock');
    const bridge = await startOllamaBridge({ socketPath, target, model, maxRequestBytes: 256, maxResponseBytes: 256, timeoutMs: 150 });
    try {
      const stat = await lstat(socketPath);
      expect(stat.isSocket()).toBe(true);
      expect(stat.mode & 0o7777).toBe(0o600);
      return await work(socketPath, calls);
    } finally {
      await bridge.close();
      await expectSocketGone(socketPath);
    }
  }));
}

const respondJson: UpstreamHandler = (request, response) => {
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify({ route: request.path }));
};

describe('restricted Ollama Unix-socket bridge', () => {
  const show = JSON.stringify({ model });
  const chat = JSON.stringify({ model, messages: [{ role: 'user', content: 'public fixture' }], stream: false });

  it('relays exactly the permitted methods and paths to the fixed loopback target', async () => {
    await withBridge(respondJson, async (socket, calls) => {
      for (const [method, path, body] of [['GET', '/api/ps', undefined],
        ['POST', '/api/show', show], ['POST', '/api/chat', chat]] as const) {
        expect(await requestBridge(socket, method, path, body)).toEqual({
          status: 200, body: JSON.stringify({ route: path }), complete: true,
        });
      }
      expect(calls).toEqual([{ method: 'GET', path: '/api/ps', body: '' },
        { method: 'POST', path: '/api/show', body: show }, { method: 'POST', path: '/api/chat', body: chat }]);
    });
  });

  it.each(['pull', 'delete', 'create', 'copy', 'push', 'generate'])('never forwards /api/%s', async route => {
    await withBridge(respondJson, async (socket, calls) => {
      for (const method of ['GET', 'POST', 'DELETE']) {
        expectHttpRejection(await requestBridge(socket, method, `/api/${route}`, method === 'GET' ? undefined : show));
      }
      expect(calls).toEqual([]);
    });
  });

  it.each([['POST', '/api/ps'], ['GET', '/api/show'], ['GET', '/api/chat'],
    ['GET', '/api/tags'], ['GET', '/api/ps?extra=1'], ['POST', '/api/chat/']])('refuses %s %s', async (method, path) => {
    await withBridge(respondJson, async (socket, calls) => {
      expectHttpRejection(await requestBridge(socket, method, path, method === 'POST' ? show : undefined));
      expect(calls).toEqual([]);
    });
  });

  it.each(['qwen3:4b', 'Qwen3:8b', `${model} `, 'qwen3:8b-cloud', 'ollama.com/library/qwen3:8b',
    'https://example.invalid/models/qwen3', undefined])('refuses unapproved model %s on both POST routes', async requested => {
    await withBridge(respondJson, async (socket, calls) => {
      for (const path of ['/api/show', '/api/chat']) {
        const body = JSON.stringify({ model: requested, ...(path === '/api/chat' ? { messages: [] } : {}) });
        expectHttpRejection(await requestBridge(socket, 'POST', path, body));
      }
      expect(calls).toEqual([]);
    });
  });

  it.each(['http://192.0.2.1:11434', 'http://127.0.0.1.example.invalid:11434'])('refuses non-loopback target %s', async target => {
    await withTemp(async dir => {
      const socketPath = join(dir, 'ollama.sock');
      await expect(async () => {
        const unexpectedBridge = await startOllamaBridge({ socketPath, target, model });
        await unexpectedBridge.close();
      }).rejects.toThrow('UNSAFE_OLLAMA_TARGET');
      await expectSocketGone(socketPath);
    });
  });

  it.each(['qwen3:8b-cloud', 'https://example.invalid/model'])('refuses to configure %s as the approved model', async unsafeModel => {
    await withTemp(dir => withOllama(respondJson, async (target, calls) => {
      const socketPath = join(dir, 'ollama.sock');
      await expect(async () => {
        const unexpectedBridge = await startOllamaBridge({ socketPath, target, model: unsafeModel });
        await unexpectedBridge.close();
      }).rejects.toThrow('UNSAFE_OLLAMA_MODEL');
      expect(calls).toEqual([]);
      await expectSocketGone(socketPath);
    }));
  });

  it('rejects an oversized chunked request before any forwarding', async () => {
    await withBridge(respondJson, async (socket, calls) => {
      expectHttpRejection(await requestBridge(socket, 'POST', '/api/chat', [
        `{"model":"${model}","messages":[{"role":"user","content":"`, 'x'.repeat(300), '"}]}',
      ]));
      expect(calls).toEqual([]);
    });
  });

  it('caps an oversized chunked response without returning a successful Ollama response', async () => {
    await withBridge((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/x-ndjson' });
      response.write('{"message":{"content":"');
      response.end(`${'x'.repeat(1024)}"},"done":true}\n`);
    }, async (socket, calls) => {
      const result = await requestBridge(socket, 'POST', '/api/chat', chat)
        .catch((error: NodeJS.ErrnoException) => {
          expect(error.code).toBe('ECONNRESET');
          return { status: 0, body: '', complete: false };
        });
      expect(calls).toHaveLength(1);
      expect(Buffer.byteLength(result.body)).toBeLessThanOrEqual(256);
      if (result.complete) expectHttpRejection(result);
    });
  });

  it('times out a stalled upstream response and closes its connection', async () => {
    const disconnected = vi.fn();
    await withBridge((_request, response) => { response.once('close', disconnected); }, async (socket, calls) => {
      expectHttpRejection(await requestBridge(socket, 'POST', '/api/chat', chat));
      expect(calls).toHaveLength(1);
      await expect.poll(() => disconnected.mock.calls.length, { timeout: 500 }).toBe(1);
    });
  });
});

type NativeChat = { model: string; stream?: boolean; messages?: { role: string; content: unknown }[];
  tools?: { function: { name: string; parameters?: unknown } }[] };
type NativeToolCall = { function: { name: string; arguments: object } };

function nativeOllama(chat: (body: NativeChat, response: ServerResponse) => void): UpstreamHandler {
  return (request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.method === 'GET' && request.path === '/api/ps') {
      response.end(JSON.stringify({ models: [{ name: model, model, context_length: 32768, size: 1, size_vram: 1 }] }));
    } else if (request.method === 'POST' && request.path === '/api/show') {
      expect(JSON.parse(request.body)).toMatchObject({ model });
      response.end(JSON.stringify({ capabilities: ['completion', 'tools'],
        model_info: { 'general.architecture': 'qwen3', 'qwen3.context_length': 32768 } }));
    } else if (request.method === 'POST' && request.path === '/api/chat') {
      const body = JSON.parse(request.body) as NativeChat;
      expect(body.model).toBe(model);
      if (!body.messages?.length) answerChat(response, body);
      else chat(body, response);
    } else {
      throw new Error(`Unexpected mock request: ${request.method} ${request.path}`);
    }
  };
}

function answerChat(response: ServerResponse, request: NativeChat, call?: NativeToolCall) {
  const base = { model, created_at: '2025-01-01T00:00:00Z' };
  const terminal = { ...base, done: true, done_reason: 'stop', prompt_eval_count: 16, eval_count: 8 };
  const message = { role: 'assistant', content: call ? '' : 'Done.', ...(call ? { tool_calls: [call] } : {}) };
  if (request.stream === false) response.end(JSON.stringify({ ...terminal, message }));
  else {
    response.setHeader('content-type', 'application/x-ndjson');
    response.write(`${JSON.stringify({ ...base, done: false, message })}\n`);
    response.end(`${JSON.stringify({ ...terminal, message: { role: 'assistant', content: '' } })}\n`);
  }
}

function scriptedEdit(path: string, search: string, replace: string) {
  const patchArgs = { operations: [{ kind: 'search_replace', path, search, replace, expected_sha256: null }] };
  const script: NativeToolCall[] = [
    { function: { name: 'read_slice', arguments: { path } } },
    { function: { name: 'apply_patch', arguments: patchArgs } },
  ];
  const sent: string[] = [];
  const toolResults: string[] = [];
  let patchSchema: unknown;
  const handler = nativeOllama((body, response) => {
    for (const message of body.messages ?? []) {
      if (message.role === 'tool') toolResults.push(JSON.stringify(message.content));
    }
    const call = script[sent.length];
    if (call) {
      expect(body.tools?.map(tool => tool.function.name)).toContain(call.function.name);
      if (call.function.name === 'apply_patch') {
        patchSchema = body.tools?.find(tool => tool.function.name === 'apply_patch')?.function.parameters;
      }
      sent.push(call.function.name);
    }
    answerChat(response, body, call);
  });
  return { handler, sent, toolResults, patchArgs, get patchSchema() { return patchSchema; } };
}

type RealDriverFixture = {
  driver: WorkerDriver;
  assertStopped: () => Promise<void>;
  killWorker: () => void;
};

function withRealDriver<T>(handler: UpstreamHandler, run: (fixture: RealDriverFixture) => Promise<T>,
  { onInstructions, ...options }: { onInstructions?: (text: string) => void; signal?: AbortSignal;
    onBeforeStagingVerification?: (root: string) => Promise<void> } = {}) {
  const executable = tirion;
  if (!executable) throw new Error('Tirion executable not found');
  return withTemp(dir => withOllama(handler, async (ollamaTarget, calls) => {
    const socketPath = join(dir, 'ollama.sock');
    const stateDir = join(dir, 'state');
    const children: { file: string; argv: readonly string[]; child: ChildProcess }[] = [];
    const spawn = (file: string, argv: readonly string[], opts: SpawnOptions) => {
      if (onInstructions) onInstructions(readFileSync(join(dirname(String(opts.cwd)), 'instructions'), 'utf8'));
      const child = spawnChild(file, argv, opts); // Never fake bwrap, Tirion, or their exit statuses.
      children.push({ file, argv, child });
      return child;
    };
    const workerProcess = () => {
      const launched = children.filter(child => child.file === bwrap);
      expect(launched).toHaveLength(1);
      return launched[0]!;
    };
    const driver = createTirionLoopbackDriver({ executable, model, ollamaTarget, stateDir, socketPath, spawn, ...options });
    try {
      return await run({ driver,
        killWorker: () => { expect(workerProcess().child.kill('SIGKILL')).toBe(true); },
        assertStopped: async () => {
          const { argv } = workerProcess();
          expect(argv).toEqual(expect.arrayContaining(['--unshare-all', executable]));
          expect(argv).not.toContain('--share-net');
          expect(calls.some(call => call.method === 'POST' && call.path === '/api/chat')).toBe(true);
          for (const { child } of children) {
            expect(child.pid).toBeDefined();
            expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
            expect(() => process.kill(child.pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
          }
          await expectSocketGone(socketPath);
        },
      });
    } finally {
      for (const { child } of children) {
        if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    }
  }));
}

function checkUnchanged(driver: WorkerDriver, paths: Readonly<Record<string, string>>): WorkerDriver {
  return async invocation => {
    const snapshots = await Promise.all(Object.entries(paths).map(async ([name, content]) => {
      const path = join(invocation.root, name);
      return { path, content, metadata: await identity(path) };
    }));
    try { return await driver(invocation); }
    finally {
      for (const { path, content, metadata } of snapshots) await expectFile(path, Buffer.from(content), metadata);
    }
  };
}

describe('loopback driver with Node child processes', () => {
  function withNodeDriver(script: string, run: (driver: WorkerDriver) => Promise<void>,
    { lockedPath = sourcePath, abort, exit = 0 }: { lockedPath?: string; abort?: AbortController; exit?: number | 'SIGKILL' } = {}) {
    return withTemp(async dir => {
      const executable = await fakeTirion(dir);
      const stateDir = join(dir, 'state');
      const socketPath = join(dir, 'ollama.sock');
      // Substitute only the executable; keep the driver's real cwd, pipes, and child lifecycle.
      const spawn = vi.fn<NonNullable<TirionLoopbackOptions['spawn']>>((_file, _argv, opts) => {
        expect(lstatSync(socketPath).isSocket()).toBe(true);
        const staging = dirname(String(opts.cwd));
        expect(lstatSync(staging).mode & 0o7777).toBe(0o700);
        for (const name of ['passwd', 'settings.toml', 'instructions']) {
          expect(lstatSync(join(staging, name)).mode & 0o7777).toBe(0o600);
        }
        expect(readFileSync(join(staging, 'passwd'), 'utf8')).toContain(':/sandbox/home:/bin/false\n');
        const instructions = readFileSync(join(staging, 'instructions'), 'utf8');
        const patchArgs = JSON.stringify({ operations: [{ kind: 'search_replace', path: lockedPath === sourcePath ? testPath : sourcePath,
          search: '<exact existing lines>', replace: '<replacement lines>', expected_sha256: null }] });
        expect(instructions).toContain(`Read the file with read_slice first. Then call apply_patch with ${patchArgs} and omit then_run. ` +
          'Only stop after apply_patch succeeds with a non-empty edit.');
        expect(instructions).not.toContain('write_file');
        expect(opts.stdio).toEqual(['pipe', 'pipe', 'pipe']);
        const child = spawnChild(process.execPath, ['--input-type=commonjs', '-e', script], opts);
        if (abort) child.stdout!.once('data', () => abort.abort());
        return child;
      });
      const driver = createTirionLoopbackDriver({ executable, model, stateDir, socketPath, spawn,
        ...(abort ? { signal: abort.signal } : {}),
      });
      try {
        await run(async invocation => {
          try { return await driver(invocation); }
          finally {
            const stagedRoot = spawn.mock.calls[0]?.[2].cwd;
            if (typeof stagedRoot === 'string') {
              expect(stagedRoot).not.toBe(invocation.root);
              await expect(lstat(stagedRoot)).rejects.toMatchObject({ code: 'ENOENT' });
            }
          }
        });
        expect(spawn).toHaveBeenCalledOnce();
        const [file, argv, { cwd, env }] = spawn.mock.calls[0]!;
        expect(file).toBe(bwrap);
        expect(typeof cwd).toBe('string');
        const staging = dirname(String(cwd));
        expect(argv.slice(0, 5)).toEqual(['--unshare-all', '--cap-drop', 'ALL', '--die-with-parent', '--new-session']);
        expect(argv).not.toContain('--share-net');
        const privateMounts = [
          '--tmpfs', '/sandbox', '--chmod', '0700', '/sandbox',
          '--dir', '/sandbox/home', '--chmod', '0700', '/sandbox/home',
          '--dir', '/sandbox/scratch', '--chmod', '0700', '/sandbox/scratch',
          '--dir', '/sandbox/session', '--chmod', '0700', '/sandbox/session',
          '--ro-bind', join(staging, 'passwd'), '/etc/passwd',
          '--ro-bind', join(staging, 'settings.toml'), '/sandbox/home/.tirion/config/user-settings.toml',
          '--ro-bind', join(staging, 'instructions'), '/sandbox/instructions',
          '--ro-bind', socketPath, '/sandbox/ollama.sock',
        ];
        const mountStart = argv.indexOf('--tmpfs');
        expect(argv.slice(mountStart, mountStart + privateMounts.length)).toEqual(privateMounts);
        expect(argv[argv.indexOf('--instructions-file') + 1]).toBe('/sandbox/instructions');
        expect(argv[argv.indexOf('--session-storage-dir') + 1]).toBe('/sandbox/session');
        expect(argv).not.toContain('--ephemeral');
        expect(argv).not.toContain('write_file');
        expect(argv[argv.indexOf('-c') + 1]).toContain("upstream.connect('/sandbox/ollama.sock')");
        expect(env).toMatchObject({ HOME: '/sandbox/home', TMPDIR: '/sandbox/scratch',
          TIRION_HOME: '/sandbox/home/.tirion', TIRION_OFFLINE: '1' });
        expect(argv.some((arg, index) => arg === '--ro-bind' &&
          argv[index + 1] === join(String(cwd), lockedPath) && argv[index + 2] === `/work/${lockedPath}`)).toBe(true);
        expect(spawn.mock.results[0]!.value).toMatchObject(typeof exit === 'number'
          ? { exitCode: exit, signalCode: null } : { exitCode: null, signalCode: exit });
        await expectSocketGone(socketPath);
      } finally {
        for (const result of spawn.mock.results) {
          if (result.type === 'return' && result.value.exitCode === null && result.value.signalCode === null) {
            result.value.kill('SIGKILL');
          }
        }
      }
    });
  }

  function nodeEdit(path: string, text: string, prompt: string, extra = '') {
    return `const { chmodSync, readFileSync, writeFileSync, symlinkSync } = require('node:fs');
      if (readFileSync(0, 'utf8') !== ${JSON.stringify(prompt)}) throw new Error('incorrect prompt');
      writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(text)});
      ${extra}
      process.stdout.write(${JSON.stringify(workerExit(production).stdout)});`;
  }

  function checkWriteback(driver: WorkerDriver, output: string): WorkerDriver {
    return async invocation => {
      const path = join(invocation.root, invocation.testPath);
      const metadata = await identity(path);
      const result = await driver(invocation);
      await expectFile(path, Buffer.from(output), metadata);
      return result;
    };
  }

  it('writes an additive test edit back in place and preserves the locked source', async () => {
    await withNodeDriver(nodeEdit(testPath, edited, testRequest.prompt), async driver => {
      const result = await runScopedTestEdit(testRequest,
        checkWriteback(checkUnchanged(driver, { [sourcePath]: source }), edited));
      expect(result.test).toBe(edited);
      expect(result.addedTests).toEqual(['boundary']);
      expect(result.sessionId).toBe(production.session_id);
      expect(result.after).not.toBe(result.before);
    });
  });

  it('writes a scoped source edit back in place and preserves the accepted test', async () => {
    const lockedFiles = { ...files, [testPath]: edited };
    const acceptedTreeDigest = await withTestWorkspace(lockedFiles, testPath, async workspace => workspace.acceptedDigest);
    const testDiffDigest = sha256(edited);
    const start = source.indexOf('n <= 5');
    const scope = { symbol: 'threshold', span: { start, end: start + 'n <= 5'.length } };
    const prompt = 'Fix the threshold boundary without editing the locked test.';
    await withNodeDriver(nodeEdit(sourcePath, fixed, prompt), async driver => {
      const result = await runScopedSourceEdit({ files: lockedFiles, sourcePath, testPath, acceptedTreeDigest,
        testDiffDigest, scope, timeoutMs: testRequest.timeoutMs, prompt,
      }, checkWriteback(checkUnchanged(driver, { [testPath]: edited }), fixed));
      expect(result.source).toBe(fixed);
      expect(result.testDiffDigest).toBe(testDiffDigest);
      expect(result.repairDiffDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(result.sessionId).toBe(production.session_id);
      expect(result.after).not.toBe(result.before);
    }, { lockedPath: testPath });
  });

  it('splices single-tool scoped replacePath over replaceSpan with num_ctx=8192 and preserves surrounding bytes', async () => {
    await withTemp(async dir => {
      const executable = await fakeTirion(dir);
      const stateDir = join(dir, 'state');
      const socketPath = join(dir, 'ollama.sock');
      const replacePath = 'safety-net-replace.ts';
      const lockedFiles = { ...files, [testPath]: edited };
      const acceptedTreeDigest = await withTestWorkspace(lockedFiles, testPath, async workspace => workspace.acceptedDigest);
      const testDiffDigest = sha256(edited);
      const start = source.indexOf('n <= 5');
      const scope = { symbol: 'threshold', span: { start, end: start + 'n <= 5'.length } };
      const sourceLines = source.trimEnd().split('\n');
      const fixedLines = fixed.trimEnd().split('\n');
      const targetLineNumber = sourceLines.findIndex(line => line.includes('n <= 5')) + 1;
      const replacementLine = fixedLines[targetLineNumber - 1]!;
      const prompt = 'Replace targetLines only.';
      let seenSettings = '';
      let seenInstructions = '';
      let seenArgv: readonly string[] = [];
      const makeDriver = (script: string) => {
        const spawn = vi.fn<NonNullable<TirionLoopbackOptions['spawn']>>((_file, argv, opts) => {
          const staging = dirname(String(opts.cwd));
          seenSettings = readFileSync(join(staging, 'settings.toml'), 'utf8');
          seenInstructions = readFileSync(join(staging, 'instructions'), 'utf8');
          seenArgv = argv;
          return spawnChild(process.execPath, ['--input-type=commonjs', '-e', script], opts);
        });
        return createTirionLoopbackDriver({ executable, model, stateDir, socketPath, spawn });
      };
      const result = await runScopedSourceEdit({
        files: lockedFiles, sourcePath, testPath, replacePath, replaceSpan: { startLine: targetLineNumber, endLine: targetLineNumber },
        acceptedTreeDigest, testDiffDigest, scope, timeoutMs: testRequest.timeoutMs, prompt,
      }, checkWriteback(checkUnchanged(makeDriver(nodeEdit(replacePath, `${replacementLine}\n`, prompt)), { [testPath]: edited }), fixed));
      expect(result.source).toBe(fixed);
      expect(seenSettings).toContain('num_ctx = 8192');
      expect(seenSettings).toContain('keep_alive = "5m"');
      expect(seenInstructions).toContain(`Create ONLY ${replacePath}`);
      expect(seenInstructions).toContain('NEVER call read_slice');
      expect(seenArgv.filter((arg, index) => seenArgv[index - 1] === '--allow-tool')).toEqual(['apply_patch']);
      expect(seenArgv.some((arg, index) => arg === '--ro-bind' && seenArgv[index + 2] === `/work/${sourcePath}`)).toBe(true);

      // Unchanged replacement line fails closed as EMPTY_DIFF.
      await expect(runScopedSourceEdit({
        files: lockedFiles, sourcePath, testPath, replacePath, replaceSpan: { startLine: targetLineNumber, endLine: targetLineNumber },
        acceptedTreeDigest, testDiffDigest, scope, timeoutMs: testRequest.timeoutMs, prompt,
      }, checkUnchanged(makeDriver(nodeEdit(replacePath, `${sourceLines[targetLineNumber - 1]!}\n`, prompt)), lockedFiles)))
        .rejects.toThrow('EMPTY_DIFF');

      // Stray file alongside replacePath fails closed as UNAUTHORIZED_DIFF.
      await expect(runScopedSourceEdit({
        files: lockedFiles, sourcePath, testPath, replacePath, replaceSpan: { startLine: targetLineNumber, endLine: targetLineNumber },
        acceptedTreeDigest, testDiffDigest, scope, timeoutMs: testRequest.timeoutMs, prompt,
      }, checkUnchanged(makeDriver(nodeEdit(replacePath, `${replacementLine}\n`, prompt, "writeFileSync('stray.ts', 'nope');")), lockedFiles)))
        .rejects.toThrow('UNAUTHORIZED_DIFF');

      // Missing or whitespace-only replacePath fails closed as EMPTY_DIFF.
      await expect(runScopedSourceEdit({
        files: lockedFiles, sourcePath, testPath, replacePath, replaceSpan: { startLine: targetLineNumber, endLine: targetLineNumber },
        acceptedTreeDigest, testDiffDigest, scope, timeoutMs: testRequest.timeoutMs, prompt,
      }, checkUnchanged(makeDriver(`process.stdout.write(${JSON.stringify(JSON.stringify(production))});`), lockedFiles)))
        .rejects.toThrow('EMPTY_DIFF');
      await expect(runScopedSourceEdit({
        files: lockedFiles, sourcePath, testPath, replacePath, replaceSpan: { startLine: targetLineNumber, endLine: targetLineNumber },
        acceptedTreeDigest, testDiffDigest, scope, timeoutMs: testRequest.timeoutMs, prompt,
      }, checkUnchanged(makeDriver(nodeEdit(replacePath, '   \n\n', prompt)), lockedFiles)))
        .rejects.toThrow('EMPTY_DIFF');

      // Executable replacePath fails closed as UNAUTHORIZED_DIFF.
      await expect(runScopedSourceEdit({
        files: lockedFiles, sourcePath, testPath, replacePath, replaceSpan: { startLine: targetLineNumber, endLine: targetLineNumber },
        acceptedTreeDigest, testDiffDigest, scope, timeoutMs: testRequest.timeoutMs, prompt,
      }, checkUnchanged(makeDriver(nodeEdit(replacePath, `${replacementLine}\n`, prompt, `chmodSync(${JSON.stringify(replacePath)}, 0o755);`)), lockedFiles)))
        .rejects.toThrow('UNAUTHORIZED_DIFF');

      // CRLF original preserves CRLF line endings and strips trailing newlines linearly.
      const crlfSource = source.replace(/\n/g, '\r\n');
      const crlfFixed = fixed.replace(/\n/g, '\r\n');
      const crlfFiles = { [sourcePath]: crlfSource, [testPath]: edited };
      const crlfDigest = await withTestWorkspace(crlfFiles, testPath, async workspace => workspace.acceptedDigest);
      const crlfStart = crlfSource.indexOf('n <= 5');
      const crlfResult = await runScopedSourceEdit({
        files: crlfFiles, sourcePath, testPath, replacePath, replaceSpan: { startLine: targetLineNumber, endLine: targetLineNumber },
        acceptedTreeDigest: crlfDigest, testDiffDigest,
        scope: { symbol: 'threshold', span: { start: crlfStart, end: crlfStart + 'n <= 5'.length } },
        timeoutMs: testRequest.timeoutMs, prompt,
      }, checkWriteback(checkUnchanged(makeDriver(nodeEdit(replacePath, `${replacementLine}\r\n\n\n`, prompt)), { [testPath]: edited }), crlfFixed));
      expect(crlfResult.source).toBe(crlfFixed);

      // Invalid replacePath / replaceSpan / appendPath combinations fail closed as UNSAFE_PATH.
      const baseDriver = makeDriver(nodeEdit(replacePath, `${replacementLine}\n`, prompt));
      const invalidInvocations: Array<Partial<WorkerInvocation>> = [
        { appendPath: 'safety-net-append.test.ts', replacePath, replaceSpan: { startLine: 1, endLine: 1 } },
        { replacePath },
        { replaceSpan: { startLine: 1, endLine: 1 } },
        { replacePath: 'nested/safety-net-replace.ts', replaceSpan: { startLine: 1, endLine: 1 } },
        { replacePath, replaceSpan: { startLine: 0, endLine: 1 } },
        { replacePath, replaceSpan: { startLine: 99, endLine: 99 } },
      ];
      for (const override of invalidInvocations) {
        await expect(runScopedSourceEdit({
          files: lockedFiles, sourcePath, testPath,
          acceptedTreeDigest, testDiffDigest, scope, timeoutMs: testRequest.timeoutMs, prompt,
        }, inv => baseDriver({ ...inv, ...override }))).rejects.toThrow('UNSAFE_PATH');
      }
    });
  });

  it('generates collision-free default append and replace paths for root and nested targets', () => {
    expect(defaultAppendTestPath('boundary.test.ts')).toBe('safety-net-append.test.ts');
    expect(defaultAppendTestPath('src/format/test.ts', {
      'src/format/safety-net-append.test.ts': '',
      'src/format/safety-net-append-1.test.ts': '',
    })).toBe('src/format/safety-net-append-2.test.ts');
    expect(defaultReplaceSourcePath('boundary.ts')).toBe('safety-net-replace.ts');
    expect(defaultReplaceSourcePath('src/format/index.ts', {
      'src/format/safety-net-replace.ts': '',
      'src/format/safety-net-replace-1.ts': '',
    })).toBe('src/format/safety-net-replace-2.ts');
  });

  it.each([
    ['a stray staging file', "writeFileSync('stray.ts', 'stray file');"],
    ['a stray staging symlink', `symlinkSync(${JSON.stringify(testPath)}, 'stray.ts');`],
    ['a staging edit to the locked sibling', `chmodSync(${JSON.stringify(sourcePath)}, 0o644);
      writeFileSync(${JSON.stringify(sourcePath)}, ${JSON.stringify(fixed)});
      chmodSync(${JSON.stringify(sourcePath)}, 0o444);`],
  ])('rejects %s without writing back', async (_kind, extra) => {
    await withNodeDriver(nodeEdit(testPath, edited, testRequest.prompt, extra), async driver => {
      await expect(runScopedTestEdit(testRequest, checkUnchanged(driver, files))).rejects.toThrow('UNAUTHORIZED_DIFF');
    });
  });

  it('rejects a successful child that left the target unchanged', async () => {
    await withNodeDriver(nodeEdit(testPath, original, testRequest.prompt), async driver => {
      await expect(runScopedTestEdit(testRequest, checkUnchanged(driver, files))).rejects.toThrow('EMPTY_DIFF');
    });
  });

  it('attaches only bounded redacted stderr to an EMPTY_DIFF error', async () => {
    const script = nodeEdit(testPath, original, testRequest.prompt, `
      process.stderr.write('patch left unchanged at ' + process.cwd() + '\\n');
      process.stderr.write('Authorization: Bearer private-fixture-value\\n');
      process.stderr.write('request sk-fixture-token failed\\n');
      process.stderr.write('x\\n'.repeat(16 * 1024) + 'truncated-sentinel');`);
    await withNodeDriver(script, async driver => {
      const error = await runScopedTestEdit(testRequest, checkUnchanged(driver, files)).catch((error: unknown) => error);
      expect(error).toMatchObject({ message: 'EMPTY_DIFF', cause: { stderr: expect.any(String) } });
      const { stderr } = (error as { cause: { stderr: string } }).cause;
      expect(stderr).toContain('patch left unchanged at [path]');
      expect(stderr).toContain('request [redacted credential] failed');
      expect(stderr).not.toMatch(/safety-net-staged-|private-fixture-value|sk-fixture-token|truncated-sentinel/);
      expect(Buffer.byteLength(stderr)).toBeLessThanOrEqual(16 * 1024);
    });
  });

  it.each([
    { reason: 'a socket inside the canonical root', inside: 'socket', error: 'UNSAFE_WORKER_STATE' },
    { reason: 'a state directory inside the canonical root', inside: 'state', error: 'UNSAFE_WORKER_STATE' },
    { reason: 'an invalid timeout', override: { timeoutMs: 0 }, error: 'INVALID_WORKER_BUDGET' },
    { reason: 'an unsafe target path', override: { testPath: '../subject.test.ts' }, error: 'UNSAFE_PATH' },
    { reason: 'a missing target', override: { testPath: 'missing.test.ts' }, error: 'UNSAFE_PATH' },
  ])('rejects $reason before spawning', async ({ inside, override, error }) => {
    await withTemp(async dir => {
      const executable = await fakeTirion(dir);
      const spawn = vi.fn<NonNullable<TirionLoopbackOptions['spawn']>>();
      await withTestWorkspace(files, testPath, async ({ root }) => {
        const socketPath = join(inside === 'socket' ? root : dir, 'ollama.sock');
        const stateDir = join(inside === 'state' ? root : dir, 'state');
        const driver = createTirionLoopbackDriver({ executable, model, socketPath, stateDir, spawn });
        const invocation = { root, testPath, prompt: testRequest.prompt, timeoutMs: testRequest.timeoutMs, ...override };
        await expect(checkUnchanged(driver, files)(invocation)).rejects.toThrow(error);
        expect(spawn).not.toHaveBeenCalled();
        await expectSocketGone(socketPath);
      });
    });
  });

  it('aborts a running child after it signals readiness and removes the socket', async () => {
    const abort = new AbortController();
    await withNodeDriver("process.stdout.write('ready'); setInterval(() => {}, 1000);", async driver => {
      await expect(runScopedTestEdit(testRequest, checkUnchanged(driver, files))).rejects.toThrow('WORKER_ABORTED');
    }, { abort, exit: 'SIGKILL' });
  });

  it('keeps a bounded redacted stderr diagnostic on failure without publishing worker output', async () => {
    const script = `process.stderr.write('launch failed at ' + process.cwd() + '\\n');
      process.stderr.write('Authorization: Bearer sensitive-fixture-value\\n');
      process.stderr.write('request sk-fixture-token failed\\n');
      process.stderr.write('x'.repeat(100) + '\\n'.repeat(32 * 1024) + 'truncated-sentinel');
      process.exitCode = 7;`;
    await withNodeDriver(script, async driver => {
      const error = await runScopedTestEdit(testRequest, checkUnchanged(driver, files)).catch((error: unknown) => error);
      expect(error).toMatchObject({ message: 'WORKER_EXIT', cause: { stderr: expect.any(String) } });
      const { stderr } = (error as { cause: { stderr: string } }).cause;
      expect(stderr).toContain('launch failed at [path]');
      expect(stderr).toContain('request [redacted credential] failed');
      expect(stderr).not.toMatch(/safety-net-staged-|sensitive-fixture-value|sk-fixture-token|truncated-sentinel/);
      expect(Buffer.byteLength(stderr)).toBeLessThanOrEqual(16 * 1024);
    }, { exit: 7 });
  });

  it.each([
    { reason: 'timer expiry', script: 'setInterval(() => {}, 1000);', timeoutMs: 150, exit: 'SIGKILL', error: 'WORKER_TIMEOUT' },
    { reason: 'exit 143', script: 'process.exitCode = 143;', exit: 143, error: 'WORKER_TIMEOUT' },
    { reason: 'oversized stdout', script: "process.stdout.write('x'.repeat(256 * 1024 + 1)); setInterval(() => {}, 1000);",
      exit: 'SIGKILL', error: 'MALFORMED_WORKER_RESULT' },
    { reason: 'nonzero exit', script: 'process.exitCode = 7;', exit: 7, error: 'WORKER_EXIT' },
  ] as const)('reports $error on $reason and removes the socket', async ({ script, timeoutMs, exit, error }) => {
    await withNodeDriver(script, async driver => {
      await expect(runScopedTestEdit({ ...testRequest, timeoutMs: timeoutMs ?? testRequest.timeoutMs }, checkUnchanged(driver, files)))
        .rejects.toThrow(error);
    }, { exit });
  });
});

describe.runIf(canRunRealBwrap)('real bwrap + Tirion against mock Ollama (no cloud or live Ollama)', () => {
  // A cold Tirion startup can take several seconds even though Ollama is mocked.
  const realTestRequest = { ...testRequest, timeoutMs: 15_000 };
  const realTestTimeout = 20_000;

  it('applies the documented patch shape on the first call with zero tool errors', async () => {
    const mock = scriptedEdit(testPath, original, edited);
    await withRealDriver(mock.handler, async ({ driver, assertStopped }) => {
      const result = await runScopedTestEdit(realTestRequest, async invocation => {
        const exit = await driver(invocation);
        expect(JSON.parse(exit.stdout).tools).toMatchObject({ calls: 2, successes: 2, errors: 0, denials: 0 });
        return exit;
      });
      expect(mock.patchSchema).toMatchObject({ additionalProperties: false, required: ['operations'],
        properties: { operations: { items: { properties: { expected_sha256: { type: ['string', 'null'] } } } } } });
      expect(mock.patchSchema).not.toHaveProperty('properties.expected_sha256');
      expect(result.test).toBe(edited);
      expect(result.before).not.toBe(result.after);
      expect(result.addedTests).toEqual(['boundary']);
      expect(validateTestEdit(original, result.test, testRequest.publicModule, testRequest.publicSymbol)).toEqual(['boundary']);
      expect(result.sessionId).toMatch(/\S/);
      expect(mock.sent).toEqual(['read_slice', 'apply_patch']);
      await assertStopped();
    }, { onInstructions: instructions => {
      const example = instructions.match(/call apply_patch with (\{[^\n]+\}) and omit then_run/)?.[1];
      expect(example).toBeDefined();
      expect(JSON.parse(example!)).toEqual({ operations: [{ ...mock.patchArgs.operations[0],
        search: '<exact existing lines>', replace: '<replacement lines>' }] });
    } });
  }, realTestTimeout);

  it('runs a scoped source edit through workspace.verify and validateSourceEdit', async () => {
    const lockedFiles = { ...files, [testPath]: edited };
    const acceptedTreeDigest = await withTestWorkspace(lockedFiles, testPath, async workspace => workspace.acceptedDigest);
    const start = source.indexOf('n <= 5');
    const scope = { symbol: 'threshold', span: { start, end: start + 'n <= 5'.length } };
    const testDiffDigest = sha256(edited);
    const mock = scriptedEdit(sourcePath, 'n <= 5', 'n < 5');
    await withRealDriver(mock.handler, async ({ driver, assertStopped }) => {
      const result = await runScopedSourceEdit({ files: lockedFiles, sourcePath, testPath, acceptedTreeDigest,
        testDiffDigest, scope, timeoutMs: realTestRequest.timeoutMs, prompt: 'Fix the threshold boundary without editing the locked test.',
      }, checkUnchanged(driver, { [testPath]: edited }));
      expect(result.source).toBe(fixed);
      expect(result.before).not.toBe(result.after);
      expect(result.testDiffDigest).toBe(testDiffDigest);
      expect(result.repairDiffDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(() => validateSourceEdit(source, result.source, scope)).not.toThrow();
      expect(mock.sent).toEqual(['read_slice', 'apply_patch']);
      await assertStopped();
    });
  }, realTestTimeout);

  it('reports EBUSY from the sandbox edit of a locked sibling and keeps both canonical files unchanged', async () => {
    const mock = scriptedEdit(sourcePath, 'n <= 5', 'n < 5');
    await withRealDriver(mock.handler, async ({ driver, assertStopped }) => {
      await expect(runScopedTestEdit(realTestRequest, checkUnchanged(driver, files))).rejects.toThrow(/EMPTY_DIFF|WORKER_EXIT|EBUSY/);
      expect(mock.sent).toEqual(['read_slice', 'apply_patch']);
      expect(mock.toolResults.some(result => /\bEBUSY\b|(?:device or )?resource busy|os error 16/i.test(result))).toBe(true);
      await assertStopped();
    });
  }, realTestTimeout);

  it.each(['file', 'symlink'] as const)('rejects a stray staging %s before writeback', async kind => {
    const mock = scriptedEdit(testPath, original, edited);
    // Inject staging contamination without enabling a model-driven shell or altering workspace policy.
    const onBeforeStagingVerification = vi.fn(async (root: string) => {
      expect(await readFile(join(root, testPath), 'utf8')).toBe(edited);
      const stray = join(root, 'stray.ts');
      if (kind === 'file') await writeFile(stray, 'stray file');
      else await symlink(testPath, stray);
    });
    await withRealDriver(mock.handler, async ({ driver, assertStopped }) => {
      await expect(runScopedTestEdit(realTestRequest, checkUnchanged(driver, files))).rejects.toThrow('UNAUTHORIZED_DIFF');
      expect(onBeforeStagingVerification).toHaveBeenCalledOnce();
      expect(mock.sent).toEqual(['read_slice', 'apply_patch']);
      await assertStopped();
    }, { onBeforeStagingVerification });
  }, realTestTimeout);

  it.each(['abort', 'process error'] as const)('cleans up the active bridge and child on %s', async reason => {
    const controller = new AbortController();
    const upstreamClosed = vi.fn();
    let interrupt: (() => void) | undefined;
    const mock = nativeOllama((_request, response) => {
      response.once('close', upstreamClosed);
      interrupt?.(); // Stop while the real Tirion process is waiting for a chat response.
    });
    await withRealDriver(mock, async ({ driver, killWorker, assertStopped }) => {
      interrupt = reason === 'abort' ? () => controller.abort() : killWorker;
      await expect(runScopedTestEdit(realTestRequest, checkUnchanged(driver, files)))
        .rejects.toThrow(reason === 'abort' ? 'WORKER_ABORTED' : 'WORKER_EXIT');
      await assertStopped();
      await expect.poll(() => upstreamClosed.mock.calls.length, { timeout: 500 }).toBe(1);
    }, { signal: controller.signal });
  }, realTestTimeout);

  it.each([
    {
      name: 'production-sized parse/test.ts (2,529 lines)',
      testFile: 'src/parse/test.ts',
      sourceFile: 'src/parse/index.ts',
      appendFile: 'src/parse/safety-net-append.test.ts',
      symbol: 'parse',
      blocks: 505,
      appendedTest: "it('rejects a prefixed numeric offset with X', () => {\n  expect(parse('q+07', \"X'7'\", 0)).toEqual(new Date('Invalid Date'));\n});\n",
      expectedTestId: 'rejects a prefixed numeric offset with X',
    },
    {
      name: 'production-sized format/test.ts (1,023 lines)',
      testFile: 'src/format/test.ts',
      sourceFile: 'src/format/index.ts',
      appendFile: 'src/format/safety-net-append.test.ts',
      symbol: 'format',
      blocks: 204,
      appendedTest: "it('preserves quoted multi-character long format tokens', () => {\n  expect(format(512994775000, \"'PP'\")).toBe('PP');\n});\n",
      expectedTestId: 'preserves quoted multi-character long format tokens',
    },
  ])('applies scoped append-only create_file edit on $name preserving every original byte', async scenario => {
    const largeLines = [
      "import { describe, expect, it } from 'vitest';",
      `import { ${scenario.symbol} } from './index.js';`,
      `describe('${scenario.symbol}', () => {`,
    ];
    for (let i = 0; i < scenario.blocks; i++) {
      largeLines.push(`  describe('group ${i}', () => {`);
      largeLines.push(`    it('case ${i}', () => {`);
      largeLines.push(`      expect(${i}).toBe(${i});`);
      largeLines.push('    });');
      largeLines.push('  });');
    }
    largeLines.push('});');
    const largeOriginal = `${largeLines.join('\n')}\n`;
    const largeFiles = {
      [scenario.testFile]: largeOriginal,
      [scenario.sourceFile]: `export function ${scenario.symbol}(..._args: unknown[]) { return ''; }\n`,
    };
    const sent: string[] = [];
    let advertisedTools: string[] = [];
    const handler = nativeOllama((body, response) => {
      if (sent.length === 0) {
        advertisedTools = body.tools?.map(tool => tool.function.name) ?? [];
        const call: NativeToolCall = {
          function: {
            name: 'apply_patch',
            arguments: { operations: [{ kind: 'create_file', path: scenario.appendFile, contents: scenario.appendedTest }] },
          },
        };
        sent.push('apply_patch');
        answerChat(response, body, call);
      } else {
        answerChat(response, body);
      }
    });
    await withRealDriver(handler, async ({ driver, assertStopped }) => {
      const result = await runScopedTestEdit({
        files: largeFiles,
        testPath: scenario.testFile,
        appendPath: scenario.appendFile,
        publicModule: './index.js',
        publicSymbol: scenario.symbol,
        prompt: 'Create append test.',
        timeoutMs: realTestRequest.timeoutMs,
      }, async invocation => {
        const exit = await driver(invocation);
        expect(JSON.parse(exit.stdout).tools).toMatchObject({ calls: 1, successes: 1, errors: 0, denials: 0 });
        await expect(lstat(join(invocation.root, scenario.appendFile))).rejects.toMatchObject({ code: 'ENOENT' });
        return exit;
      });
      expect(advertisedTools).toEqual(['apply_patch']);
      expect(sent).toEqual(['apply_patch']);
      expect(result.test.startsWith(largeOriginal)).toBe(true);
      expect(result.test).toBe(largeOriginal + scenario.appendedTest);
      expect(result.addedTests).toEqual([scenario.expectedTestId]);
      expect(validateTestEdit(largeOriginal, result.test, './index.js', scenario.symbol)).toEqual([scenario.expectedTestId]);
      await assertStopped();
    });
  }, realTestTimeout);

  it('rejects whitespace-only or missing append-only file as EMPTY_DIFF and keeps testPath read-only in bwrap', async () => {
    const appendFile = 'safety-net-append.test.ts';
    const sent: string[] = [];
    const handler = nativeOllama((body, response) => {
      if (sent.length === 0) {
        sent.push('apply_patch');
        answerChat(response, body, {
          function: {
            name: 'apply_patch',
            arguments: { operations: [{ kind: 'create_file', path: appendFile, contents: '   \n\t\n' }] },
          },
        });
      } else {
        answerChat(response, body);
      }
    });
    await withRealDriver(handler, async ({ driver, assertStopped }) => {
      await expect(runScopedTestEdit({ ...realTestRequest, appendPath: appendFile }, checkUnchanged(driver, files)))
        .rejects.toThrow('EMPTY_DIFF');
      await assertStopped();
    });
  }, realTestTimeout);

  it('rejects a stray file alongside appendPath and keeps canonical files unchanged', async () => {
    const appendFile = 'safety-net-append.test.ts';
    const sent: string[] = [];
    const handler = nativeOllama((body, response) => {
      if (sent.length === 0) {
        sent.push('apply_patch');
        answerChat(response, body, {
          function: {
            name: 'apply_patch',
            arguments: { operations: [{ kind: 'create_file', path: appendFile, contents: "test('boundary', () => expect(threshold(5)).toBe(false));\n" }] },
          },
        });
      } else {
        answerChat(response, body);
      }
    });
    const onBeforeStagingVerification = vi.fn(async (root: string) => {
      await writeFile(join(root, 'stray.ts'), 'stray');
    });
    await withRealDriver(handler, async ({ driver, assertStopped }) => {
      await expect(runScopedTestEdit({ ...realTestRequest, appendPath: appendFile }, checkUnchanged(driver, files)))
        .rejects.toThrow('UNAUTHORIZED_DIFF');
      expect(onBeforeStagingVerification).toHaveBeenCalledOnce();
      await assertStopped();
    }, { onBeforeStagingVerification });
  }, realTestTimeout);

  it('rejects a policy-violating spread syntax test authored in append-only mode', async () => {
    const appendFile = 'safety-net-append.test.ts';
    const sent: string[] = [];
    const handler = nativeOllama((body, response) => {
      if (sent.length === 0) {
        sent.push('apply_patch');
        answerChat(response, body, {
          function: {
            name: 'apply_patch',
            arguments: {
              operations: [{
                kind: 'create_file',
                path: appendFile,
                contents: "test('spread bad', () => expect(threshold(...[5])).toBe(false));\n",
              }],
            },
          },
        });
      } else {
        answerChat(response, body);
      }
    });
    await withRealDriver(handler, async ({ driver, assertStopped }) => {
      await expect(runScopedTestEdit({ ...realTestRequest, appendPath: appendFile }, driver))
        .rejects.toThrow('UNSUPPORTED_ASSERTION');
      await assertStopped();
    });
  }, realTestTimeout);
});

describe('loopback launch validation', () => {
  it.each([
    ['relative executable', { executable: 'tirion' }, 'UNSAFE_LAUNCH'],
    ['unapproved executable', { executable: '/usr/bin/true' }, 'UNSAFE_LAUNCH'],
    ['executable control characters', { executable: join(tmpdir(), 'invalid\n', 'tirion') }, 'UNSAFE_LAUNCH'],
    ['cloud model', { model: 'qwen3:8b-cloud' }, 'UNSAFE_OLLAMA_MODEL'],
    ['remote model URI', { model: 'https://example.invalid/model' }, 'UNSAFE_OLLAMA_MODEL'],
    ['model TOML injection', { model: `${model}"\n[fixture]\nvalue = "x` }, 'UNSAFE_OLLAMA_MODEL'],
    ['endpoint TOML injection', { ollamaTarget: 'http://127.0.0.1:11434/"\n[fixture]\nvalue = "x' }, 'UNSAFE_OLLAMA_TARGET'],
  ] as const)('rejects %s before spawning anything', async (_name, override, error) => {
    await withTemp(dir => withOllama(respondJson, async (ollamaTarget, calls) => {
      const executable = await fakeTirion(dir);
      const socketPath = join(dir, 'ollama.sock');
      const spawn = vi.fn(() => { throw new Error('unexpected spawn'); });
      await expect(async () => {
        const driver = createTirionLoopbackDriver({ executable, model, ollamaTarget,
          stateDir: join(dir, 'state'), socketPath, spawn, ...override });
        await runScopedTestEdit(testRequest, driver);
      }).rejects.toThrow(error);
      expect(spawn).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      await expectSocketGone(socketPath);
    }));
  });
});
