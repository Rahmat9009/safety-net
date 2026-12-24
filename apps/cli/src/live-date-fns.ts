import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { searchHistory } from '@safety-net/history';
import { RemoteError } from '@safety-net/integrations';
import { createLocalOllamaProvider, explicitlyFixed, ollamaOrigin, releaseLocalOllamaModel } from '@safety-net/orchestration';
import { createDateFnsAdapters, mapSonarIssuesToFindings, readDateFnsFindings } from '@safety-net/targets';
import { resolveTirionElf } from '@safety-net/workers';
import { z } from 'zod';
import { approvedCase, readCalibration } from './live-date-fns-calibration.js';
import { createDateFnsRemotes, DATE_FNS_PROJECT, DATE_FNS_REPO } from './live-date-fns-publication.js';
import { CliError, type Settings } from './options.js';
import { compareIssues, readPinnedInventory, type CaseOptions, type LivePorts, type ReadinessCheck } from './target.js';

const model = 'qwen3:4b-instruct-2507-q4_K_M';
const workerTimeoutMs = 20 * 60_000;
const environment = { timezone: 'UTC', locale: 'C.UTF-8', isolation: 'linux' } as const;
const tags = z.object({ models: z.array(z.object({ name: z.string() })) });
const exec = promisify(execFile);
const contains = (dir: string, path: string) => {
  const rel = relative(dir, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
};

function requireTarget(settings: Settings) {
  if (settings.mode !== 'live' || settings.target !== 'date-fns' || !settings.dateFns) {
    throw new CliError(3, 'LIVE_DATE_FNS_CONFIG_REQUIRED');
  }
  return settings.dateFns;
}

type Target = ReturnType<typeof requireTarget>;
const readGit = async (host: string, ...args: string[]) => (await exec('/usr/bin/git', ['-c', 'core.fsmonitor=false', ...args], {
  cwd: host, timeout: 5_000, env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
})).stdout.trimEnd();

export async function checkTargetHead({ repoDir, targetRevision }: Pick<Target, 'repoDir' | 'targetRevision'>) {
  const host = await realpath(repoDir).catch(() => { throw new CliError(3, 'DATE_FNS_CHECKOUT_UNAVAILABLE'); });
  const head = await readGit(host, 'rev-parse', '--verify', 'HEAD').catch(() => { throw new CliError(3, 'DATE_FNS_CHECKOUT_UNAVAILABLE'); });
  if (head !== targetRevision) throw new CliError(3, 'DATE_FNS_TARGET_REVISION_MISMATCH');
  return host;
}

async function checkCheckout(target: Target) {
  const host = await checkTargetHead(target);
  if (await readGit(host, 'rev-parse', '--show-toplevel') !== host ||
      await readGit(host, 'status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none')) {
    throw new CliError(3, 'DATE_FNS_CHECKOUT_NOT_PINNED_AND_CLEAN');
  }
  return host;
}

async function checkBwrap() {
  if (!(await lstat('/usr/bin/bwrap')).isFile()) throw new Error('BWRAP_REQUIRED');
  await access('/usr/bin/bwrap', constants.X_OK);
}

/** Dependencies can only be supplied by the host; JSON settings never load executable adapters. */
export function createDateFnsLivePorts({ env = process.env, fetch: transport = fetch, bwrap = checkBwrap, sleep = delay }:
  { env?: NodeJS.ProcessEnv; fetch?: typeof fetch; bwrap?: () => Promise<void>; sleep?: (ms: number) => Promise<void> } = {}): LivePorts {
  const remotes = createDateFnsRemotes(env, transport);
  const unreachable = (error: unknown): error is RemoteError =>
    error instanceof RemoteError && (error.reason === 'TRANSIENT' || error.reason === 'RATE_LIMITED');
  async function bestEffort<T>(read: () => Promise<T>) {
    try { return await read(); }
    catch (error) { if (!unreachable(error)) throw error; return undefined; }
  }
  async function checkRemoteMain(settings: Settings, target: Target) {
    const head = await bestEffort(() => remotes.github(settings).branchHead('main'));
    if (head !== undefined && head !== target.targetRevision) throw new CliError(3, 'DATE_FNS_REMOTE_MAIN_STALE');
  }
  async function discover(repoDir: string, targetRevision: string) {
    const sonar = remotes.sonar();
    for (let retries = 0; ; retries++) {
      try { return await readDateFnsFindings(sonar, { repoDir, targetRevision }); }
      catch (error) {
        if (!unreachable(error) || retries === 3) throw error;
        await sleep(Math.min(5_000, Math.max(250 * 2 ** retries, error.retryAfterMs ?? 0)));
      }
    }
  }
  const originFor = (target: Target) => ollamaOrigin(target.ollamaBaseUrl ?? env['OLLAMA_BASE_URL']);
  async function doctor(settings: Settings) {
    if (!settings.dateFns || settings.mode !== 'live' || settings.target !== 'date-fns') {
      return { ready: false, checks: [{ name: 'date-fns-config', ready: false, detail: 'Configure the pinned live date-fns target.' }] };
    }
    const target = settings.dateFns;
    const check = async (name: string, detail: string, run: () => Promise<unknown>): Promise<ReadinessCheck> => {
      const ready = await Promise.resolve().then(run).then(() => true, () => false);
      return { name, ready, detail };
    };
    const checks = await Promise.all([
      check('ollama', `Local Ollama with ${model} installed`, async () => {
        const response = await transport(new URL('/api/tags', originFor(target)), { redirect: 'error', signal: AbortSignal.timeout(5_000) });
        if (!response.ok || !tags.parse(await response.json()).models.some(entry => entry.name === model)) throw new Error('OLLAMA_MODEL_UNAVAILABLE');
      }),
      check('bubblewrap', 'Executable /usr/bin/bwrap', bwrap),
      check('tirion-elf', 'Executable Tirion ELF binary; shell shims are not supported', () => resolveTirionElf(target.tirionBin)),
      check('date-fns-checkout', 'Clean checkout at the pinned revision', () => checkCheckout(target)),
      ...(!target.snapshot || target.publication?.enabled ? [check('sonarcloud', 'SONAR_TOKEN is configured', async () => remotes.sonar())] : []),
      ...(target.publication?.enabled ? [check('github-app', 'GitHub App credentials and target workflow ID are configured',
        () => remotes.checkPublication(settings)), check('date-fns-remote-main', 'Remote main matches the pinned revision when reachable',
        () => checkRemoteMain(settings, target))] : []),
    ]);
    return { ready: checks.every(check => check.ready), checks };
  }

  async function inventoryFor(settings: Settings) {
    const target = requireTarget(settings);
    const { repoDir, targetRevision } = target;
    const includes = (key: string) => !settings.issueKeys.length || settings.issueKeys.includes(key);
    const stored = target.snapshot && await readPinnedInventory(target);
    if (stored && stored.issues.some(issue => issue.project !== DATE_FNS_PROJECT)) throw new CliError(5, 'INVENTORY_BINDING_MISMATCH');
    const selected = stored ? stored.issues.filter(issue => includes(issue.key)) : undefined;
    const findings = selected ? mapSonarIssuesToFindings({ repoDir, targetRevision, issues: selected }) :
      (await discover(repoDir, targetRevision)).filter(issue => includes(issue.issueKey));
    const calibration = await readCalibration(target.calibration, targetRevision);
    const cases = findings.map(finding => ({ finding, approval: approvedCase(finding, calibration.get(finding.issueKey)) }))
      .sort((a, b) => Number(!!b.approval) - Number(!!a.approval) || compareIssues(a.finding.issueKey, b.finding.issueKey));
    const mapped = new Set(findings.map(finding => finding.issueKey));
    const exclusions = [...new Set([...(selected?.map(issue => issue.key) ?? []), ...settings.issueKeys])].filter(key => !mapped.has(key))
      .map(issueKey => ({ issueKey, reason: 'UNMAPPED_FINDING' }));
    for (const { finding, approval } of cases) if (!approval) exclusions.push({ issueKey: finding.issueKey, reason: 'OWNER_SCOPE_REQUIRED' });
    exclusions.sort((a, b) => compareIssues(a.issueKey, b.issueKey));
    return { cases, exclusions, analysisId: stored ? stored.analysisId : undefined };
  }

  return {
    doctor,
    async inventory(settings) {
      const source = requireTarget(settings);
      await checkCheckout(source);
      const { cases, exclusions, analysisId } = await inventoryFor(settings);
      return { schemaVersion: 1, target: settings.target, revision: source.targetRevision, ...(analysisId ? { analysisId } : {}),
        candidates: cases.map(({ finding: { issueKey, filePath, symbol, rule } }) => ({ issueKey, filePath, symbol, rule })), exclusions };
    },
    async prepare({ settings, dbPath, deadline, isExcluded }) {
      const source = requireTarget(settings);
      if (source.publication?.enabled) await checkRemoteMain(settings, source);
      const [repoDir, executable] = await Promise.all([checkCheckout(source), resolveTirionElf(source.tirionBin)]);
      const { targetRevision, harnessDir } = source;
      const baseUrl = originFor(source).origin;
      const { cases } = await inventoryFor(settings);
      if (settings.issueKeys.some(key => !cases.some(({ finding }) => finding.issueKey === key) && !isExcluded?.(DATE_FNS_REPO, key))) {
        throw new CliError(5, 'DATE_FNS_ISSUE_NOT_MAPPED');
      }
      if (source.publication?.enabled !== false && source.snapshot && env['SONAR_TOKEN']?.trim()) {
        const sonar = remotes.sonar();
        const planned = cases.filter(({ finding }) => !settings.excludeIssueKeys.includes(finding.issueKey) &&
          !isExcluded?.(DATE_FNS_REPO, finding.issueKey)).slice(0, settings.maxCases);
        await bestEffort(async () => {
          for (const { finding } of planned) {
            const issues = await sonar.searchIssues({ issueKey: finding.issueKey, active: false });
            if (issues.some(issue => issue.key === finding.issueKey && issue.project === DATE_FNS_PROJECT && explicitlyFixed(issue))) {
              throw new CliError(3, 'DATE_FNS_ISSUE_ALREADY_RESOLVED');
            }
          }
        });
      }
      const root = await realpath(dirname(dbPath));
      const workRoot = join(root, 'date-fns-work');
      const writerState = join(root, 'date-fns-writers');
      if ([workRoot, writerState].some(path => contains(repoDir, path) || contains(path, repoDir))) {
        throw new CliError(3, 'DATE_FNS_WORK_ROOT_OVERLAP');
      }
      await mkdir(workRoot, { mode: 0o700, recursive: true });
      const work = await lstat(workRoot);
      if (!work.isDirectory() || (work.mode & 0o077) !== 0 || work.uid !== process.getuid?.()) throw new CliError(3, 'DATE_FNS_WORK_ROOT_UNSAFE');
      const provider = createLocalOllamaProvider({ model, baseUrl, numCtx: 8_192 });
      const loopback = { executable, model, ollamaUrl: baseUrl, requireElf: true as const };
      const controller = source.publication?.enabled ? remotes.publication({ settings, dbPath }) : undefined;
      const MIN_AVAILABLE_RAM_FOR_MUTATION_BYTES = 2.5 * 1024 ** 3;
      const releaseBeforeHeavyCompute = (minAvailableBytes?: number) => releaseLocalOllamaModel({
        model, baseUrl, fetch: transport,
        ...(minAvailableBytes === undefined ? {} : { minAvailableBytes }),
      });
      return { targetRepo: DATE_FNS_REPO, targetRevision, paidSpendUsdCents: 0, cases: cases.map(({ finding, approval }) => {
        const adapters = createDateFnsAdapters({ repoDir, targetRevision, workRoot, harnessDir, sourcePath: finding.filePath, deadline,
          environment, ...(approval ? { readPaths: approval.readPaths, faultControls: approval.faultControls } : {}) });
        const options: CaseOptions = { executionMode: 'live', revision: targetRevision, deadline, model: { provider },
          inventory: { issues: [finding], scopeFor: issue => issue.issueKey === finding.issueKey ? approval?.scope : undefined },
          writers: { stateDir: writerState, netBuilder: { loopback }, fixer: { loopback } },
          ...(approval ? { publicationTarget: { repo: DATE_FNS_REPO, project: DATE_FNS_PROJECT } } : {}),
          netBuilders: {
            ...adapters.netBuilders,
            freeze: async candidate => {
              await releaseBeforeHeavyCompute(MIN_AVAILABLE_RAM_FOR_MUTATION_BYTES);
              return adapters.netBuilders.freeze(candidate);
            },
            verify: async (...args) => {
              await releaseBeforeHeavyCompute(MIN_AVAILABLE_RAM_FOR_MUTATION_BYTES);
              return adapters.netBuilders.verify(...args);
            },
            workerTimeoutMs, allowedGenerators: approval ? [approval.generator] : [],
            ...(approval ? { challengeBinding: approval.challengeBinding } : {}),
            history: candidate => searchHistory({ repoDir, baselineSha: targetRevision, sourcePath: candidate.filePath, testPath: candidate.scope.testPath }),
            challenge: async (_candidate, history, selected, caseId) => approval?.challenge(caseId, history.digest, selected) },
          debtSurgeons: {
            ...adapters.debtSurgeons,
            engineering: async candidate => {
              await releaseBeforeHeavyCompute();
              return adapters.debtSurgeons.engineering(candidate);
            },
            environment, workerTimeoutMs, batchTimeoutMs: 90_000, shrinkVersion: 'none',
            publicContract: approval?.publicContract ?? 'No approved public contract', publicProbes: approval?.publicProbes ?? [],
            historyProbes: [], requiredHistory: [] },
        };
        return { key: finding.issueKey, options, ...(controller && approval ? { publicationFor: (caseId: string) => ({ controller,
          request: { caseId, revision: targetRevision }, buildCommits: adapters.publication.buildCommits }) } : {}) };
      }) };
    },
    publication: remotes.publication,
  };
}
