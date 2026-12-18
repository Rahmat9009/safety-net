import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ESLint } from 'eslint';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { buildChallengePlan, environmentDigest, sourceDigest } from '../../challenger/src/index.js';
import type { SuiteRun } from '../../mutation/src/prover.js';
import { withTestWorkspace } from '../../workers/src/workspace.js';
import { NetBuildersStore, runDebtSurgeons, type CandidateSnapshot, type DebtSurgeonsOptions, type ScopedPermission } from './index.js';

const secret = 'LOCAL_FIXTURE_PRIVATE_SENTINEL';
const file = 'boundary.ts';
const testFile = 'boundary.test.ts';
const labels = ['distance at 3', 'distance at 7', 'covered below at 3', 'covered boundary at 5', 'covered above at 7',
  'direction reverse at -1', 'direction forward at 1', 'distance at equality'];
const ok = { code: 0, stdout: JSON.stringify({ schema_version: 1, exit_code: 0, session_id: 'local-fixture', outcome: { status: 'completed' } }) };

async function runSuite(candidate: CandidateSnapshot, source: string, runId: string, coverage = false) {
  const root = await mkdtemp(join(tmpdir(), 'local-fixture-debt-checks-'));
  try {
    await symlink(resolve('node_modules'), join(root, 'node_modules'), 'dir');
    await writeFile(join(root, 'package.json'), '{"type":"module"}');
    await writeFile(join(root, file), source);
    await writeFile(join(root, testFile), candidate.files[testFile]!);
    const startedAtMs = Date.now();
    await new Promise<void>((done, reject) => execFile(process.execPath, [resolve('node_modules/vitest/vitest.mjs'),
      'run', '--reporter=json', '--outputFile=result.json', '--no-color', ...(coverage ?
        ['--coverage', '--coverage.include=boundary.ts', '--coverage.reporter=lcov'] : [])],
    { cwd: root, env: { TZ: 'UTC', LANG: 'C.UTF-8' }, timeout: 25_000 }, error => {
      if (error && error.code !== 1) reject(error); else done();
    }));
    const report = JSON.parse(await readFile(join(root, 'result.json'), 'utf8')) as { success: boolean;
      testResults: { assertionResults: { fullName: string; status: string; failureMessages: string[] }[] }[] };
    const assertions = report.testResults.flatMap(item => item.assertionResults);
    const run: SuiteRun & { startedAtMs: number } = { startedAtMs, runId, sourceTree: sourceDigest(source),
      testTree: candidate.testTree, environment: candidate.environment, fullSuite: true,
      collected: assertions.map(item => item.fullName), executed: assertions.filter(item =>
        item.status === 'passed' || item.status === 'failed').map(item => item.fullName), outcome: report.success ? 'PASS' : 'FAIL' };
    const failed = assertions.filter(item => item.status === 'failed');
    const lcov = coverage ? await readFile(join(root, 'coverage/lcov.info'), 'utf8') : '';
    return { run, failed, lcov };
  } finally { await rm(root, { recursive: true, force: true }); }
}

async function fixture(dbPath: string, symbol: 'distanceLabel' | 'direction') {
  const original = await readFile(`fixtures/boundary/${file}`, 'utf8');
  const wrongDirection = await readFile('fixtures/boundary/wrong-refactor.ts', 'utf8');
  const wrong = original.slice(0, original.indexOf('export function direction')) + wrongDirection.slice(wrongDirection.indexOf('export function direction'));
  const visible = await readFile(`fixtures/boundary/${testFile}`, 'utf8');
  const acceptedTests = visible + "\ntest('distance at equality', () => expect(distanceLabel(5)).toBe('long'));\n";
  const files = { [file]: original, [testFile]: acceptedTests };
  const lock = await withTestWorkspace(files, testFile, async workspace => workspace.acceptedDigest);
  const environment = { timezone: 'UTC', locale: 'C.UTF-8', isolation: 'local-fixture' } as const;
  const contract = symbol === 'direction' ? 'Negative durations reverse' : 'Durations below five use the short label';
  const expression = symbol === 'direction' ? 'seconds < 0' : 'seconds < 5';
  const offset = original.indexOf(expression);
  const start = Date.now();
  const historyDigest = sourceDigest('local-fixture-history');
  const plan = await buildChallengePlan({ caseId: 'local-fixture/m4', revision: 'r1', historyDigest,
    generatorVersion: 'local-fixture', comparatorVersion: '1', seed: 2198123,
    exhaustiveDomain: symbol === 'direction' ? [0, 2, secret] : [5, 8, secret] });
  const permission: ScopedPermission = { permissionId: 'local-fixture/m4-permission', caseId: plan.caseId, caseRevision: plan.revision,
    baselineSha: 'a'.repeat(40), testTreeDigest: lock, approvedFile: file, approvedSymbol: symbol,
    approvedSpan: { start: offset, end: offset + expression.length }, lockedTestPath: testFile, lockedTestIds: labels,
    testDiffDigest: sourceDigest(acceptedTests.slice(visible.length)), selectionRef: 'local-fixture/selection',
    priorTests: labels.length - 1, newTestKills: 1,
    requiredFaultIds: ['stable-fault-fingerprint'], historyDigest, challengePlanDigest: plan.planDigest,
    finalInputSelectionDigest: plan.selectionDigest, certificateDigest: sourceDigest('local-fixture proof'),
    environmentDigest: environmentDigest(environment), policyVersion: 'm3-net-builders-v1', attempt: 1,
    issuedAtMs: start, expiresAtMs: start + 120_000, revokedAtMs: null, consumedAtMs: null };
  const store = new NetBuildersStore(dbPath);
  try { store.issue(permission); store.seal(permission.selectionRef!, plan); } finally { store.close(); }
  const good = original.replace(symbol === 'direction' ? "return seconds < 0 ? 'reverse' : 'forward';" : "return seconds < 5 ? 'short' : 'long';",
    symbol === 'direction' ? "if (seconds < 0) return 'reverse';\n  return 'forward';" : "if (seconds < 5) return 'short';\n  return 'long';");
  const mapping = { originalFaultId: 'stable-fault-fingerprint', threshold: symbol === 'direction' ? 0 : 5,
    operator: '<' as const, replacement: symbol === 'direction' ? '>' as const : '<=' as const,
    testId: symbol === 'direction' ? 'direction forward at 1' : 'distance at equality', assertionId: 'public label',
    expected: symbol === 'direction' ? 'forward' : 'long', actual: symbol === 'direction' ? 'reverse' : 'short' };
  const prompts: string[] = [];
  const options: DebtSurgeonsOptions = { dbPath, permissionId: permission.permissionId, files, current: permission, environment,
    publicContract: contract, deadline: permission.expiresAtMs, batchTimeoutMs: 10_000, shrinkVersion: 'local/no-shrink',
    historyProbes: [], requiredHistory: [], publicProbes: [{ id: 'visible', input: symbol === 'direction' ? -1 : 3 }],
    mappedFaults: [mapping], worker: async ({ root, prompt }) => { prompts.push(prompt); await writeFile(join(root, file), good); return ok; },
    reviewer: async () => 'pass', engineering: async candidate => {
      const startedAtMs = Date.now();
      const receipt = { candidateDigest: candidate.digest, environment: candidate.environment, startedAtMs };
      const compiled = ts.transpileModule(candidate.source, { reportDiagnostics: true, compilerOptions: { strict: true } });
      const compiler = { strict: true, noEmit: true, types: [], skipLibCheck: true };
      const host = ts.createCompilerHost(compiler);
      const getFile = host.getSourceFile.bind(host);
      host.getSourceFile = (name, level, ...rest) => name === file ? ts.createSourceFile(file, candidate.source, level) : getFile(name, level, ...rest);
      const lint = await new ESLint().lintText(candidate.source, { filePath: 'fixtures/boundary/boundary.ts' });
      const first = await runSuite(candidate, candidate.source, 'green-1', true);
      const second = await runSuite(candidate, candidate.source, 'green-2');
      return { build: { ...receipt, passed: !!compiled.outputText && !compiled.diagnostics?.length },
        types: { ...receipt, passed: !ts.getPreEmitDiagnostics(ts.createProgram([file], compiler, host)).length },
        lint: { ...receipt, passed: lint.length === 1 && lint.every(item => item.errorCount + item.warningCount === 0) },
        coverage: { ...receipt, passed: first.run.outcome === 'PASS', lcov: first.lcov }, suites: [first.run, second.run] };
    }, mapped: async (candidate, mutation, fault) => {
      const challenge = async (id: string) => {
        const { run, failed } = await runSuite(candidate, mutation, id);
        const hit = failed.find(item => item.fullName === fault.testId && item.failureMessages.some(message =>
          message.includes(`expected '${fault.actual}' to be '${fault.expected}'`)));
        return { ...run, ...(hit ? { failure: { testId: fault.testId, assertionId: fault.assertionId,
          actual: fault.actual, expected: fault.expected } } : {}) };
      };
      return { mutated: [await challenge('fault-1'), await challenge('fault-2')], restored: (await runSuite(candidate, candidate.source, 'restored')).run };
    } };
  return { options, permission, prompts, wrong, good };
}

it('B08/B10: local-fixture safe refactor reaches PR_PENDING with independent comparison, mapped fault and engineering checks', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'local-fixture-debt-positive-'));
  try {
    const { options, prompts, permission } = await fixture(join(folder, 'm4.db'), 'distanceLabel');
    const result = await runDebtSurgeons(options);
    expect(result.transitions, JSON.stringify(result)).toEqual(['PROTECTED', 'REFACTORING', 'VERIFYING', 'PR_PENDING']);
    expect(result).toMatchObject({ priorTests: 7, newTestKills: 1, retries: 0 });
    expect(result.attempts[0]).toMatchObject({ testDiffDigest: permission.testDiffDigest, mappedFaultsDetected: 1,
      challenger: { verdict: 'pass', comparisons: { public: 1, hidden: 3 } } });
    expect(result.attempts[0]?.repairDiffDigest).not.toBe(permission.testDiffDigest);
    expect(JSON.stringify([result, prompts])).not.toMatch(/LOCAL_FIXTURE_PRIVATE_SENTINEL|2198123/);
    expect((await runDebtSurgeons(options)).state).toBe('PR_PENDING');
    expect(prompts).toHaveLength(1);
  } finally { await rm(folder, { recursive: true, force: true }); }
}, 50_000);

it.each(['veto', 'insufficient'] as const)('B07: a reviewer %s blocks independent green comparisons and solver success', async verdict => {
  const folder = await mkdtemp(join(tmpdir(), 'local-fixture-debt-veto-'));
  try {
    const { options } = await fixture(join(folder, 'm4.db'), 'distanceLabel');
    const engineering = vi.fn(options.engineering);
    const result = await runDebtSurgeons({ ...options, reviewer: async () => verdict, engineering });
    expect(result).toMatchObject({ state: 'HELD', reason: 'REVIEWER_DENIED' });
    expect(engineering).not.toHaveBeenCalled();
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it.each([true, false])('E07/E11/E12: hidden failure retries once with public feedback (repair succeeds: %s)', async succeeds => {
  const folder = await mkdtemp(join(tmpdir(), 'local-fixture-debt-retry-'));
  try {
    const { options, permission, wrong, good, prompts } = await fixture(join(folder, 'm4.db'), 'direction');
    const result = await runDebtSurgeons({ ...options, worker: async ({ root, prompt }) => {
      prompts.push(prompt);
      const source = prompts.length === 1 ? wrong : succeeds ? good : wrong.replace("return seconds <= 0 ? 'reverse' : 'forward';",
        "if (seconds <= 0) return 'reverse';\n  return 'forward';");
      await writeFile(join(root, file), source); return ok;
    } });
    expect(result.state, JSON.stringify(result)).toBe(succeeds ? 'PR_PENDING' : 'HELD');
    expect(result.attempts[0]).toMatchObject({ challenger: { verdict: 'fail' }, reason: 'BEHAVIOR_DIFFERENCE' });
    expect(result.attempts[1]?.challenger?.verdict).toBe(succeeds ? 'pass' : 'fail');
    expect(result.retries).toBe(1);
    expect(prompts).toHaveLength(2);
    expect(JSON.parse(prompts[1]!)).toMatchObject({ feedback: { category: 'BEHAVIOR_DIFFERENCE', contract: options.publicContract } });
    expect(JSON.stringify([result, prompts])).not.toMatch(/LOCAL_FIXTURE_PRIVATE_SENTINEL|2198123|privateInputs/);
    const store = new NetBuildersStore(options.dbPath);
    try {
      expect(store.get(permission.permissionId)?.revokedAtMs).not.toBeNull();
      expect(store.get(`${permission.permissionId}:retry`)).toMatchObject({ attempt: 2, consumedAtMs: expect.any(Number) });
    } finally { store.close(); }
  } finally { await rm(folder, { recursive: true, force: true }); }
}, 50_000);

it('B05/E06: single-use permissions deny expired, moved, changed-test, changed-policy, changed-environment and changed-plan requests', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'local-fixture-debt-permission-'));
  try {
    const { options, permission } = await fixture(join(folder, 'm4.db'), 'distanceLabel');
    const store = new NetBuildersStore(options.dbPath);
    try {
      const current = { ...options.current, currentTimeMs: Date.now() };
      for (const changed of [{ currentTimeMs: permission.expiresAtMs }, { baselineSha: 'changed' },
        { testTreeDigest: 'changed' }, { policyVersion: 'changed' }, { environmentDigest: 'changed' }, { challengePlanDigest: 'changed' }]) {
        expect(store.consume(permission.permissionId, { ...current, ...changed })).toBe(false);
      }
      expect(store.consume(permission.permissionId, current)).toBe(true);
      expect(store.consume(permission.permissionId, current)).toBe(false);
    } finally { store.close(); }
  } finally { await rm(folder, { recursive: true, force: true }); }
});
