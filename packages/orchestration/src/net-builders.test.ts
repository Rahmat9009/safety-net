import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { integer } from 'fast-check';
import { buildChallengePlan } from '../../challenger/src/plan.js';
import { parseStrykerReport, type MutatedRun, type SuiteRun } from '../../mutation/src/index.js';
import { digestText, NetBuildersStore, runNetBuilders, type NetBuildersOptions } from './index.js';

const filePath = 'boundary.ts';
const testPath = 'boundary.test.ts';
const baselineSha = 'a'.repeat(40);
const contractId = 'short below five; otherwise long';
const decisionId = 'seconds < 5';
const edge = 'distance at equality';
const witness = { input: '5', original: 'long', mutated: 'short' };
const environment = digestText('local-fixture:Vitest:UTC');
const attempt = 'local-fixture-attempt';
const success = { code: 0, stdout: JSON.stringify({ schema_version: 1, exit_code: 0,
  outcome: { status: 'completed' }, session_id: 'local-fixture-writer-double' }) };

async function fixture(dbPath: string) {
  const source = await readFile(`fixtures/boundary/${filePath}`, 'utf8');
  const oldTests = await readFile(`fixtures/boundary/${testPath}`, 'utf8');
  const start = source.indexOf(decisionId);
  const end = start + decisionId.length;
  const position = (offset: number) => ({ line: source.slice(0, offset).split('\n').length,
    column: offset - source.lastIndexOf('\n', offset) });
  const fault = [...parseStrykerReport({ schemaVersion: '1.0', files: { [filePath]: { language: 'typescript', source,
    mutants: [{ id: 'local-fixture', status: 'Survived', mutatorName: 'EqualityOperator', replacement: 'seconds <= 5',
      location: { start: position(start), end: position(end) } }],
  } } }).faults.values()][0]!;
  const finding = { issueKey: 'local-fixture/threshold', filePath, baselineSha, symbol: 'distanceLabel', start, end,
    sourceHash: digestText(source), rule: 'local-fixture/control', message: 'Threshold expression' };

  // Run each experiment in a new Vitest process and fresh tree. Stryker is replaced by one explicit synthetic fault.
  async function run(runId: string, tests: string, mutated = false): Promise<{ run: SuiteRun; namedFailure: boolean }> {
    const root = await mkdtemp(join(tmpdir(), 'local-fixture-vitest-'));
    try {
      await symlink(resolve('node_modules'), join(root, 'node_modules'), 'dir');
      await writeFile(join(root, 'package.json'), '{"type":"module"}');
      await writeFile(join(root, filePath), mutated ? source.slice(0, start) + fault.mutant.replacement + source.slice(end) : source);
      await writeFile(join(root, testPath), tests);
      await new Promise<void>((resolveResult, reject) => {
        execFile(process.execPath, [resolve('node_modules/vitest/vitest.mjs'), 'run', '--reporter=json', '--no-color',
          '--outputFile', 'result.json'], { cwd: root, env: { TZ: 'UTC', LANG: 'C.UTF-8' }, timeout: 15_000 }, error => {
          if (error && error.code !== 1) reject(error);
          else resolveResult();
        });
      });
      const report = JSON.parse(await readFile(join(root, 'result.json'), 'utf8')) as { success: boolean; testResults: { assertionResults: {
        fullName: string; status: string; failureMessages: string[];
      }[] }[] };
      const assertions = report.testResults.flatMap(item => item.assertionResults);
      const failures = assertions.filter(assertion => assertion.status === 'failed');
      const namedFailure = failures.length === 1 && failures[0]?.fullName === edge &&
        failures[0].failureMessages.some(message => /expected 'short' to be 'long'/.test(message));
      return { run: { runId, sourceTree: finding.sourceHash, testTree: digestText(tests), environment, fullSuite: true,
        collected: assertions.map(item => item.fullName), executed: assertions.filter(item =>
          item.status === 'passed' || item.status === 'failed').map(item => item.fullName), outcome: report.success ? 'PASS' : 'FAIL' },
        namedFailure };
    } finally { await rm(root, { recursive: true, force: true }); }
  }
  async function mutate(id: string, tests: string): Promise<MutatedRun> {
    const { run: observed, namedFailure } = await run(id, tests, true);
    return { ...observed, covered: observed.executed.includes('distance at 3'), faultFingerprint: fault.fingerprint,
      status: observed.outcome === 'PASS' ? 'Survived' : namedFailure ? 'Killed' : 'RuntimeError',
      ...(namedFailure ? { assertion: { testId: edge, assertionId: 'threshold label assertion', difference: witness } } : {}) };
  }
  const holder = { calls: 0 };
  const now = Date.now();
  const options: NetBuildersOptions = { dbPath, caseId: 'local-fixture/case', shiftId: 'local-fixture/shift',
    revision: attempt, finding, pinnedSha: baselineSha, files: { [filePath]: source, [testPath]: oldTests }, environment,
    deadline: now + 120_000, now: () => now,
    scope: { testPath, contractId, decisionId, directPublicContract: true, clearDecisionLink: true,
      isolatedTest: true, fastRunner: true, singleSmallEdit: true, baselineMs: 100, exclusions: [] },
    history: async () => ({ baselineSha, sourcePath: filePath, testPath, status: 'NO_MATCH', limitations: [], commits: [],
      digest: digestText('local-fixture:no-history') }),
    freeze: async () => ({ baseline: [(await run('base1', oldTests)).run, (await run('base2', oldTests)).run], faults: [{
      fault, coupling: { issueKey: finding.issueKey, filePath, decisionId, contractId,
        evidenceId: 'local-fixture:boundary-probe', faultFingerprint: fault.fingerprint },
      witness, originalRuns: [await mutate('original1', oldTests), await mutate('original2', oldTests)],
    }] }),
    challenge: async (_candidate, history) => buildChallengePlan({ caseId: 'local-fixture/case', revision: attempt,
      historyDigest: history.digest, generatorVersion: 'local-fixture/integer', comparatorVersion: '1', seed: 798121,
      arbitrary: integer({ min: 50_000, max: 60_000 }) }),
    worker: async ({ root, prompt }) => {
      expect(prompt).not.toMatch(/798121|"(?:privateInputs|reserveInputs|seed)"/);
      expect(JSON.parse(prompt)).toEqual({ action: 'Append tests only; preserve original bytes', file: testPath,
        examples: [{ input: '5', expected: 'long' }], contract: contractId, decision: decisionId,
        symbol: 'distanceLabel', sourceHash: finding.sourceHash });
      holder.calls++;
      await writeFile(join(root, testPath), `${oldTests}\ntest('${edge}', () => expect(distanceLabel(5)).toBe('long'));\n`);
      return success;
    },
    verify: async (_candidate, _gap, tests) => ({ additive: [(await run('add1', tests)).run, (await run('add2', tests)).run],
      restored: (await run('restored', tests)).run, exposedInputs: [5], faults: [{ fingerprint: fault.fingerprint,
        intendedAssertion: { testId: edge, assertionId: 'threshold label assertion' },
        strengthenedRuns: [await mutate('killed1', tests), await mutate('killed2', tests)],
        removal: { ...await mutate('removal', oldTests), disposable: true },
      }] }),
  };
  return { options, holder, fault };
}

it('local-fixture: Omega reaches PROTECTED and consumes the exact permission only once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'local-fixture-m3-'));
  try {
    const { options, holder, fault } = await fixture(join(root, 'controller.db'));
    const run = await runNetBuilders(options);
    expect(run.transitions, run.reason).toEqual(['DISCOVERED', 'HISTORY_REVIEW', 'BASELINING', 'GAP_CONFIRMED', 'TESTING', 'PROTECTED']);
    expect(run.handoffs.map(handoff => handoff.receiver)).toEqual(['Historian', 'Prover', 'Challenger', 'Net Builder', 'Prover']);
    expect(JSON.stringify(run)).not.toMatch(/sealed-fixture|798121/);
    expect(run.permission?.requiredFaultIds).toEqual([fault.fingerprint]);
    expect((await runNetBuilders(options)).permission?.permissionId).toBe(run.permission?.permissionId);
    expect(holder.calls).toBe(1);
    const permission = run.permission!;
    const store = new NetBuildersStore(options.dbPath);
    try {
      const context = { ...permission, currentTimeMs: options.now!() + 1 };
      expect(store.consume(permission.permissionId, { ...context, challengePlanDigest: 'other' })).toBe(false);
      expect(store.consume(permission.permissionId, { ...context, approvedSpan: { start: 0, end: 1 } })).toBe(false);
      expect(store.consume(permission.permissionId, context)).toBe(true);
      expect(store.consume(permission.permissionId, context)).toBe(false);
    } finally { store.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
}, 60_000);

it('local-fixture: additive green tests that miss the fault do not earn permission', async () => {
  const root = await mkdtemp(join(tmpdir(), 'local-fixture-missed-fault-'));
  try {
    const { options } = await fixture(join(root, 'controller.db'));
    const run = await runNetBuilders({ ...options, worker: async ({ root: workspace }) => {
      await writeFile(join(workspace, testPath), `${options.files[testPath]}\ntest('${edge}', () => expect(distanceLabel(4)).toBe('short'));\n`);
      return success;
    } });
    expect(run).toMatchObject({ state: 'HELD', reason: 'PROOF_DENIED' });
    expect(run.permission).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
}, 60_000);

it('local-fixture: stale source stops before history, worker or source permission', async () => {
  const root = await mkdtemp(join(tmpdir(), 'local-fixture-denial-'));
  try {
    const { options, holder } = await fixture(join(root, 'controller.db'));
    const history = vi.fn(options.history);
    const run = await runNetBuilders({ ...options, pinnedSha: 'b'.repeat(40), history });
    expect(run.state).toBe('STALE');
    expect(run.permission).toBeUndefined();
    expect(history).not.toHaveBeenCalled();
    expect(holder.calls).toBe(0);
  } finally { await rm(root, { recursive: true, force: true }); }
});
