import path from 'node:path';
import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(nodeExecFile);

export interface StrykerConfigOpts {
  harnessDir: string;
  targetDir: string;
  mutateFiles: string[];
  tempDir: string;
  jsonReportPath: string;
  testRunner?: string;
  timeoutMS?: number;
  safetyNetRoot?: string;
}

export function buildIsolatedStrykerConfig(opts: StrykerConfigOpts) {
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

  return {
    $schema: './node_modules/@stryker-mutator/core/schema/stryker-schema.json',
    mutate: opts.mutateFiles,
    testRunner,
    reporters: ['json'],
    jsonReporter: {
      fileName: opts.jsonReportPath,
    },
    plugins: ['@stryker-mutator/vitest-runner'],
    tempDir: opts.tempDir,
    timeoutMS: opts.timeoutMS || 60000,
  };
}

export type ExecFileFn = (
  file: string,
  args: string[],
  options: { timeout?: number; maxBuffer?: number; cwd?: string }
) => Promise<{ stdout: string; stderr: string }>;

export interface RunStrykerOpts {
  harnessDir: string;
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
  const args = ['run', opts.configPath];

  try {
    const result = await execFn(strykerBin, args, {
      cwd: opts.harnessDir,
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
