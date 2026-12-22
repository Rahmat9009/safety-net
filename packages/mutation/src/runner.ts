import path from 'node:path';
import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, readFile } from 'node:fs/promises';
import { isSingleLinkFile } from './batch-files.js';
import { MutationBatchError, type MutationBatchIdentity, type MutationBatchStore } from './batch-store.js';
import type { NormalizedMutationReport } from './report.js';

const execFileAsync = promisify(nodeExecFile);

export interface StrykerConfigOpts {
  harnessDir: string;
  targetDir: string;
  mutateFiles: string[];
  tempDir: string;
  jsonReportPath: string;
  testRunner?: string;
  vitestConfigFile?: string;
  ignoreStatic?: boolean;
  concurrency?: number;
  coverageAnalysis?: 'off' | 'all' | 'perTest';
  timeoutMS?: number;
  safetyNetRoot?: string;
}

export function buildIsolatedStrykerConfig(opts: StrykerConfigOpts) {
  validateTargetDir(opts.targetDir);
  const root = opts.safetyNetRoot || process.cwd();
  const resolvedHarness = path.resolve(opts.harnessDir);
  const resolvedRoot = path.resolve(root);

  // Reject harnessDir located inside a node_modules walk-up of safety-net root
  const relative = path.relative(resolvedRoot, resolvedHarness);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    // harnessDir is outside safetyNetRoot, which is allowed or check if inside node_modules
  } else {
    // inside safetyNetRoot, check if it's within node_modules
    const parts = relative.split(path.sep);
    if (parts.includes('node_modules')) {
      throw new Error('harnessDir cannot be located inside a node_modules directory of safety-net root');
    }
  }

  const testRunner = opts.testRunner || 'vitest';
  const concurrency = opts.concurrency ?? 1;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('Invalid Stryker concurrency');

  return {
    $schema: './node_modules/@stryker-mutator/core/schema/stryker-schema.json',
    mutate: opts.mutateFiles,
    testRunner,
    concurrency,
    coverageAnalysis: opts.coverageAnalysis ?? 'perTest',
    reporters: ['json'],
    jsonReporter: {
      fileName: opts.jsonReportPath,
    },
    plugins: ['@stryker-mutator/vitest-runner'],
    tempDirName: opts.tempDir,
    ...(opts.vitestConfigFile !== undefined && { vitest: { configFile: opts.vitestConfigFile } }),
    ...(opts.ignoreStatic !== undefined && { ignoreStatic: opts.ignoreStatic }),
    timeoutMS: opts.timeoutMS || 60000,
  };
}

export type ExecFileFn = (
  file: string,
  args: string[],
  options: { timeout?: number; maxBuffer?: number; cwd?: string }
) => Promise<{ stdout: string; stderr: string }>;

function validateTargetDir(targetDir: string): void {
  if (!targetDir.trim() || targetDir.includes('\0')) throw new Error('Invalid targetDir');
}

export interface RunStrykerOpts {
  harnessDir: string;
  targetDir?: string;
  configPath: string;
  timeoutMs?: number;
  maxBuffer?: number;
}

export async function runStrykerWithHarness(
  opts: RunStrykerOpts,
  execFn: ExecFileFn = async (file, args, options) => {
    const res = await execFileAsync(file, args, { ...options,
      env: { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin` } });
    return { stdout: res.stdout, stderr: res.stderr };
  }
): Promise<{ success: boolean; stdout: string; stderr: string }> {
  const strykerBin = path.resolve(opts.harnessDir, 'node_modules', '.bin', 'stryker');
  if (opts.targetDir !== undefined) validateTargetDir(opts.targetDir);
  const args = ['run', opts.configPath];

  try {
    const result = await execFn(strykerBin, args, {
      cwd: opts.targetDir ?? opts.harnessDir,
      timeout: opts.timeoutMs || 120000,
      maxBuffer: opts.maxBuffer || 10 * 1024 * 1024,
    });
    return {
      success: true,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  } catch (err: unknown) {
    const errorObj = err as { stdout?: string; stderr?: string; message?: string };
    // Never expose raw secrets or stack traces if sensitive, but return stdout/stderr if available
    const stdout = errorObj.stdout || '';
    const stderr = errorObj.stderr || errorObj.message || 'Unknown error during Stryker execution';
    return {
      success: false,
      stdout,
      stderr,
    };
  }
}

export interface StrykerBatch extends MutationBatchIdentity {
  /** Create a fresh private workspace/report location each attempt, never reusing partial output. */
  prepare(attempt: number): Promise<RunStrykerOpts & { jsonReportPath: string; exec?: ExecFileFn }>;
}

export async function runStrykerBatches(store: MutationBatchStore, batches: readonly StrykerBatch[]): Promise<NormalizedMutationReport[]> {
  const seen = new Set<string>();
  for (const batch of batches) {
    const key = JSON.stringify([batch.caseId, batch.batchId]);
    if (seen.has(key)) throw new MutationBatchError('MUTATION_BATCH_CONFLICT');
    seen.add(key);
  }
  const results: NormalizedMutationReport[] = [];
  for (const { caseId, batchId, inputDigest, prepare } of batches) {
    results.push(await store.run({ caseId, batchId, inputDigest }, async attempt => {
      const { jsonReportPath, exec, ...options } = await prepare(attempt);
      const existing = await lstat(jsonReportPath).catch((error: unknown) => {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
        return undefined;
      });
      if (existing || !(await runStrykerWithHarness(options, exec)).success) throw new MutationBatchError('MUTATION_BATCH_FAILED');
      const stat = await lstat(jsonReportPath);
      if (!isSingleLinkFile(stat)) throw new MutationBatchError('MUTATION_BATCH_FAILED');
      return JSON.parse(await readFile(jsonReportPath, 'utf8')) as unknown;
    }));
  }
  return results;
}
