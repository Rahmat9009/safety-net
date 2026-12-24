import { spawn } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { validateTestEdit } from './test-policy.js';
import { validateWorkspaceRoot, withTestWorkspace } from './workspace.js';

export interface WorkerInvocation {
  root: string;
  testPath: string;
  appendPath?: string;
  replacePath?: string;
  replaceSpan?: { startLine: number; endLine: number };
  prompt: string;
  timeoutMs: number;
}
export interface WorkerExit { code: number | null; stdout: string }
export type WorkerDriver = (invocation: WorkerInvocation) => Promise<WorkerExit>;

export function defaultAppendTestPath(testPath: string, existingPaths?: Readonly<Record<string, unknown>>): string {
  const dir = dirname(testPath);
  const prefix = dir === '.' ? '' : `${dir}/`;
  const base = `${prefix}safety-net-append.test.ts`;
  if (!existingPaths || !Object.hasOwn(existingPaths, base)) return base;
  for (let index = 1; ; index++) {
    const candidate = `${prefix}safety-net-append-${index}.test.ts`;
    if (!Object.hasOwn(existingPaths, candidate)) return candidate;
  }
}

export function defaultReplaceSourcePath(sourcePath: string, existingPaths?: Readonly<Record<string, unknown>>): string {
  const dir = dirname(sourcePath);
  const prefix = dir === '.' ? '' : `${dir}/`;
  const base = `${prefix}safety-net-replace.ts`;
  if (!existingPaths || !Object.hasOwn(existingPaths, base)) return base;
  for (let index = 1; ; index++) {
    const candidate = `${prefix}safety-net-replace-${index}.ts`;
    if (!Object.hasOwn(existingPaths, candidate)) return candidate;
  }
}
const result = z.object({ schema_version: z.literal(1), exit_code: z.literal(0),
  outcome: z.object({ status: z.literal('completed') }), session_id: z.string().min(1).max(200) });
const maxOutput = 256 * 1024;
export const DEFAULT_WORKER_TIMEOUT_MS = 1_200_000;
export const MAX_WORKER_TIMEOUT_MS = 2 ** 31 - 1; // Node's maximum timer delay.
export const validWorkerTimeout = (ms: number) => Number.isSafeInteger(ms) && ms >= 1 && ms <= MAX_WORKER_TIMEOUT_MS;
const nonBlank = z.string().refine(value => value.trim().length > 0);
const productionResult = result.extend({
  sandbox_degraded: z.literal(false), approval_bypass: z.literal(false),
  tools: z.object({ denials: z.literal(0) }),
  permissions: z.object({ mode: z.literal('fail-on-ask') }),
  provider: nonBlank, effective_model: nonBlank,
});

export function validateProductionWorkerResult(exit: WorkerExit): string {
  if (exit.code !== 0) throw new Error('WORKER_EXIT');
  let decoded: unknown;
  try {
    if (Buffer.byteLength(exit.stdout) > maxOutput) throw new Error();
    decoded = JSON.parse(exit.stdout);
  } catch { throw new Error('MALFORMED_WORKER_RESULT'); }
  const parsed = productionResult.safeParse(decoded);
  if (!parsed.success) throw new Error('MALFORMED_WORKER_RESULT');
  return parsed.data.session_id;
}

/** Offline Linux transport. No home, host credentials, external network or writable verifier state. */
export function createTirionDriver(executable: string): WorkerDriver {
  return async ({ root, testPath, prompt, timeoutMs }) => {
    await validateWorkspaceRoot(root);
    if (!isAbsolute(executable) || basename(executable) !== 'tirion' || !/^[\w./-]+$/.test(executable) ||
      !/^[\w.-]+(?:\/[\w.-]+)*$/.test(testPath) || testPath.split('/').some(part => part.startsWith('.'))) {
      throw new Error('UNSAFE_LAUNCH');
    }
    const bin = await realpath(executable);
    if (!(await lstat(bin)).isFile()) throw new Error('UNSAFE_LAUNCH');
    const test = `/work/${testPath}`;
    const scratch = '/scratch'; // Private mount inside the sandbox, not the host temp directory.
    const argv = ['--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
      '--symlink', 'usr/lib64', '/lib64', '--dev', '/dev', '--proc', '/proc', '--tmpfs', scratch,
      '--ro-bind', bin, '/tirion', '--ro-bind', root, '/work', '--bind', join(root, testPath), test,
      '--chdir', '/work', '--', '/tirion', '--prompt', '-', '--cd', '/work', '--format', 'result-json',
      '--prompt-permission-mode', 'fail-on-ask', '--timeout', String(Math.ceil(timeoutMs / 1000)), '--ephemeral'];
    return new Promise((resolve, reject) => {
      const child = spawn('/usr/bin/bwrap', argv, { cwd: root, shell: false,
        env: { PATH: '/usr/bin:/bin', HOME: scratch, TMPDIR: scratch, LANG: 'C.UTF-8', TZ: 'UTC' },
        stdio: ['pipe', 'pipe', 'ignore'] });
      const chunks: Buffer[] = [];
      let length = 0;
      let failure: string | undefined;
      const stop = (reason: string) => { failure ??= reason; child.kill('SIGKILL'); };
      const timer = setTimeout(() => stop('WORKER_TIMEOUT'), timeoutMs);
      child.stdout.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > maxOutput) stop('WORKER_OUTPUT_LIMIT');
        else chunks.push(chunk);
      });
      child.stdin.on('error', () => stop('WORKER_STDIN_FAILED'));
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', code => {
        clearTimeout(timer);
        if (failure) reject(new Error(failure));
        else resolve({ code, stdout: Buffer.concat(chunks).toString('utf8') });
      });
      child.stdin.end(prompt, 'utf8');
    });
  };
}

export interface TestEditRequest {
  files: Readonly<Record<string, string>>;
  testPath: string;
  appendPath?: string;
  publicModule: string;
  publicSymbol: string;
  prompt: string;
  timeoutMs?: number;
}

export function runScopedTestEdit(request: TestEditRequest, driver: WorkerDriver) {
  const timeoutMs = request.timeoutMs ?? 900_000;
  if (!validWorkerTimeout(timeoutMs) || request.prompt.length > 32_768) {
    throw new Error('INVALID_WORKER_BUDGET');
  }
  return withTestWorkspace(request.files, request.testPath, async workspace => {
    const sessionId = await executeScopedWorker(driver, {
      root: workspace.root,
      testPath: request.testPath,
      ...(request.appendPath === undefined ? {} : { appendPath: request.appendPath }),
      prompt: request.prompt,
      timeoutMs,
    });
    const diff = await workspace.verify();
    const addedTests = validateTestEdit(request.files[request.testPath]!, diff.test, request.publicModule, request.publicSymbol);
    return { ...diff, addedTests, sessionId };
  });
}

export async function executeScopedWorker(driver: WorkerDriver, invocation: WorkerInvocation) {
  if (!validWorkerTimeout(invocation.timeoutMs) ||
      invocation.prompt.length > 32_768) throw new Error('INVALID_WORKER_BUDGET');
  const exit = await driver(invocation);
  if (exit.code !== 0) throw new Error('WORKER_EXIT');
  let decoded: unknown;
  try {
    if (Buffer.byteLength(exit.stdout) > maxOutput) throw new Error();
    decoded = JSON.parse(exit.stdout);
  } catch { throw new Error('MALFORMED_WORKER_RESULT'); }
  const parsed = result.safeParse(decoded);
  if (!parsed.success) throw new Error('MALFORMED_WORKER_RESULT');
  return parsed.data.session_id;
}
