import { spawn, type SpawnOptions } from 'node:child_process';
import { constants } from 'node:fs';
import { access, chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { z } from 'zod';
import { startOllamaBridge, validateOllamaModel, validateOllamaTarget } from './ollama-bridge.js';
import { validateProductionWorkerResult, validWorkerTimeout, type WorkerDriver, type WorkerExit, type WorkerInvocation } from './worker.js';
import { validateWorkspaceRoot } from './workspace.js';
import { commitWriteback, isMissing, persistRecord, recoverWriteback, sha256, type WritebackHooks } from './writeback.js';

const maxTreeBytes = 8 * 1024 * 1024;
const maxStderrBytes = 16 * 1024;
type LoopbackExit = WorkerExit & { stderr?: string };
const safeTreePath = (name: string) => name.split('/').every(part =>
  part.length > 0 && !/[^\w.-]/.test(part) && !part.startsWith('.') &&
  !/^(node_modules|__snapshots__|credentials|secrets)$/i.test(part));
const unauthorized = () => new Error('UNAUTHORIZED_DIFF');
const under = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
const checkAbort = (signal?: AbortSignal) => { if (signal?.aborted) throw new Error('WORKER_ABORTED'); };

type Identity = { dev: number; ino: number; mode: number; nlink: number };
type Entry = Identity & { hash: string; bytes?: Buffer };
type Tree = Map<string, Entry>;

async function snapshot(root: string): Promise<Tree> {
  const tree: Tree = new Map();
  let total = 0;
  async function walk(name: string) {
    if (tree.size >= 4096 || (name !== '.' && !safeTreePath(name))) throw unauthorized();
    const path = join(root, name);
    const stat = await lstat(path);
    const { dev, ino, mode, nlink } = stat;
    const identity = { dev, ino, mode, nlink };
    if (stat.isDirectory()) {
      tree.set(name, { ...identity, hash: 'directory' });
      // Match workspace.ts: depth-first, with each directory sorted by UTF-16 code units.
      for (const child of (await readdir(path)).sort((a, b) => a < b ? -1 : Number(a > b))) await walk(name === '.' ? child : `${name}/${child}`);
      return;
    }
    if (!stat.isFile() || nlink !== 1 || (total += stat.size) > maxTreeBytes) throw unauthorized();
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await fd.stat();
      if (!opened.isFile() || opened.dev !== dev || opened.ino !== ino || opened.mode !== mode || opened.nlink !== 1 ||
          opened.size !== stat.size) throw unauthorized();
      const bytes = Buffer.alloc(stat.size);
      for (let offset = 0; offset < bytes.length;) {
        const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw unauthorized();
        offset += bytesRead;
      }
      const last = await fd.stat();
      if (last.size !== stat.size || last.nlink !== 1 || last.mode !== mode || last.ctimeMs !== stat.ctimeMs) throw unauthorized();
      tree.set(name, { ...identity, hash: sha256(bytes), bytes });
    } finally { await fd.close(); }
  }
  await walk('.');
  return tree;
}

const treeDigest = (tree: Tree) => sha256(JSON.stringify([...tree].map(([name, { mode, hash }]) => [name, mode & 0o7777, hash])));

async function copyTree(root: string, tree: Tree) {
  for (const [name, { mode, bytes }] of tree) {
    const path = join(root, name);
    if (bytes) await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
    else await mkdir(path, { mode: 0o700 });
    if (bytes) await chmod(path, mode & 0o7777);
  }
  // Work top down while creating entries, then set directory modes from the leaves up.
  for (const [name, { mode, bytes }] of [...tree].reverse()) {
    if (!bytes) await chmod(join(root, name), mode & 0o7777);
  }
}

function verifyTree(before: Tree, after: Tree, target?: string) {
  if (before.size !== after.size) throw unauthorized();
  for (const [name, first] of before) {
    const last = after.get(name);
    if (!last || first.mode !== last.mode || Boolean(first.bytes) !== Boolean(last.bytes) ||
        (name !== target && (first.hash !== last.hash || first.dev !== last.dev || first.ino !== last.ino || first.nlink !== last.nlink))) {
      throw unauthorized();
    }
  }
}

async function checkedSnapshot(root: string) {
  try { return await snapshot(root); }
  catch (cause) { throw new Error('UNAUTHORIZED_DIFF', { cause }); }
}

function spliceLines(original: string, startLine: number, endLine: number, replacement: string): string {
  const lineStarts = [0];
  for (let index = 0; index < original.length; index++) {
    if (original[index] === '\n') lineStarts.push(index + 1);
  }
  const totalLines = original.endsWith('\n') ? lineStarts.length - 1 : lineStarts.length;
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine || endLine > totalLines) {
    throw new Error('UNSAFE_PATH');
  }
  const from = lineStarts[startLine - 1]!;
  const nextStart = lineStarts[endLine];
  const lineHasLf = nextStart !== undefined && original[nextStart - 1] === '\n';
  const lineHasCrLf = lineHasLf && nextStart! >= 2 && original[nextStart! - 2] === '\r';
  const lineEnding = lineHasCrLf ? '\r\n' : lineHasLf ? '\n' : '';
  const to = nextStart ?? original.length;
  let normalized = replacement.replace(/\r\n?/gu, '\n');
  while (normalized.endsWith('\n')) normalized = normalized.slice(0, -1);
  const formatted = lineEnding === '\r\n' ? normalized.replace(/\n/gu, '\r\n') : normalized;
  return original.slice(0, from) + formatted + lineEnding + original.slice(to);
}

async function validateInvocation({ root, testPath, appendPath, replacePath, replaceSpan, timeoutMs, prompt }: WorkerInvocation, stateDir: string) {
  if (!validWorkerTimeout(timeoutMs) || prompt.length > 32_768) {
    throw new Error('INVALID_WORKER_BUDGET');
  }
  if (!safeTreePath(testPath)) throw new Error('UNSAFE_PATH');
  if (appendPath !== undefined && replacePath !== undefined) throw new Error('UNSAFE_PATH');
  if (appendPath !== undefined && (!safeTreePath(appendPath) || appendPath === testPath || dirname(appendPath) !== dirname(testPath))) {
    throw new Error('UNSAFE_PATH');
  }
  if (replacePath !== undefined) {
    if (!safeTreePath(replacePath) || replacePath === testPath || dirname(replacePath) !== dirname(testPath) ||
        !replaceSpan || !Number.isSafeInteger(replaceSpan.startLine) || !Number.isSafeInteger(replaceSpan.endLine) ||
        replaceSpan.startLine < 1 || replaceSpan.endLine < replaceSpan.startLine) {
      throw new Error('UNSAFE_PATH');
    }
  } else if (replaceSpan !== undefined) {
    throw new Error('UNSAFE_PATH');
  }
  await validateWorkspaceRoot(root);
  if (under(resolve(stateDir), root)) throw new Error('UNSAFE_WORKER_STATE');
}

interface StagingHooks extends WritebackHooks {
  signal?: AbortSignal;
  onBeforeStagingVerification?: (root: string) => void | Promise<void>;
}

async function removeStaging(dir: string) {
  const remove = () => rm(dir, { recursive: true, force: true });
  try { await remove(); }
  catch (error) {
    if (!['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    // Verification can reject a staging tree whose directory permissions prevent disposal.
    async function unlock(path: string) {
      const stat = await lstat(path).catch(error => { if (!isMissing(error)) throw error; });
      if (!stat?.isDirectory()) return;
      if ((stat.mode & 0o700) !== 0o700) await chmod(path, 0o700);
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (entry.isDirectory()) await unlock(join(path, entry.name));
      }
    }
    await unlock(dir);
    await remove();
  }
}

async function stageEdit<T>(invocation: WorkerInvocation, tree: Tree,
  launch: (invocation: WorkerInvocation, stagedTree: Tree) => Promise<LoopbackExit>, hooks: StagingHooks,
  accept: (session: string, output: Buffer, digest: string) => Promise<T>) {
  const { root, testPath, appendPath, replacePath, replaceSpan } = invocation;
  const baseline = tree.get(testPath);
  if (!baseline?.bytes || (appendPath !== undefined && tree.has(appendPath)) ||
      (replacePath !== undefined && tree.has(replacePath))) throw new Error('UNSAFE_PATH');
  // mkdtemp creates the private (0700) parent atomically; the staged tree retains baseline modes.
  const dir = await mkdtemp(join(tmpdir(), 'safety-net-staged-'));
  const staged = join(dir, 'work');
  try {
    await copyTree(staged, tree);
    const before = await snapshot(staged);
    checkAbort(hooks.signal);
    const wallStart = Date.now();
    const monoStart = performance.now();
    const exit = await launch({ ...invocation, root: staged }, before);
    const timings = {
      wallClockDurationMs: Math.max(0, Math.round(Date.now() - wallStart)),
      monotonicDurationMs: Math.max(0, Math.round(performance.now() - monoStart)),
    };
    checkAbort(hooks.signal);
    let session: string;
    try { session = validateProductionWorkerResult(exit); }
    catch (error) {
      if (!(error instanceof Error)) throw error;
      const meta = extractLoopbackMeta(exit, undefined, timings);
      if (!exit.stderr && !Object.keys(meta).length) throw error;
      throw diagnosticError(error.message, exit.stderr ?? '', meta);
    }
    await hooks.onBeforeStagingVerification?.(staged);
    checkAbort(hooks.signal);
    const after = await checkedSnapshot(staged);
    let outputBytes: Buffer;
    let outputTreeDigest: string;
    if (appendPath !== undefined && after.has(appendPath)) {
      const appended = after.get(appendPath)!;
      if (!appended.bytes || appended.nlink !== 1 || (appended.mode & 0o111) !== 0) throw unauthorized();
      const withoutAppended = new Map(after);
      withoutAppended.delete(appendPath);
      verifyTree(before, withoutAppended);
      const appendedText = new TextDecoder('utf-8', { fatal: true }).decode(appended.bytes);
      if (!appendedText.trim()) {
        throw diagnosticError('EMPTY_DIFF', exit.stderr ?? '', extractLoopbackMeta(exit, undefined, { ...timings, workspaceBytesChanged: false }));
      }
      const needsNewline = baseline.bytes.length > 0 && baseline.bytes[baseline.bytes.length - 1] !== 0x0a;
      outputBytes = needsNewline
        ? Buffer.concat([baseline.bytes, Buffer.from('\n', 'utf8'), appended.bytes])
        : Buffer.concat([baseline.bytes, appended.bytes]);
      new TextDecoder('utf-8', { fatal: true }).decode(outputBytes);
      const combinedTree = new Map(before);
      combinedTree.set(testPath, { ...before.get(testPath)!, hash: sha256(outputBytes), bytes: outputBytes });
      outputTreeDigest = treeDigest(combinedTree);
    } else if (replacePath !== undefined && replaceSpan !== undefined) {
      if (!after.has(replacePath)) {
        verifyTree(before, after);
        throw diagnosticError('EMPTY_DIFF', exit.stderr ?? '', extractLoopbackMeta(exit, undefined, { ...timings, workspaceBytesChanged: false }));
      }
      const replaced = after.get(replacePath)!;
      if (!replaced.bytes || replaced.nlink !== 1 || (replaced.mode & 0o111) !== 0) throw unauthorized();
      const withoutReplaced = new Map(after);
      withoutReplaced.delete(replacePath);
      verifyTree(before, withoutReplaced);
      const replacedText = new TextDecoder('utf-8', { fatal: true }).decode(replaced.bytes);
      if (!replacedText.trim()) {
        throw diagnosticError('EMPTY_DIFF', exit.stderr ?? '', extractLoopbackMeta(exit, undefined, { ...timings, workspaceBytesChanged: false }));
      }
      const originalText = new TextDecoder('utf-8', { fatal: true }).decode(baseline.bytes);
      const spliced = spliceLines(originalText, replaceSpan.startLine, replaceSpan.endLine, replacedText);
      outputBytes = Buffer.from(spliced, 'utf8');
      if (baseline.hash === sha256(outputBytes)) {
        throw diagnosticError('EMPTY_DIFF', exit.stderr ?? '', extractLoopbackMeta(exit, undefined, { ...timings, workspaceBytesChanged: false }));
      }
      const combinedTree = new Map(before);
      combinedTree.set(testPath, { ...before.get(testPath)!, hash: sha256(outputBytes), bytes: outputBytes });
      outputTreeDigest = treeDigest(combinedTree);
    } else {
      verifyTree(before, after, testPath);
      const target = after.get(testPath)!;
      if (baseline.hash === target.hash) {
        throw diagnosticError('EMPTY_DIFF', exit.stderr ?? '', extractLoopbackMeta(exit, undefined, { ...timings, workspaceBytesChanged: false }));
      }
      // Fail here, not after writeback in workspace.verify(), if the edit is not valid UTF-8.
      new TextDecoder('utf-8', { fatal: true }).decode(target.bytes!);
      outputBytes = target.bytes!;
      outputTreeDigest = treeDigest(after);
    }
    verifyTree(tree, await checkedSnapshot(root));
    checkAbort(hooks.signal);
    return { exit: { code: exit.code, stdout: exit.stdout }, accepted: await accept(session, outputBytes, outputTreeDigest) };
  } finally { await removeStaging(dir); }
}

// The TCP listener exists only inside bwrap's network namespace. The only peer
// the relay can reach is the mounted Unix socket, which enforces the HTTP policy.
const relay = `
import select, socket, socketserver, subprocess, sys, threading

class Relay(socketserver.BaseRequestHandler):
    def handle(self):
        try:
            with socket.socket(socket.AF_UNIX) as upstream:
                upstream.connect('/sandbox/ollama.sock')
                peers = {self.request: upstream, upstream: self.request}
                readers = list(peers)
                while readers:
                    for source in select.select(readers, [], [])[0]:
                        data = source.recv(65536)
                        if data:
                            peers[source].sendall(data)
                        else:
                            readers.remove(source)
                            peers[source].shutdown(socket.SHUT_WR)
        except OSError:
            pass

with socketserver.ThreadingTCPServer(('127.0.0.1', 11434), Relay) as server:
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    sys.exit(subprocess.call(sys.argv[1:]))
`;

export interface TirionLoopbackOptions extends StagingHooks {
  executable: string; model: string; ollamaTarget?: string; socketPath?: string; stateDir: string;
  requireElf?: true;
  spawn?: (file: string, argv: readonly string[], options: SpawnOptions) => ReturnType<typeof spawn>;
}

async function resolveExecutable(executable: string) {
  if (!isAbsolute(executable) || resolve(executable) !== executable || basename(executable) !== 'tirion' ||
      /[^\w./-]/.test(executable)) throw new Error('UNSAFE_LAUNCH');
  try {
    const resolved = await realpath(executable);
    if (basename(resolved) !== 'tirion' || !(await lstat(resolved)).isFile()) throw new Error();
    await access(resolved, constants.X_OK);
    return resolved;
  } catch { throw new Error('UNSAFE_LAUNCH'); }
}

export async function resolveTirionElf(executable: string): Promise<string> {
  const resolved = await resolveExecutable(executable);
  const fd = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const magic = Buffer.alloc(4);
    if (!(await fd.stat()).isFile() || (await fd.read(magic, 0, magic.length, 0)).bytesRead !== magic.length ||
        !magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) throw new Error('TIRION_ELF_REQUIRED');
    return resolved;
  } finally { await fd.close(); }
}

function redactStderr(raw: Buffer, truncated: boolean): string {
  // Drop a partial last line rather than redacting a credential cut off mid-token.
  const complete = truncated ? raw.subarray(0, raw.lastIndexOf(0x0a) + 1) : raw;
  const redacted = stripVTControlCharacters(complete.toString('utf8')).replace(/\r\n?/g, '\n')
    .replace(/[^\P{C}\n\t]/gu, '')
    .replace(/^.*(?:authorization|cookie|token|api[-_ ]?key|password|secret|credentials?)["']?[\t ]*[:=].*$/gim, '[redacted credential]')
    .replace(/\b(?:Bearer|Basic)[\t ]+\S+|\b(?:sk[-_]|gh[pousr]_|github_pat_|AIza)[\w-]+/gi, '[redacted credential]')
    .replace(/(["'])(?:[A-Za-z]:[\\/]|\/)[^"'\n]*\1|(?:[A-Za-z]:[\\/]|\/)[^\s"'<>]+/g, '[path]');
  // Replacement markers can expand the text; cap the encoded diagnostic too.
  return new TextDecoder().decode(Buffer.from(redacted).subarray(0, maxStderrBytes), { stream: true });
}

export interface WorkerDiagnosticMeta {
  modelId?: string;
  toolNames?: string[];
  toolCounts?: { calls?: number; successes?: number; errors?: number; denials?: number };
  patchAttempted?: boolean;
  workspaceBytesChanged?: boolean;
  wallClockDurationMs?: number;
  monotonicDurationMs?: number;
  requestCount?: number;
  metadataRequestCount?: number;
}

const SAFE_TOOL_TOKEN = /^[a-zA-Z0-9_.:-]{1,64}$/u;

function extractLoopbackMeta(exit: LoopbackExit, defaultModel?: string, overrides: Partial<WorkerDiagnosticMeta> = {}): WorkerDiagnosticMeta {
  const toolNames = new Set<string>();
  if (exit.stderr) {
    for (const match of exit.stderr.matchAll(/^tool:\s*([a-zA-Z0-9_.:-]{1,64})\b/gmu)) {
      const name = match[1];
      if (name && SAFE_TOOL_TOKEN.test(name)) toolNames.add(name);
    }
  }
  let modelId = defaultModel;
  let toolCounts: WorkerDiagnosticMeta['toolCounts'];
  try {
    const parsed = JSON.parse(exit.stdout) as Record<string, unknown>;
    if (typeof parsed['effective_model'] === 'string' && parsed['effective_model'].trim()) {
      modelId = parsed['effective_model'].trim();
    }
    const tools = parsed['tools'];
    if (tools && typeof tools === 'object' && !Array.isArray(tools)) {
      const t = tools as Record<string, unknown>;
      const counts: NonNullable<WorkerDiagnosticMeta['toolCounts']> = {};
      for (const field of ['calls', 'successes', 'errors', 'denials'] as const) {
        const value = t[field];
        if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) counts[field] = value;
      }
      if (Object.keys(counts).length > 0) toolCounts = counts;
    }
  } catch { /* Non-JSON stdout is already handled as MALFORMED_WORKER_RESULT. */ }
  const sortedTools = [...toolNames].sort((a, b) => a.localeCompare(b)).slice(0, 16);
  const patchAttempted = overrides.patchAttempted ?? (sortedTools.includes('apply_patch') ? true : (toolCounts?.calls === 0 ? false : undefined));
  return {
    ...(modelId ? { modelId } : {}),
    ...(sortedTools.length > 0 ? { toolNames: sortedTools } : {}),
    ...(toolCounts ? { toolCounts } : {}),
    ...(patchAttempted !== undefined ? { patchAttempted } : {}),
    ...overrides,
  };
}

function diagnosticError(reason: string, stderr: string, meta?: WorkerDiagnosticMeta): Error {
  // Keep worker text out of canonical error messages, results and durable evidence.
  const cause = stderr || meta ? { ...(stderr ? { stderr } : {}), ...(meta ? { meta } : {}) } : undefined;
  return new Error(reason, cause ? { cause } : undefined);
}

function runChild(argv: string[], invocation: WorkerInvocation, options: TirionLoopbackOptions): Promise<LoopbackExit> {
  const { root, prompt, timeoutMs } = invocation;
  const { signal } = options;
  checkAbort(signal);
  const child = (options.spawn ?? spawn)('/usr/bin/bwrap', argv, {
    cwd: root, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin', HOME: '/sandbox/home', USER: 'worker', LOGNAME: 'worker', TMPDIR: '/sandbox/scratch',
      LANG: 'C.UTF-8', TZ: 'UTC', TIRION_HOME: '/sandbox/home/.tirion', TIRION_OFFLINE: '1' },
  });
  const wallStart = Date.now();
  const monoStart = performance.now();
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    const rawStderr = Buffer.alloc(maxStderrBytes);
    let stderrLength = 0;
    let stderrTruncated = false;
    let failure: string | undefined;
    const stop = (reason: string) => { failure ??= reason; child.kill('SIGKILL'); };
    const abort = () => stop('WORKER_ABORTED');
    const timer = setTimeout(() => stop('WORKER_TIMEOUT'), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout?.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (length > 256 * 1024) stop('MALFORMED_WORKER_RESULT');
      else chunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const bytes = chunk.copy(rawStderr, stderrLength);
      stderrLength += bytes;
      stderrTruncated ||= bytes < chunk.length;
    });
    // A child that exited before reading stdin can report EPIPE. Its exit status is authoritative.
    child.stdin?.on('error', error => { if ((error as NodeJS.ErrnoException).code !== 'EPIPE') stop('WORKER_EXIT'); });
    child.once('error', () => { failure ??= 'WORKER_EXIT'; });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      const stderr = redactStderr(rawStderr.subarray(0, stderrLength), stderrTruncated);
      const stdout = Buffer.concat(chunks).toString('utf8');
      const meta = extractLoopbackMeta({ code, stdout, stderr }, options.model, {
        wallClockDurationMs: Math.max(0, Math.round(Date.now() - wallStart)),
        monotonicDurationMs: Math.max(0, Math.round(performance.now() - monoStart)),
      });
      if (signal?.aborted) reject(diagnosticError('WORKER_ABORTED', stderr, meta));
      else if (failure) reject(diagnosticError(failure, stderr, meta));
      else if (code === 143) reject(diagnosticError('WORKER_TIMEOUT', stderr, meta));
      else resolve({ code, stdout, stderr });
    });
    child.stdin?.end(prompt, 'utf8');
  });
}

async function launchLoopback(invocation: WorkerInvocation, tree: Tree, options: TirionLoopbackOptions, bin: string, target: string) {
  const { root, testPath, appendPath, replacePath, replaceSpan, timeoutMs } = invocation;
  const dir = dirname(root);
  const socketPath = options.socketPath ?? join(dir, 'ollama.sock');
  const passwd = join(dir, 'passwd');
  const settings = join(dir, 'settings.toml');
  const instructions = join(dir, 'instructions');
  await writeFile(passwd, `worker:x:${process.getuid!()}:${process.getgid!()}:Scoped worker:/sandbox/home:/bin/false\n`, { flag: 'wx', mode: 0o600 });
  await writeFile(settings, `[service]
in_process = true
[provider_profiles.ollama]
service = "ollama"
base_url = "http://127.0.0.1:11434/api"
num_ctx = 8192
keep_alive = "5m"
[model_profiles.loopback]
provider_profile = "ollama"
base_model = "${options.model}"
stream_idle_timeout_ms = ${Math.max(600_000, timeoutMs)}
[roles]
build = "loopback"
`, { flag: 'wx', mode: 0o600 });
  const instructionsText = appendPath !== undefined
    ? `Create ONLY ${appendPath} in /work using apply_patch with {"operations":[{"kind":"create_file","path":"${appendPath}","contents":"<raw TypeScript test statements>"}]} and omit then_run.\n` +
      `Write ONLY raw, syntactically valid TypeScript Vitest test statements to be appended to ${testPath}.\n` +
      'Do NOT include Markdown code fences (```), import statements, surrounding file content, or extra closing braces like });, and do NOT edit any existing file.\n' +
      'Pass individual positional arguments directly (for example, fn(arg1, arg2)); NEVER wrap positional arguments in an array like fn([...]) or use spread syntax (...).\n' +
      'Always use JSON-compatible double-quoted string literals (for example, "\'x\'"); never use single-quoted string literals.\n' +
      'The ONLY available tool is apply_patch; NEVER call read_slice, shell, bash, write_file, list_dir, glob, or any other tool.\n' +
      'Reply "Done." only after apply_patch succeeds with a non-empty file.\n'
    : replacePath !== undefined && replaceSpan !== undefined
      ? `Create ONLY ${replacePath} in /work using apply_patch with {"operations":[{"kind":"create_file","path":"${replacePath}","contents":"<exact replacement TypeScript line(s) for targetLines>"}]} and omit then_run.\n` +
        `Write ONLY the exact replacement TypeScript line(s) for lines ${replaceSpan.startLine}-${replaceSpan.endLine} of ${testPath}, preserving exact behavior under the public contract.\n` +
        'Keep the declaration/indentation prefix and trailing punctuation of targetLines unchanged unless required by the authorized edit; do NOT include Markdown code fences (```), line numbers, unrelated surrounding lines, or suppression comments (NOSONAR, @ts-ignore, eslint-disable).\n' +
        'Do NOT edit any existing file.\n' +
        'The ONLY available tool is apply_patch; NEVER call read_slice, shell, bash, write_file, list_dir, glob, or any other tool.\n' +
        'Reply "Done." only after apply_patch succeeds with a non-empty file.\n'
      : `Edit only ${testPath} in /work. Available tools are ONLY read_slice and apply_patch; NEVER call shell or any other tool.\n` +
        `Read the file with read_slice first. Then call apply_patch with {"operations":[{"kind":"search_replace","path":"${testPath}",` +
        '"search":"<exact existing lines>","replace":"<replacement lines>","expected_sha256":null}]} and omit then_run. ' +
        'Only stop after apply_patch succeeds with a non-empty edit.\n' +
        'Calling any tool other than read_slice or apply_patch (for example, bash, shell, list_dir, or glob) is denied and fails this run.\n';
  await writeFile(instructions, instructionsText, { flag: 'wx', mode: 0o600 });
  checkAbort(options.signal);
  const bridge = await startOllamaBridge({ socketPath, target, model: options.model, timeoutMs });
  try {
    // The controller provisions a private attempt trace directory in bwrap's tmpfs, not in a host bind mount.
    const sessionDir = '/sandbox/session';
    const argv = ['--unshare-all', '--cap-drop', 'ALL', '--die-with-parent', '--new-session',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
      '--symlink', 'usr/lib64', '/lib64', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/sandbox', '--chmod', '0700', '/sandbox',
      '--dir', '/sandbox/home', '--chmod', '0700', '/sandbox/home',
      '--dir', '/sandbox/scratch', '--chmod', '0700', '/sandbox/scratch',
      '--dir', sessionDir, '--chmod', '0700', sessionDir, '--ro-bind', passwd, '/etc/passwd',
      '--ro-bind', settings, '/sandbox/home/.tirion/config/user-settings.toml', '--ro-bind', instructions, '/sandbox/instructions',
      '--ro-bind', socketPath, '/sandbox/ollama.sock', '--ro-bind', bin, '/tirion', '--bind', root, '/work'];
    const writablePath = appendPath ?? replacePath ?? testPath;
    for (const name of tree.keys()) {
      const parent = dirname(name);
      if (name !== '.' && name !== writablePath && !writablePath.startsWith(`${name}/`) &&
          (parent === '.' || writablePath.startsWith(`${parent}/`))) {
        argv.push('--ro-bind', join(root, name), `/work/${name}`);
      }
    }
    const allowTools = appendPath !== undefined || replacePath !== undefined
      ? ['--allow-tool', 'apply_patch']
      : ['--allow-tool', 'read_slice', '--allow-tool', 'apply_patch'];
    argv.push('--chdir', '/work', '--', '/usr/bin/python3', '-I', '-B', '-S', '-c', relay, '/tirion',
      '--prompt', '-', '--cd', '/work', '--instructions-file', '/sandbox/instructions', '--in-process',
      '--access', 'workspace', ...allowTools, '--no-subagents', '--no-memory-auto-save',
      '--max-model-requests', '8', '--max-output-tokens', '1024', '--format', 'result-json',
      '--prompt-permission-mode', 'fail-on-ask', '--timeout', String(Math.ceil(timeoutMs / 1000)), '--session-storage-dir', sessionDir);
    return await runChild(argv, invocation, options);
  } finally { await bridge.close(); }
}

export function createTirionLoopbackDriver(options: TirionLoopbackOptions): WorkerDriver {
  // Freeze the controller's selection across asynchronous launch validation.
  const config = { ...options };
  const target = config.ollamaTarget ?? 'http://127.0.0.1:11434';
  validateOllamaTarget(target);
  validateOllamaModel(config.model);
  return async invocation => {
    checkAbort(config.signal);
    const bin = await (config.requireElf ? resolveTirionElf : resolveExecutable)(config.executable);
    await validateInvocation(invocation, config.stateDir);
    if (config.socketPath && under(resolve(config.socketPath), invocation.root)) throw new Error('UNSAFE_WORKER_STATE');
    const location = { path: join(invocation.root, invocation.testPath), journalDir: config.stateDir };
    await recoverWriteback(location);
    const tree = await snapshot(invocation.root);
    const entry = tree.get(invocation.testPath);
    if (!entry?.bytes) throw new Error('UNSAFE_PATH');
    const { exit } = await stageEdit(invocation, tree, (staged, stagedTree) => launchLoopback(staged, stagedTree, config, bin, target),
      config, async (_session, output) => {
        await commitWriteback({ ...location, baseline: { dev: entry.dev, ino: entry.ino, mode: entry.mode,
          nlink: entry.nlink, sha256: entry.hash }, output }, config);
      });
    return exit;
  };
}

const digestSchema = z.string().length(64).regex(/^[a-f0-9]+$/);
const receiptSchema = z.object({ session_id: z.string().min(1).max(200), attemptId: z.string(),
  inputDigest: digestSchema, acceptedOutputDigest: digestSchema });
const attemptSchema = receiptSchema.extend({ root: z.string(), testPath: z.string(),
  dev: z.number().int().nonnegative(), ino: z.number().int().nonnegative(), receipt: receiptSchema.optional() });
export type TirionAttemptReceipt = z.infer<typeof receiptSchema>;
export type TirionAttempt = z.infer<typeof attemptSchema>;

export interface TirionAttemptLocation { stateDir: string; attemptId: string }
export interface DurableTirionEditInput extends TirionAttemptLocation { inputDigest: string; invocation: WorkerInvocation }
export interface DurableTirionEditOptions extends StagingHooks { launch: WorkerDriver }
const attemptPath = ({ stateDir, attemptId }: TirionAttemptLocation) => {
  if (!attemptId.trim() || attemptId.length > 200) throw new Error('INVALID_TIRION_ATTEMPT');
  return join(stateDir, `${sha256(attemptId)}.attempt.json`);
};

export async function readTirionAttempt(location: TirionAttemptLocation): Promise<TirionAttempt | undefined> {
  const path = attemptPath(location);
  let text: string;
  try { text = await readFile(path, 'utf8'); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
  const attempt = attemptSchema.parse(JSON.parse(text));
  if (attempt.attemptId !== location.attemptId || (attempt.receipt &&
      (['session_id', 'attemptId', 'inputDigest', 'acceptedOutputDigest'] as const).some(key => attempt[key] !== attempt.receipt?.[key]))) {
    throw new Error('INVALID_TIRION_ATTEMPT');
  }
  return attempt;
}

export async function runDurableTirionEdit(input: DurableTirionEditInput, options: DurableTirionEditOptions): Promise<TirionAttemptReceipt> {
  const { invocation, inputDigest, attemptId, stateDir } = input;
  const { root, testPath } = invocation;
  const statePath = attemptPath(input);
  const previous = await readTirionAttempt(input);
  if (previous && (previous.inputDigest !== inputDigest || previous.root !== root || previous.testPath !== testPath)) {
    throw new Error('TIRION_ATTEMPT_MISMATCH');
  }
  if (previous?.receipt) return previous.receipt;
  checkAbort(options.signal);
  await validateInvocation(invocation, stateDir);
  const location = { path: join(root, testPath), journalDir: stateDir };
  await recoverWriteback(location);
  const tree = await snapshot(root);
  const actual = treeDigest(tree);
  const entry = tree.get(testPath);
  if (!entry?.bytes) throw new Error('UNSAFE_PATH');
  const complete = async (checkpoint: TirionAttempt) => {
    const { session_id, acceptedOutputDigest } = checkpoint;
    const receipt = { session_id, attemptId, inputDigest, acceptedOutputDigest };
    await persistRecord(statePath, { ...checkpoint, receipt });
    return receipt;
  };
  // Writeback was synced and its journal removed, but the controller stopped before the receipt.
  if (previous?.acceptedOutputDigest === actual && previous.dev === entry.dev && previous.ino === entry.ino) return complete(previous);
  if (actual !== inputDigest) throw new Error('WORKER_INPUT_DIGEST_MISMATCH');

  const { accepted } = await stageEdit(invocation, tree, options.launch, options, async (session_id, output, acceptedOutputDigest) => {
    const { dev, ino, mode, nlink, hash } = entry;
    const checkpoint: TirionAttempt = { session_id, attemptId, inputDigest, acceptedOutputDigest, root, testPath, dev, ino };
    await persistRecord(statePath, checkpoint);
    checkAbort(options.signal);
    await commitWriteback({ ...location, baseline: { dev, ino, mode, nlink, sha256: hash }, output }, options);
    return complete(checkpoint);
  });
  return accepted;
}
