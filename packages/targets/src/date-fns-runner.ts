import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { materializeGitTree } from '@safety-net/integrations';
import type { ExecutionEnvironment } from '@safety-net/challenger';
import type { SuiteRun } from '@safety-net/mutation';
import { z } from 'zod';

const exec = promisify(execFile);
const bwrap = '/usr/bin/bwrap';
const maxOutput = 32 * 1024 * 1024;
const string = z.string();
const manifest = z.object({ version: string.optional(), scripts: z.record(string, string).default({}) });
const report = z.object({ success: z.boolean(), testResults: z.array(z.object({ name: string, assertionResults: z.array(z.object({
  title: string, fullName: string, status: string, failureMessages: z.array(string),
})) })) });
type RawAssertion = z.infer<typeof report>['testResults'][number]['assertionResults'][number];
type Assertion = RawAssertion & { id: string };

function nameAssertions(assertions: readonly RawAssertion[]): Assertion[] {
  const titleCounts = new Map<string, number>();
  for (const assertion of assertions) {
    titleCounts.set(assertion.title, (titleCounts.get(assertion.title) ?? 0) + 1);
  }
  const baseId = (item: RawAssertion) => titleCounts.get(item.title) === 1 ? item.title : item.fullName;
  const baseCounts = new Map<string, number>();
  for (const assertion of assertions) {
    const base = baseId(assertion);
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }
  const occurrences = new Map<string, number>();
  const named: Assertion[] = assertions.map(item => {
    const base = baseId(item);
    if (!base.trim() || baseCounts.get(base) === 1) return { ...item, id: base };
    const occurrence = (occurrences.get(base) ?? 0) + 1;
    occurrences.set(base, occurrence);
    return { ...item, id: `${base} [#${occurrence}]` };
  });
  const ids = named.map(item => item.id);
  if (!ids.every(id => id.trim()) || new Set(ids).size !== ids.length) {
    throw new Error('DATE_FNS_SUITE_UNVERIFIED');
  }
  return named;
}

const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
};

export async function readOutput(path: string) {
  // Do not follow an output symlink into the controller's host filesystem after the sandbox stops.
  if (await realpath(path) !== path) throw new Error('UNSAFE_TARGET_OUTPUT');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxOutput) throw new Error('INVALID_TARGET_OUTPUT');
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

export interface RunOptions {
  repoDir: string;
  targetRevision: string;
  workRoot: string;
  environment: ExecutionEnvironment;
  dependenciesDir?: string;
  harnessDir: string;
  deadline: number;
  commandTimeoutMs?: number;
  now?: () => number;
}

export function createTargetRunner(options: RunOptions) {
  const { repoDir, targetRevision, workRoot, harnessDir, environment } = options;
  const now = options.now ?? Date.now;
  const maxTime = options.commandTimeoutMs ?? 1_200_000;
  if (![repoDir, workRoot, harnessDir].every(isAbsolute) || !Number.isSafeInteger(options.deadline) ||
      !Number.isSafeInteger(maxTime) || maxTime < 1 || maxTime > 2 ** 31 - 1 ||
      !['linux', 'local-fixture'].includes(environment.isolation) || environment.timezone !== 'UTC' || environment.locale !== 'C.UTF-8') {
    throw new Error('INVALID_DATE_FNS_RUNNER');
  }
  const remaining = () => {
    const timeout = Math.min(maxTime, options.deadline - now());
    if (!Number.isSafeInteger(timeout) || timeout < 1) throw new Error('DATE_FNS_DEADLINE_EXPIRED');
    return timeout;
  };

  return async function withTarget<T>(run: (target: TargetRun) => Promise<T>, revision = targetRevision): Promise<T> {
    const repo = await realpath(repoDir);
    const realWork = await realpath(workRoot);
    if (inside(repo, realWork) || inside(realWork, repo)) throw new Error('OVERLAPPING_DATE_FNS_WORK_ROOT');
    const workStat = await stat(realWork);
    if (!workStat.isDirectory() || (workStat.mode & 0o022) !== 0 || workStat.uid !== process.getuid?.()) throw new Error('UNSAFE_DATE_FNS_WORK_ROOT');
    const dependencies = await realpath(options.dependenciesDir ?? join(repo, 'node_modules'));
    if (basename(dependencies) !== 'node_modules') throw new Error('UNSAFE_DATE_FNS_DEPENDENCIES');
    const scratch = await mkdtemp(join(realWork, 'date-fns-'));
    try {
      const root = join(scratch, 'project');
      const output = join(scratch, 'output');
      const temp = join(output, 'temp');
      await mkdir(root);
      await mkdir(temp, { recursive: true });
      const hosts = join(output, 'hosts');
      const nsswitch = join(output, 'nsswitch.conf');
      if (environment.isolation === 'linux') {
        // Vite resolves localhost for its test server without needing host /etc or external DNS.
        await writeFile(hosts, '127.0.0.1 localhost\n::1 localhost\n', { flag: 'wx' });
        await writeFile(nsswitch, 'hosts: files\n', { flag: 'wx' });
      }
      materializeGitTree(repo, revision, root);
      await symlink(dependencies, join(root, 'node_modules'), 'dir');
      const { scripts } = manifest.parse(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')));
      const vitest = manifest.parse(JSON.parse(await readFile(join(dependencies, 'vitest/package.json'), 'utf8')));
      const vitestMajor = Number(vitest.version?.split('.')[0]);
      if (!Number.isInteger(vitestMajor) || vitestMajor < 1) throw new Error('UNSUPPORTED_VITEST');
      const execute = async (file: string, args: string[], harness = false) => {
        const node = process.execPath;
        const nodeBin = dirname(node);
        const npmDir = join(node, '../../lib/node_modules/npm');
        const nodeMounts = inside('/usr', node) ? [] : ['--ro-bind', node, node,
          '--ro-bind-try', npmDir, npmDir, '--symlink', join(npmDir, 'bin/npx-cli.js'), join(nodeBin, 'npx'),
          '--symlink', join(npmDir, 'bin/npm-cli.js'), join(nodeBin, 'npm')];
        const env = { PATH: [join(root, 'node_modules/.bin'), dirname(node), '/usr/bin', '/bin'].join(delimiter),
          HOME: output, TMPDIR: temp, CI: 'true', TZ: environment.timezone, LANG: environment.locale, LC_ALL: environment.locale,
          npm_config_offline: 'true', npm_config_userconfig: '/dev/null', npm_config_globalconfig: join(output, 'empty-global.npmrc'),
          PACKAGE_OUTPUT_PATH: join(output, 'package'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
          // The pinned packaging script still runs both Babel passes, tsc, and package assembly.
          ...(file === '/usr/bin/bash' && args.length === 1 && args[0] === 'scripts/build/package.sh' ?
            { PACKAGE_SKIP_BEAUTIFY: '1', PACKAGE_SKIP_CDN: '1' } : {}) };
        const harnessDeps = harness ? await realpath(join(harnessDir, 'node_modules')) : undefined;
        if (harnessDeps && basename(harnessDeps) !== 'node_modules') throw new Error('UNSAFE_DATE_FNS_HARNESS');
        const argv = ['--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--ro-bind', '/usr', '/usr',
          '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev',
          ...nodeMounts, '--bind', scratch, scratch, '--ro-bind', dependencies, dependencies,
          '--ro-bind', hosts, '/etc/hosts', '--ro-bind', nsswitch, '/etc/nsswitch.conf',
          ...(harnessDeps && join(harnessDir, 'node_modules') !== dependencies ? ['--ro-bind', harnessDeps, join(harnessDir, 'node_modules')] : []),
          '--chdir', root, '--', file, ...args];
        try {
          const sandboxed = environment.isolation === 'linux';
          const { stdout, stderr } = await exec(sandboxed ? bwrap : file, sandboxed ? argv : args,
            { cwd: root, env, timeout: remaining(), maxBuffer: maxOutput, killSignal: 'SIGKILL' });
          return { passed: true, stdout, stderr };
        } catch (error) {
          if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'number' && error.code > 0) {
            return { passed: false,
              stdout: environment.isolation === 'local-fixture' && 'stdout' in error ? String(error.stdout) : '',
              stderr: environment.isolation === 'local-fixture' && 'stderr' in error ? String(error.stderr) : '' };
          }
          throw new Error('DATE_FNS_PROCESS_FAILED', { cause: error });
        }
      };
      return await run({ root, output, scripts, execute, vitestMajor, now });
    } finally { await rm(scratch, { recursive: true, force: true }); }
  };
}

interface TargetRun {
  root: string;
  output: string;
  scripts: Record<string, string>;
  execute(file: string, args: string[], harness?: boolean): Promise<{ passed: boolean; stdout: string; stderr: string }>;
  vitestMajor: number;
  now(): number;
}

export async function runVitest(target: TargetRun, input: Pick<SuiteRun, 'environment' | 'sourceTree' | 'testTree'> & {
  testPath: string; sourcePath: string; fullProject?: boolean; coverage?: boolean;
}) {
  const runId = randomUUID();
  const file = join(target.output, `${runId}.json`);
  const reports = join(target.output, runId);
  const startedAtMs = target.now();
  const { passed } = await target.execute(process.execPath, [join(target.root, 'node_modules/vitest/vitest.mjs'), 'run',
    '--no-cache', '--no-color', '--maxWorkers=1', '--no-file-parallelism',
    ...(target.vitestMajor < 3 ? ['--minWorkers=1'] : []),
    ...(target.vitestMajor >= 5 ? ['--no-fsModuleCache', '--configLoader=runner'] : []),
    '--reporter=json', `--outputFile=${file}`, ...(input.coverage ? ['--coverage', '--coverage.reporter=lcov',
      `--coverage.include=${input.sourcePath}`, `--coverage.reportsDirectory=${reports}`] : []),
    ...(input.fullProject ? [] : [input.testPath])]);
  const observed = report.parse(JSON.parse(await readOutput(file)));
  const scoped = observed.testResults.filter(suite => suite.name === join(target.root, input.testPath));
  if (observed.success !== passed || scoped.length !== 1 || (!input.fullProject && observed.testResults.length !== 1) ||
      !scoped[0]?.assertionResults.length) throw new Error('DATE_FNS_SUITE_UNVERIFIED');
  const named = nameAssertions(scoped[0].assertionResults);
  const run: SuiteRun & { startedAtMs: number } = { runId, startedAtMs, environment: input.environment, sourceTree: input.sourceTree,
    testTree: input.testTree, collected: named.map(item => item.id), executed: named.filter(item => ['passed', 'failed'].includes(item.status))
      .map(item => item.id), fullSuite: true, outcome: passed ? 'PASS' : 'FAIL' };
  return { run, failed: named.filter(item => item.status === 'failed'),
    lcov: input.coverage && passed ? await readOutput(join(reports, 'lcov.info')) : '' };
}

export type TargetWorkspace = Parameters<Parameters<ReturnType<typeof createTargetRunner>>[0]>[0];
