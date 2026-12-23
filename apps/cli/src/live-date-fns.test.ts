import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import { join } from 'node:path';
import { pollSonar } from '@safety-net/integrations';
import { GatekeeperStore, digestText } from '@safety-net/orchestration';
import { branchForCase } from '@safety-net/integrations';
import { findRun, openState, statePath } from './state.js';
import { planExclusions } from './run.js';
import { h1Candidate, policy } from '../../../tests/fixtures/gatekeeper-platform.js';
import { resolveTirionElf } from '@safety-net/workers';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runCli } from './index.js';
import { createDateFnsLivePorts } from './live-date-fns.js';
import { readCalibration } from './live-date-fns-calibration.js';
import { DATE_FNS_PROJECT, DATE_FNS_REPO } from './live-date-fns-publication.js';
import { argumentsFor, loadSettings } from './options.js';

const model = 'qwen3:4b-instruct-2507-q4_K_M';
const formatIssue = 'AaKCM8NXoyo25p_6uYWJ';
const sourcePath = 'src/format/index.ts';
const testPath = 'src/format/test.ts';
const source = 'export function format(n: number) { return n < 5 ? "short" : "long"; }\n';
let root: string;
let repo: string;
let tirion: string;
let revision: string;
let options: Record<string, unknown>;
let configPath: string;
let env: NodeJS.ProcessEnv;

const issue = (key: string, component = `${DATE_FNS_PROJECT}:${sourcePath}`) => ({ key, rule: 'typescript:S8786',
  component, project: DATE_FNS_PROJECT, status: 'OPEN',
  textRange: { startLine: 1, endLine: 1, startOffset: source.indexOf('n < 5'), endOffset: source.indexOf('n < 5') + 5 } });
const issues = [issue('z-second'), issue(formatIssue), issue('not-mapped', `${DATE_FNS_PROJECT}:README.md`)];

function git(...args: string[]) {
  return execFileSync('/usr/bin/git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } }).trim();
}

beforeEach(async () => {
  root = await mkdtemp(join(os.tmpdir(), 'sn-live-test-'));
  repo = join(root, 'target');
  tirion = join(root, 'tirion');
  configPath = join(root, 'config.json');
  env = { TIRION_BIN: tirion, OLLAMA_BASE_URL: 'http://127.0.0.1:12345' };
  await mkdir(join(repo, 'src/format'), { recursive: true });
  await writeFile(join(repo, sourcePath), source);
  await writeFile(join(repo, testPath), 'export {};\n');
  await writeFile(tirion, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]), { mode: 0o700 });
  git('init');
  git('add', '.');
  revision = git('commit-tree', git('write-tree'), '-m', 'fixture');
  git('update-ref', 'HEAD', revision);
  options = { repoDir: repo, targetRevision: revision, snapshot: 'inventory.json' };
  await writeFile(join(root, 'inventory.json'), JSON.stringify({ schemaVersion: 1, revision, analysisId: 'pinned-scan', issues }));
});
afterEach(async () => { await rm(root, { force: true, recursive: true }); });

async function configure() {
  await writeFile(configPath, JSON.stringify({ schemaVersion: 1, mode: 'live', stateDir: 'state', dateFns: options }));
}
async function settings(...args: string[]) {
  await configure();
  return loadSettings(argumentsFor([...args, '--config', configPath]), root, env);
}
const noNetwork = () => vi.fn<typeof fetch>().mockRejectedValue(new Error('UNEXPECTED_NETWORK'));
const toolsReady = async () => {};

it('checks ELF magic on an executable named tirion and rejects a shell shim', async () => {
  await expect(resolveTirionElf(tirion)).resolves.toBe(tirion);
  await writeFile(tirion, '#!/bin/sh\nexit 0\n');
  await expect(resolveTirionElf(tirion)).rejects.toThrow('TIRION_ELF_REQUIRED');
  await writeFile(tirion, Buffer.from([0x7f, 0x45]));
  await expect(resolveTirionElf(tirion)).rejects.toThrow('TIRION_ELF_REQUIRED');
});

it('diagnoses the configured loopback model, Bubblewrap, ELF, and exact clean Git checkout without inference', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ models: [{ name: model }] }))
    .mockResolvedValueOnce(Response.json({ models: [{ name: 'other-model' }] }));
  const bwrap = vi.fn<() => Promise<void>>().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error());
  const live = createDateFnsLivePorts({ env, fetch, bwrap });
  const loaded = await settings('doctor', '--target', 'date-fns');
  await expect(live.doctor(loaded)).resolves.toMatchObject({ ready: true });
  expect(fetch).toHaveBeenCalledWith(new URL('http://127.0.0.1:12345/api/tags'), expect.objectContaining({ redirect: 'error' }));
  await writeFile(tirion, '#!/bin/sh\n');
  await writeFile(join(repo, 'untracked'), 'dirty');
  const failure = await live.doctor(loaded);
  expect(failure.ready).toBe(false);
  expect(failure.checks?.filter(check => !check.ready).map(check => check.name)).toEqual(['ollama', 'bubblewrap', 'tirion-elf', 'date-fns-checkout']);
  await rm(join(repo, 'untracked'));
  options['targetRevision'] = 'f'.repeat(40);
  options['ollamaBaseUrl'] = 'https://denied.invalid';
  const stale = await live.doctor(await settings('doctor'));
  expect(stale.checks).toContainEqual(expect.objectContaining({ name: 'date-fns-checkout', ready: false }));
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('constructs pinned live cases, gates scope on calibration, and lets repeated --issue override config', async () => {
  const fetch = noNetwork();
  const live = createDateFnsLivePorts({ env, fetch });
  options['issueKeys'] = ['z-second'];
  options['calibration'] = 'calibration.json';
  await writeFile(join(root, 'calibration.json'), JSON.stringify({ schemaVersion: 1, revision, cases: [{ issueKey: formatIssue,
    sourceHash: digestText(source), contractId: 'format demo', decisionId: 'boundary', publicContract: 'Long at five.', baselineMs: 10,
    faultControls: [{ args: [5], mapping: { originalFaultId: 'c'.repeat(64), testId: 'boundary', assertionId: 'label',
      operator: '<', replacement: '<=', threshold: 5, expected: 'long', actual: 'short' } }],
    challengeAxes: [Array.from({ length: 128 }, (_, i) => i)] }] }));
  const deadline = Date.now() + 30_000;
  const dbPath = join(root, 'state.sqlite');
  const prepare = (settings: Awaited<ReturnType<typeof loadSettings>>) => live.prepare({ settings, dbPath, deadline });
  const configured = await prepare(await settings('run'));
  expect(configured.cases.map(item => item.key)).toEqual(['z-second']);
  expect(configured.cases[0]?.options.inventory.scopeFor(configured.cases[0].options.inventory.issues[0]!)).toBeUndefined();
  const filtered = await prepare(await settings('run', '--issue', 'z-second', '--issue', formatIssue, '--issue', formatIssue));
  expect(filtered.cases.map(item => item.key)).toEqual([formatIssue, 'z-second']);
  expect(filtered).toMatchObject({ targetRepo: DATE_FNS_REPO, targetRevision: revision, paidSpendUsdCents: 0 });
  const selected = filtered.cases[0]!.options;
  expect(selected).toMatchObject({ executionMode: 'live', revision, deadline, model: { provider: { billing: 'free' } },
    writers: { netBuilder: { loopback: { executable: tirion, model, requireElf: true, ollamaUrl: env['OLLAMA_BASE_URL'] } },
      fixer: { loopback: { executable: tirion, requireElf: true } } },
    netBuilders: { files: { [sourcePath]: source, [testPath]: 'export {};\n' }, pinnedSha: revision, workerTimeoutMs: 1_200_000 },
    debtSurgeons: { entryPath: sourcePath, callStyle: 'spread', environment: { isolation: 'linux' }, workerTimeoutMs: 1_200_000 } });
  expect(selected.inventory.scopeFor(selected.inventory.issues[0]!)).toMatchObject({ testPath, decisionId: 'boundary' });
  await expect(prepare(await settings('resume', '--issue', 'not-mapped'))).rejects.toThrow('DATE_FNS_ISSUE_NOT_MAPPED');
  expect(fetch).not.toHaveBeenCalled();
});

it('loads helper calibration for the public parse entry and withholds a different regex binding', async () => {
  const sourcePath = 'src/parse/_lib/constants.ts';
  const entryPath = 'src/parse/index.ts';
  const testPath = 'src/parse/test.ts';
  const source = 'export const timezonePatterns = { basic: /^a|Z/, other: /^a|Z/ };\n';
  const entry = "import { timezonePatterns } from './_lib/constants.js'; export function parse(value: string) { return timezonePatterns.basic.test(value); }\n";
  await mkdir(join(repo, 'src/parse/_lib'), { recursive: true });
  await writeFile(join(repo, sourcePath), source);
  await writeFile(join(repo, entryPath), entry);
  await writeFile(join(repo, testPath), "import { parse } from './index.js';\n");
  git('add', '.');
  revision = git('commit-tree', git('write-tree'), '-p', revision, '-m', 'fixture helper');
  git('update-ref', 'HEAD', revision);
  const key = 'helper-issue';
  const startOffset = source.indexOf('^a');
  await writeFile(join(root, 'inventory.json'), JSON.stringify({ schemaVersion: 1, revision, analysisId: 'pinned-scan', issues: [{
    ...issue(key, `${DATE_FNS_PROJECT}:${sourcePath}`), rule: 'typescript:S5850',
    textRange: { startLine: 1, endLine: 1, startOffset, endOffset: startOffset + 4 },
  }] }));
  const path = join(root, 'calibration.json');
  options['calibration'] = 'calibration.json';
  options['targetRevision'] = revision;
  const calibrated = { issueKey: key, sourceHash: digestText(source), contractId: 'parse offset', decisionId: 'timezonePatterns.basic',
    publicContract: 'Reject a prefixed offset.', baselineMs: 10, challengeAxes: [['qa', 'Z']],
    faultControls: [{ args: ['qa'], mapping: { kind: 'regex-literal', originalFaultId: 'c'.repeat(64), testId: 'rejects prefix',
      assertionId: 'anchored offset', originalRegex: '/^a|Z/', replacementRegex: '/a|Z/', expected: 'false', actual: 'true' } }] };
  const save = (cases: unknown[]) => writeFile(path, JSON.stringify({ schemaVersion: 1, revision, cases }));
  await save([calibrated]);
  const live = createDateFnsLivePorts({ env, fetch: noNetwork() });
  const loaded = await settings('run', '--issue', key);
  const deadline = Date.now() + 30_000;
  const prepare = () => live.prepare({ settings: loaded, dbPath: join(root, 'state.sqlite'), deadline });
  const selected = (await prepare()).cases[0]!.options;
  expect(selected.inventory.issues).toMatchObject([{ filePath: sourcePath, symbol: 'parse' }]);
  expect(selected.inventory.scopeFor(selected.inventory.issues[0]!)).toMatchObject({ entryPath, testPath, decisionId: 'timezonePatterns.basic' });
  expect(selected.netBuilders.files).toMatchObject({ [sourcePath]: source, [entryPath]: entry });
  expect(selected.debtSurgeons).toMatchObject({ entryPath, mappedFaults: calibrated.faultControls.map(control => control.mapping) });
  await save([{ ...calibrated, decisionId: 'timezonePatterns.other' }]);
  const withheld = (await prepare()).cases[0]!.options.inventory;
  expect(withheld.scopeFor(withheld.issues[0]!)).toBeUndefined();
  await save([calibrated, calibrated]);
  await expect(readCalibration(path, revision)).rejects.toThrow('DATE_FNS_CALIBRATION_INVALID');
});

it('loads the pinned date-fns calibration with distinct, divergent controls for all five timezone bindings', async () => {
  const pinnedRevision = '3cc2817672ffd40ab444be4aadeed05fa9555bf2';
  const longTokens = "/P+p+|P+|p+|''|'(''|[^'])+('|$)|./g";
  const timezoneCases = [
    ['basicOptionalMinutes', 'X', 'q+07', '7', String.raw`([+-])(\d{2})(\d{2})?`, '1969-12-31T17:00:00.000Z'],
    ['basic', 'XX', 'q+0130', '0', String.raw`([+-])(\d{2})(\d{2})`, '1969-12-31T22:30:00.000Z'],
    ['extended', 'XXX', 'q+01:30', '0', String.raw`([+-])(\d{2}):(\d{2})`, '1969-12-31T22:30:00.000Z'],
    ['basicOptionalSeconds', 'XXXX', 'q+013045', '5', String.raw`([+-])(\d{2})(\d{2})((\d{2}))?`, '1969-12-31T22:29:15.000Z'],
    ['extendedOptionalSeconds', 'XXXXX', 'q+01:30:45', '5', String.raw`([+-])(\d{2}):(\d{2})(:(\d{2}))?`, '1969-12-31T22:29:15.000Z'],
  ] as const;
  const fixture = { schemaVersion: 1, revision: pinnedRevision, cases: [
    { issueKey: formatIssue, sourceHash: digestText('fixture:format'), contractId: 'format:quoted-long-tokens',
      decisionId: 'longFormattingTokensRegExp', publicContract: 'format preserves quoted long tokens.', baselineMs: 10,
      challengeAxes: [[512994775000], ["'PP'", 'PP']],
      faultControls: [{ args: [512994775000, "'PP'"], mapping: { kind: 'regex-literal', originalFaultId: digestText('format'),
        testId: 'preserves quoted long tokens', assertionId: 'quoted-PP', originalRegex: longTokens,
        replacementRegex: longTokens.replace('])+', '])'), expected: 'PP', actual: 'MMM d, y' } }] },
    { issueKey: 'parse-open-quote', sourceHash: digestText('fixture:parse'), contractId: 'parse:trailing-open-quote',
      decisionId: 'longFormattingTokensRegExp', publicContract: 'parse treats a trailing open quote as a literal.', baselineMs: 10,
      challengeAxes: [['2020 PP'], ["yyyy 'PP", "yyyy 'PP'"], [0]],
      faultControls: [{ args: ['2020 PP', "yyyy 'PP", 0], mapping: { kind: 'regex-literal', originalFaultId: digestText('parse'),
        testId: 'preserves a trailing open quote', assertionId: 'open-quote-PP', originalRegex: longTokens,
        replacementRegex: longTokens.replace("('|$)", "(')"), expected: '2020-01-01T00:00:00.000Z',
        actual: 'Invalid Date', resultKind: 'date' } }] },
    ...timezoneCases.map(([binding, token, input, tail, pattern, actual]) => ({
      issueKey: `parse-offset-${token}`, sourceHash: digestText('fixture:timezonePatterns'), contractId: `parse:offset-${token}`,
      decisionId: `timezonePatterns.${binding}`, publicContract: `parse with ${token} rejects a prefixed offset.`, baselineMs: 10,
      challengeAxes: [[input, 'Z'], [token, `${token}'${tail}'`], [0]],
      faultControls: [{ args: [input, `${token}'${tail}'`, 0], mapping: { kind: 'regex-literal', originalFaultId: digestText(binding),
        testId: `rejects a prefixed offset with ${token}`, assertionId: `prefixed-offset-${token}`, originalRegex: `/^${pattern}|Z/`,
        replacementRegex: `/${pattern}|Z/`, expected: 'Invalid Date', actual, resultKind: 'date' } }],
    })),
  ] };
  const directory = mkdtempSync(join(os.tmpdir(), 'sn-date-fns-calibration-'));
  try {
    const path = join(directory, 'calibration.json');
    await writeFile(path, JSON.stringify(fixture));
    const cases = await readCalibration(path, pinnedRevision);
    expect(cases.size).toBe(7);
    const offsets = [...cases.values()].filter(item => item.decisionId.startsWith('timezonePatterns.'));
    expect(new Set(offsets.map(item => item.decisionId))).toEqual(new Set(['timezonePatterns.basicOptionalMinutes', 'timezonePatterns.basic',
      'timezonePatterns.basicOptionalSeconds', 'timezonePatterns.extended', 'timezonePatterns.extendedOptionalSeconds']));
    const controls = offsets.flatMap(item => item.faultControls.map(control => control.mapping));
    expect(controls).toHaveLength(5);
    expect(new Set(controls.map(control => control.originalFaultId)).size).toBe(5);
    expect(controls.every(control => control.resultKind === 'date' && control.expected !== control.actual)).toBe(true);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

it('refuses a stale configured revision before calling any live port or registering a shift', async () => {
  options['targetRevision'] = 'f'.repeat(40);
  await configure();
  const live = { doctor: vi.fn(), prepare: vi.fn() };
  const output = vi.fn<(text: string) => void>();
  await expect(runCli(['run', '--config', configPath, '--shift-id', 'stale', '--json'], { cwd: root, env, live, write: output }))
    .resolves.toBe(3);
  expect(JSON.parse(output.mock.calls[0]![0])).toEqual({ error: 'DATE_FNS_TARGET_REVISION_MISMATCH' });
  expect(live.doctor).not.toHaveBeenCalled();
  expect(live.prepare).not.toHaveBeenCalled();
  await expect(findRun(join(root, 'state'), 'stale', 'live')).resolves.toBeUndefined();
});

it.each([
  ['PR_PENDING', 'ISSUE_ALREADY_PUBLISHED'], ['MERGED_PENDING_MAIN', 'ISSUE_ALREADY_MERGED'], ['CLOSED_UNMERGED', 'ISSUE_CLOSED_UNMERGED'],
] as const)('excludes a %s issue and a configured issue from planning and dispatch', async (prior, reason) => {
  options['issueKeys'] = [formatIssue, 'z-second'];
  if (prior === 'MERGED_PENDING_MAIN') {
    // Merged findings may no longer appear in the new scan at all.
    await writeFile(join(root, 'inventory.json'), JSON.stringify({ schemaVersion: 1, revision, analysisId: 'new-scan',
      issues: issues.filter(item => item.key !== formatIssue) }));
  }
  await writeFile(configPath, JSON.stringify({ schemaVersion: 1, mode: 'live', stateDir: 'state',
    excludeIssueKeys: ['z-second'], dateFns: options }));
  const state = await openState(join(root, 'state'), 'live');
  const gatekeeper = new GatekeeperStore(state.queue.databasePath);
  try {
    const candidate = { ...h1Candidate, caseId: 'old-case', repo: DATE_FNS_REPO.toLowerCase(), issueKey: formatIssue };
    gatekeeper.start(undefined, { schemaVersion: 1, candidate, policy: { ...policy, repo: candidate.repo },
      branch: branchForCase(candidate.caseId), state: prior, pr: 9, prUrl: `https://github.com/${candidate.repo}/pull/9` }, Date.now());
  } finally { gatekeeper.close(); state.close(); }
  const fetch = noNetwork();
  const live = { ...createDateFnsLivePorts({ env, fetch }), doctor: async () => ({ ready: true }) };
  const output = vi.fn<(text: string) => void>();
  await expect(runCli(['plan', '--config', configPath, '--json'], { cwd: root, env, live, write: output })).resolves.toBe(0);
  expect(JSON.parse(output.mock.calls[0]![0])).toMatchObject({ plannedIssueKeys: [], exclusions: [
    { issueKey: formatIssue, reason }, { issueKey: 'z-second', reason: 'ISSUE_EXCLUDED_BY_CONFIG' },
  ] });
  output.mockClear();
  await expect(runCli(['run', '--config', configPath, '--shift-id', 'next', '--json'], { cwd: root, env, live, write: output }))
    .resolves.toBe(0);
  expect(JSON.parse(output.mock.calls[0]![0])).toMatchObject({ status: 'sealed', summary: { counts: { total: 2, uniqueJobs: 0 } } });
  const stored = await findRun(join(root, 'state'), 'next', 'live');
  expect(stored?.jobs).toEqual([]);
  expect(JSON.parse(stored!.row.bundle_json!).cases).toEqual(expect.arrayContaining([
    expect.objectContaining({ issue: formatIssue, outcome: 'OUT_OF_SCOPE',
      reason }),
    expect.objectContaining({ issue: 'z-second', outcome: 'OUT_OF_SCOPE', reason: 'ISSUE_EXCLUDED_BY_CONFIG' }),
  ]));
  expect(fetch).not.toHaveBeenCalled();
});

it('reads configuration exclusions before a state database exists without creating it', async () => {
  options['excludeIssueKeys'] = [formatIssue];
  const loaded = await settings('plan');
  await expect(planExclusions(loaded, DATE_FNS_REPO, new Map([[formatIssue, 'format']]))).resolves.toMatchObject([
    { issue: formatIssue, symbol: 'format', reason: 'ISSUE_EXCLUDED_BY_CONFIG' },
  ]);
  await expect(stat(statePath(loaded.stateDir, 'live'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('routes live plan and discovery only through injected ports and preserves the shift ceiling', async () => {
  const fetch = noNetwork();
  const live = createDateFnsLivePorts({ env, fetch });
  await configure();
  async function cli(command: string, port?: typeof live) {
    let output = '';
    const code = await runCli([command, '--target', 'date-fns', '--issue', formatIssue, '--config', configPath, '--json'], {
      cwd: root, env, ...(port ? { live: port } : {}), write: text => { output += text; },
    });
    return { code, data: JSON.parse(output) };
  }
  expect(await cli('discover')).toEqual({ code: 3, data: { error: 'AUTHORIZED_LIVE_ADAPTER_REQUIRED' } });
  expect(await cli('discover', live)).toMatchObject({ code: 0, data: { candidates: [{ issueKey: formatIssue }], analysisId: 'pinned-scan' } });
  expect(await cli('plan', live)).toMatchObject({ code: 0, data: { plannedIssueKeys: [formatIssue], localRequestCeiling: 108 } });
  expect(fetch).not.toHaveBeenCalled();
});

it('discovers live issues bracketed on the exact main revision through the Sonar client double', async () => {
  delete options['snapshot'];
  env['SONAR_TOKEN'] = 'fixture_sonar';
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async input => {
    const url = new URL(String(input));
    expect(url.origin).toBe('https://sonarcloud.io');
    const analysis = { key: 'pinned-scan', revision };
    if (url.pathname === '/api/project_analyses/search') return Response.json({
      paging: { pageIndex: 1, pageSize: 100, total: 1 }, analyses: [analysis],
    });
    if (url.pathname !== '/api/issues/search') throw new Error('UNEXPECTED_NETWORK');
    expect(url.searchParams.get('componentKeys')).toBe(DATE_FNS_PROJECT);
    return Response.json({ paging: { pageIndex: 1, pageSize: 100, total: issues.length }, issues });
  });
  const live = createDateFnsLivePorts({ env, fetch });
  const result = await live.inventory!(await settings('discover', '--issue', formatIssue));
  expect(result.candidates.map(item => item.issueKey)).toEqual([formatIssue]);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('requires owner-only App credentials only when publishing and wires revision-specific GitHub and Sonar reads', async () => {
  const fixedTime = '2099-01-01T00:00:00Z';
  let main = () => revision;
  const keyPath = join(root, 'app.pem');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get('Authorization');
    if (url.pathname === '/api/tags') return Response.json({ models: [{ name: model }] });
    if (url.href === 'https://api.github.com/app/installations/567/access_tokens') {
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ repositories: ['safety-net-date-fns'] });
      const [header, payload, signature] = auth!.slice('Bearer '.length).split('.');
      expect(JSON.parse(Buffer.from(payload!, 'base64url').toString())).toMatchObject({ iss: '123' });
      expect(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature!, 'base64url'))).toBe(true);
      return Response.json({ token: 'fixture_installation', expires_at: fixedTime });
    }
    if (url.pathname === '/repos/rahmat9009/safety-net-date-fns/git/ref/heads/main') {
      expect(url.origin).toBe('https://api.github.com');
      expect(auth).toBe('Bearer fixture_installation');
      return Response.json({ ref: 'refs/heads/main', object: { sha: main(), type: 'commit' } });
    }
    expect(url.origin).toBe('https://sonarcloud.io');
    expect(auth).toBe('Bearer fixture_sonar');
    if (url.pathname === '/api/ce/task') return Response.json({ task: { id: 'scanner-task', componentKey: DATE_FNS_PROJECT,
      status: 'SUCCESS', analysisId: 'pr-analysis' } });
    if (url.pathname === '/api/qualitygates/project_status') {
      expect(url.searchParams.get('analysisId')).toBe('pr-analysis');
      return Response.json({ projectStatus: { status: 'OK', conditions: [] } });
    }
    throw new Error('UNEXPECTED_NETWORK');
  });
  const live = createDateFnsLivePorts({ env, fetch, bwrap: toolsReady });
  const dbPath = join(root, 'state.sqlite');
  expect(() => live.publication!({ settings: {} as Awaited<ReturnType<typeof loadSettings>>, caseId: 'case-1', dbPath }))
    .toThrow('LIVE_DATE_FNS_PUBLICATION_DISABLED');
  options['publication'] = { enabled: true, workflowId: 42 };
  const loaded = await settings('doctor');
  await expect(live.doctor(loaded)).resolves.toMatchObject({ ready: false, checks: expect.arrayContaining([
    expect.objectContaining({ name: 'github-app', ready: false }), expect.objectContaining({ name: 'sonarcloud', ready: false }),
  ]) });
  Object.assign(env, { SONAR_TOKEN: 'fixture_sonar', SAFETY_NET_GITHUB_APP_ID: '123', SAFETY_NET_GITHUB_INSTALLATION_ID: '567',
    SAFETY_NET_GITHUB_PRIVATE_KEY_PATH: keyPath });
  await writeFile(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  await expect(live.doctor(loaded)).resolves.toMatchObject({ ready: true });
  expect(fetch).toHaveBeenCalledTimes(4);
  const controller = live.publication!({ settings: loaded, caseId: 'case-1', dbPath });
  expect(controller).toMatchObject({ directory: repo, dbPath, policy: { repo: DATE_FNS_REPO.toLowerCase(), project: DATE_FNS_PROJECT,
    workflowId: 42, workflowPath: '.github/workflows/ci.yml', verificationApp: { appId: 123 } } });
  expect(fetch).toHaveBeenCalledTimes(4);
  await expect(controller.github.branchHead('main')).resolves.toBe(revision);
  await expect(controller.github.branchHead('main')).resolves.toBe(revision);
  expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/access_tokens'))).toHaveLength(2);
  await expect(pollSonar(controller.sonar, { projectKey: DATE_FNS_PROJECT, ceTaskId: 'scanner-task', serverUrl: 'https://sonarcloud.io' },
    { once: true, deadline: Date.now() + 5_000 })).resolves.toMatchObject({ status: 'COMPUTED', analysisId: 'pr-analysis', gate: { status: 'OK' } });

  let now = Date.now();
  const time = vi.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    fetch.mockResolvedValueOnce(Response.json({ token: 'fixture_installation', expires_at: new Date(now + 120_001).toISOString() }))
      .mockImplementationOnce(async () => { now += 2; return new Response(null, { status: 404 }); })
      .mockResolvedValueOnce(new Response(null, { status: 502 }));
    const fresh = live.publication!({ settings: loaded, caseId: 'case-1', dbPath });
    await expect(fresh.github.publishBranch({ branch: branchForCase('case-1'), head: revision })).rejects.toMatchObject({
      message: 'TRANSIENT', reason: 'TRANSIENT', writeRejected: true,
    });
  } finally { time.mockRestore(); }

  const prepare = () => live.prepare({ settings: loaded, dbPath, deadline: Date.now() + 30_000 });
  main = () => 'f'.repeat(40);
  await expect(live.doctor(loaded)).resolves.toMatchObject({ ready: false, checks: expect.arrayContaining([
    expect.objectContaining({ name: 'date-fns-remote-main', ready: false }),
  ]) });
  await expect(prepare()).rejects.toThrow('DATE_FNS_REMOTE_MAIN_STALE');
  main = () => { throw new TypeError('offline'); };
  await expect(live.doctor(loaded)).resolves.toMatchObject({ ready: true });
  await expect(prepare()).resolves.toMatchObject({ targetRevision: revision });
});

it('stops before creating work directories when a pinned issue is explicitly fixed on main', async () => {
  env['SONAR_TOKEN'] = 'fixture_sonar';
  const fetch = vi.fn<typeof globalThis.fetch>(async input => {
    const url = new URL(String(input));
    const paging = { pageIndex: 1, pageSize: 100, total: 1 };
    if (url.pathname === '/api/project_analyses/search') return Response.json({ paging, analyses: [{ key: 'scan', revision }] });
    expect(url.searchParams.get('branch')).toBe('main');
    expect(url.searchParams.get('issues')).toBe(formatIssue);
    return Response.json({ paging, issues: [{ ...issue(formatIssue), status: 'CLOSED', resolution: 'FIXED' }] });
  });
  const live = createDateFnsLivePorts({ env, fetch });
  await expect(live.prepare({ settings: await settings('run', '--issue', formatIssue), dbPath: join(root, 'state.sqlite'),
    deadline: Date.now() + 30_000 })).rejects.toThrow('DATE_FNS_ISSUE_ALREADY_RESOLVED');
  await expect(stat(join(root, 'date-fns-work'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([[503, 4], [401, 1]] as const)('bounds retries for Sonar HTTP %s to %s calls', async (status, calls) => {
  delete options['snapshot'];
  env['SONAR_TOKEN'] = 'fixture_sonar';
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status }));
  const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
  const live = createDateFnsLivePorts({ env, fetch, sleep });
  await expect(live.inventory!(await settings('discover'))).rejects.toMatchObject({ reason: status === 503 ? 'TRANSIENT' : 'AUTHENTICATION' });
  expect(fetch).toHaveBeenCalledTimes(calls);
  expect(sleep.mock.calls.flat()).toEqual(status === 503 ? [250, 500, 1000] : []);
});

it('makes zero external network calls in doctor, plan, and prepare when publication.enabled is false even with SONAR_TOKEN set', async () => {
  options['publication'] = { enabled: false };
  options['calibration'] = 'calibration.json';
  await writeFile(join(root, 'calibration.json'), JSON.stringify({ schemaVersion: 1, revision, cases: [{ issueKey: formatIssue,
    sourceHash: digestText(source), contractId: 'format demo', decisionId: 'boundary', publicContract: 'Long at five.', baselineMs: 10,
    faultControls: [{ args: [5], mapping: { originalFaultId: 'c'.repeat(64), testId: 'boundary', assertionId: 'label',
      operator: '<', replacement: '<=', threshold: 5, expected: 'long', actual: 'short' } }],
    challengeAxes: [Array.from({ length: 128 }, (_, i) => i)] }] }));
  env['SONAR_TOKEN'] = 'fixture_sonar_offline';
  await configure();
  const seenUrls: string[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async input => {
    const url = new URL(String(input));
    seenUrls.push(url.href);
    if (url.hostname !== '127.0.0.1' && url.hostname !== '::1') {
      throw new Error(`EXTERNAL_NETWORK_FORBIDDEN: ${url.origin}`);
    }
    if (url.pathname === '/api/tags') return Response.json({ models: [{ name: model }] });
    if (url.pathname === '/api/chat') return Response.json({ done: true, done_reason: 'unload' });
    throw new Error(`UNEXPECTED_LOOPBACK_PATH: ${url.pathname}`);
  });
  const live = createDateFnsLivePorts({ env, fetch, bwrap: toolsReady });
  const docSettings = await settings('doctor');
  await expect(live.doctor(docSettings)).resolves.toMatchObject({ ready: true });
  const planOut = vi.fn<(text: string) => void>();
  await expect(runCli(['plan', '--config', configPath, '--issue', formatIssue, '--json'], { cwd: root, env, live, write: planOut }))
    .resolves.toBe(0);
  expect(JSON.parse(planOut.mock.calls[0]![0])).toMatchObject({ plannedIssueKeys: [formatIssue] });
  const prepared = await live.prepare({
    settings: await settings('run', '--issue', formatIssue),
    dbPath: join(root, 'state.sqlite'),
    deadline: Date.now() + 30_000,
  });
  expect(prepared.cases).toHaveLength(1);
  expect(prepared.cases[0]!.publicationFor).toBeUndefined();
  expect(prepared.cases[0]!.options.publicationTarget).toEqual({ repo: DATE_FNS_REPO, project: DATE_FNS_PROJECT });
  expect(seenUrls.every(href => new URL(href).hostname === '127.0.0.1')).toBe(true);
});
