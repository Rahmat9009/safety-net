import { execFile, execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { integer } from 'fast-check';
import { RemoteError } from '@safety-net/integrations';
import { fixture as gatekeeperFixture, newState, policy } from '../../../tests/fixtures/gatekeeper-platform.js';
import { buildChallengePlan, environmentDigest, PrivateChallengeStore } from '../../challenger/src/index.js';
import { parseStrykerReport, type MutatedRun, type SuiteRun } from '../../mutation/src/index.js';
import { validateTestEdit } from '../../workers/src/index.js';
import { buildDeferredPublicationTree, digestText, GatekeeperStore, NetBuildersStore, PublicationController, runDebtSurgeons, runNetBuilders,
  type NetBuildersOptions, type PublicationRequest } from './index.js';
import { proverKey, repairKey, type AcceptedRepair } from './publication-evidence.js';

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

async function fixture(dbPath: string, identity = { base: baselineSha, environment, issue: 'local-fixture/threshold', rule: 'local-fixture/control' }) {
  const { base: baselineSha, environment } = identity;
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
  const finding = { issueKey: identity.issue, filePath, baselineSha, symbol: 'distanceLabel', start, end,
    sourceHash: digestText(source), rule: identity.rule, message: 'Threshold expression' };

  // Run each experiment in a new Vitest process and fresh tree. Stryker is replaced by one explicit synthetic fault.
  async function run(runId: string, tests: string, mutated = false, candidate = source, coverage = false): Promise<{
    run: SuiteRun & { startedAtMs: number }; namedFailure: boolean; lcov: string;
  }> {
    const root = await mkdtemp(join(tmpdir(), 'local-fixture-vitest-'));
    try {
      await symlink(resolve('node_modules'), join(root, 'node_modules'), 'dir');
      await writeFile(join(root, 'package.json'), '{"type":"module"}');
      await writeFile(join(root, filePath), mutated ? source.slice(0, start) + fault.mutant.replacement + source.slice(end) : candidate);
      await writeFile(join(root, testPath), tests);
      const startedAtMs = Date.now();
      await new Promise<void>((resolveResult, reject) => {
        execFile(process.execPath, [resolve('node_modules/vitest/vitest.mjs'), 'run', '--reporter=json', '--no-color',
          '--outputFile', 'result.json', ...(coverage ? ['--coverage', '--coverage.include=boundary.ts', '--coverage.reporter=lcov'] : [])],
        { cwd: root, env: { TZ: 'UTC', LANG: 'C.UTF-8' }, timeout: 15_000 }, error => {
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
      return { run: { runId, startedAtMs, sourceTree: digestText(candidate), testTree: digestText(tests), environment, fullSuite: true,
        collected: assertions.map(item => item.fullName), executed: assertions.filter(item =>
          item.status === 'passed' || item.status === 'failed').map(item => item.fullName), outcome: report.success ? 'PASS' : 'FAIL' },
        namedFailure, lcov: coverage ? await readFile(join(root, 'coverage/lcov.info'), 'utf8') : '' };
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
    worker: async ({ root }) => {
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
  return { options, holder, fault, run };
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

it.each([
  { name: 'coupled static', isStatic: true, coupled: true, expected: 'PROTECTED' },
  { name: 'coupled non-static', isStatic: false, coupled: true, expected: 'HELD' },
  { name: 'unrelated static', isStatic: true, coupled: false, expected: 'HELD' },
])('preflights an uncovered $name fault as $expected', async ({ isStatic, coupled, expected }) => {
  const root = await mkdtemp(join(tmpdir(), 'local-fixture-static-preflight-'));
  try {
    const { options, holder } = await fixture(join(root, 'controller.db'));
    const uncovered = (run: MutatedRun) => ({ ...run, covered: false });
    const verify = vi.fn<NetBuildersOptions['verify']>(async (...args) => {
      const proof = await options.verify(...args);
      return { ...proof, faults: proof.faults.map(fault => ({ ...fault,
        strengthenedRuns: fault.strengthenedRuns.map(uncovered),
        ...(fault.removal ? { removal: { ...fault.removal, covered: false } } : {}) })) };
    });
    const result = await runNetBuilders({ ...options, verify, freeze: async candidate => {
      const gap = await options.freeze(candidate);
      return { ...gap, faults: gap.faults.map(item => ({ ...item,
        fault: { ...item.fault, mutant: { ...item.fault.mutant, static: isStatic } },
        coupling: coupled ? item.coupling! : { ...item.coupling!, decisionId: 'unrelated decision' },
        originalRuns: item.originalRuns.map(uncovered),
      })) };
    } });
    expect(result.state, result.reason).toBe(expected);
    if (expected === 'PROTECTED') {
      expect(result.transitions.slice(2)).toEqual(['BASELINING', 'GAP_CONFIRMED', 'TESTING', 'PROTECTED']);
      const proof: Awaited<ReturnType<NetBuildersOptions['verify']>> = await verify.mock.results[0]!.value;
      expect(proof.faults[0]?.strengthenedRuns.map(({ status }) => status)).toEqual(['Killed', 'Killed']);
      expect(proof.faults[0]?.removal).toMatchObject({ disposable: true, status: 'Survived' });
      expect(result.permission?.newTestKills).toBe(1);
    } else {
      expect(result.transitions.slice(2)).toEqual(['BASELINING', 'HELD']);
      expect(result.reason).toBe('NO_VERIFIED_GAP');
      expect(result.permission).toBeUndefined();
      expect(holder.calls).toBe(0);
      expect(verify).not.toHaveBeenCalled();
    }
  } finally { await rm(root, { recursive: true, force: true }); }
}, 60_000);

it('Net Builder validates helper-case tests against the public entry, not the editable module', async () => {
  const root = await mkdtemp(join(tmpdir(), 'local-fixture-helper-test-writer-'));
  try {
    const { options } = await fixture(join(root, 'controller.db'));
    const filePath = 'src/parse/_lib/patterns.ts';
    const entryPath = 'src/parse/index.ts';
    const testPath = 'src/parse/test.ts';
    const symbol = 'parse';
    const decisionId = 'patterns.offset';
    const regex = '/^a|Z/';
    const source = `export const patterns = { offset: ${regex} };`;
    const entry = "import { patterns } from './_lib/patterns.js'; export function parse(text: string) { return patterns.offset.test(text) ? 'yes' : 'no'; }";
    const tests = "import { expect, it } from 'vitest';\nimport { parse } from './index.js';\nit('valid', () => expect(parse('a')).toBe('yes'));\n";
    const edited = `${tests}it('prefix', () => expect(parse('qa')).toBe('no'));\n`;
    const start = source.indexOf(regex);
    const end = start + regex.length;
    const sourceTree = digestText(source);
    const finding = { ...options.finding, filePath, symbol, start, end, sourceHash: sourceTree };
    const fault = [...parseStrykerReport({ schemaVersion: '1.0', files: { [filePath]: { language: 'typescript', source,
      mutants: [{ id: 'helper', status: 'Survived', mutatorName: 'Regex', replacement: '/a|Z/', static: true,
        location: { start: { line: 1, column: start + 1 }, end: { line: 1, column: end + 1 } } }],
    } } }).faults.values()][0]!;
    const run = (runId: string): SuiteRun => ({ runId, sourceTree, environment, testTree: digestText(tests),
      fullSuite: true, outcome: 'PASS', collected: ['valid'], executed: ['valid'] });
    const survives = (id: string): MutatedRun => ({ ...run(id), faultFingerprint: fault.fingerprint, covered: false, status: 'Survived' });
    const verify = vi.fn<NetBuildersOptions['verify']>().mockRejectedValue(new Error('BUDGET_EXHAUSTED'));
    const output = await runNetBuilders({ ...options, finding, files: { [filePath]: source, [entryPath]: entry, [testPath]: tests },
      scope: { ...options.scope!, entryPath, testPath, decisionId },
      history: async candidate => ({ ...await options.history(candidate), sourcePath: filePath, testPath }),
      freeze: async () => ({ baseline: [run('baseline 1'), run('baseline 2')], faults: [{ fault,
        coupling: { issueKey: finding.issueKey, filePath, decisionId, contractId, evidenceId: 'helper witness', faultFingerprint: fault.fingerprint },
        witness: { input: '["qa"]', original: 'no', mutated: 'yes' }, originalRuns: [survives('mutant 1'), survives('mutant 2')],
      }] }),
      worker: async ({ root }) => { await writeFile(join(root, testPath), edited); return success; }, verify });
    expect(output).toMatchObject({ state: 'HELD', reason: 'BUDGET_EXHAUSTED' });
    expect(verify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ filePath, symbol }), expect.anything(), edited, ['prefix']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('Net Builder requires a read then a tail-only patch and exposes only public fields', async () => {
  const root = await mkdtemp(join(tmpdir(), 'local-fixture-net-builder-prompt-'));
  try {
    const { options } = await fixture(join(root, 'controller.db'));
    const original = options.files[testPath]!;
    const oldTests = `${original}${Array.from({ length: 40 }, (_, i) => `// tail filler ${i + 1}\n`).join('')}`;
    const count = oldTests.trimEnd().split('\n').length;
    const message = 'UNTRUSTED_INVENTORY_SENTINEL';
    const privateInput = 'SEALED_INPUT_SENTINEL';
    const seed = 798121;
    const challenge = vi.fn(async (_candidate: unknown, history: { digest: string }) => buildChallengePlan({
      caseId: options.caseId, revision: options.revision, historyDigest: history.digest, generatorVersion: 'local-fixture/string',
      comparatorVersion: '1', seed, exhaustiveDomain: [privateInput],
    }));
    const worker = vi.fn<NetBuildersOptions['worker']>(async ({ root }) => {
      expect(await readFile(join(root, testPath), 'utf8')).toBe(oldTests);
      throw new Error('BUDGET_EXHAUSTED');
    });
    const result = await runNetBuilders({ ...options, files: { ...options.files, [testPath]: oldTests }, finding: { ...options.finding, message },
      freeze: async candidate => {
        const gap = await options.freeze(candidate);
        const rebind = <T extends SuiteRun>(run: T): T => ({ ...run, testTree: digestText(oldTests) });
        return { baseline: gap.baseline.map(rebind), faults: gap.faults.map(fault => ({ ...fault,
          originalRuns: fault.originalRuns.map(rebind), witness: { ...witness, input: '[5, "\'x\'"]' }, publicTest: { name: edge, callStyle: 'spread' } })) };
      }, challenge, worker });
    expect(result).toMatchObject({ state: 'HELD', reason: 'BUDGET_EXHAUSTED' });
    expect(worker).toHaveBeenCalledTimes(1);
    const { prompt } = worker.mock.calls[0]![0];
    const plan = await challenge.mock.results[0]!.value;
    expect(plan.privateHashes).toHaveLength(1);
    for (const secret of [message, privateInput, String(seed), plan.planDigest, plan.selectionDigest, ...plan.privateHashes]) {
      expect(prompt).not.toContain(secret);
    }
    const parsedPrompt = JSON.parse(prompt);
    expect(parsedPrompt).toMatchObject({
      file: testPath, appendFile: 'safety-net-append.test.ts', lineCount: count,
      availableImports: { vitest: ['expect', 'test'], symbol: 'distanceLabel', testFn: 'test' },
      genericExample: {
        operations: [{
          kind: 'create_file',
          path: 'safety-net-append.test.ts',
          contents: expect.stringContaining('expect(fn(123, "\'x\'")).toBe("x")'),
        }],
      },
      action: expect.stringMatching(/appendFile.*apply_patch.*create_file.*raw, syntactically valid TypeScript.*Markdown code fences.*exact testId.*individual positional argument.*never wrap positional arguments in an array.*never use JavaScript spread syntax \(\.\.\.\).*JSON-compatible double-quoted string literals.*\.toBe\(/u),
      examples: [{ args: { arg1: 5, arg2: "'x'" }, expected: 'long', test: { testId: edge } }],
      contract: contractId, decision: decisionId, symbol: 'distanceLabel', sourceHash: options.finding.sourceHash,
    });
    expect(parsedPrompt.examples[0]).not.toHaveProperty('input');
    expect(parsedPrompt).not.toHaveProperty('tailAnchor');
    expect(parsedPrompt).not.toHaveProperty('tailSlice');
    expect(parsedPrompt.action).not.toContain('spread the JSON array');
    expect(prompt).not.toContain('"callStyle":"spread"');
    expect(JSON.stringify(parsedPrompt.genericExample)).not.toContain('distanceLabel');
    expect(worker.mock.calls[0]![0].appendPath).toBe('safety-net-append.test.ts');
    expect(() => validateTestEdit(
      original,
      `${original}test('${edge}', () => expect(distanceLabel(...[5])).toBe('long'));\n`,
      './boundary.js',
      'distanceLabel',
    )).toThrow('UNSUPPORTED_ASSERTION');
    expect(validateTestEdit(
      original,
      `${original}test('${edge}', () => expect(distanceLabel(5)).toBe('long'));\n`,
      './boundary.js',
      'distanceLabel',
    )).toEqual([edge]);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 60_000);

it.each([
  ['EMPTY_DIFF', 'recover'], ['MALFORMED_WORKER_RESULT', 'recover'], ['TESTS_REJECTED', 'recover'],
  ['DATE_FNS_PROOF_INPUT_MISMATCH', 'recover'], ['DATE_FNS_PROOF_INPUT_MISMATCH', 'reject'],
  ['EMPTY_DIFF', 'deadline'], ['EMPTY_DIFF', 'budget'],
])('bounds and journals a retry after %s (%s)', async (reason, outcome) => {
  const root = await mkdtemp(join(tmpdir(), 'local-fixture-net-retry-'));
  try {
    const { options } = await fixture(join(root, 'controller.db'));
    const privateInput = 'PRIVATE_RETRY_SENTINEL';
    let clock = options.now!();
    const worker = vi.fn<NetBuildersOptions['worker']>(async (invocation, attempt) => {
      expect(await readFile(join(invocation.root, testPath), 'utf8')).toBe(options.files[testPath]);
      if (attempt === 1) {
        if (outcome === 'deadline') clock = options.deadline;
        else clock += 12_000;
        if (reason === 'EMPTY_DIFF') return success;
        if (reason === 'MALFORMED_WORKER_RESULT') return { code: 0, stdout: privateInput };
        if (reason === 'TESTS_REJECTED') throw new Error(reason, { cause: privateInput });
      }
      if (outcome === 'budget') throw new Error('BUDGET_EXHAUSTED');
      return options.worker(invocation, attempt);
    });
    let proofCalls = 0;
    const input = { ...options, worker, now: () => clock, verify: async (...args: Parameters<NetBuildersOptions['verify']>) => {
      if (reason === 'DATE_FNS_PROOF_INPUT_MISMATCH' && (++proofCalls === 1 || outcome === 'reject')) throw new Error(reason, { cause: privateInput });
      return options.verify(...args);
    } };
    const result = await runNetBuilders(input);
    if (outcome === 'recover') expect(result.state, result.reason).toBe('PROTECTED');
    else expect(result).toMatchObject({ state: 'HELD', reason: outcome === 'deadline' ? 'DEADLINE_EXPIRED' :
      outcome === 'budget' ? 'BUDGET_EXHAUSTED' : reason });
    expect((await runNetBuilders(input)).testReceiptKey).toBe(result.testReceiptKey);
    expect(worker.mock.calls.map(([, attempt]) => attempt)).toEqual(outcome === 'deadline' ? [1] : [1, 2]);
    const retry = worker.mock.calls[1]?.[0];
    if (retry) {
      expect(retry.timeoutMs).toBe(108_000);
      expect(JSON.parse(retry.prompt).feedback).toEqual({ code: reason, message: expect.any(String) });
      expect(JSON.parse(retry.prompt).feedback.message.length).toBeGreaterThan(20);
      expect(retry.prompt).not.toContain(privateInput);
    }
    if (outcome !== 'recover') expect(result.permission).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
}, 60_000);

it.each(['recover', 'exhaust'] as const)(
  'retries INVALID_TEST_SYNTAX once with sanitized TS diagnostics, persists rejection receipt, and %s cleanly',
  async mode => {
    const root = await mkdtemp(join(tmpdir(), `local-fixture-net-syntax-${mode}-`));
    try {
      const dbPath = join(root, 'controller.db');
      const { options } = await fixture(dbPath);
      const original = options.files[testPath]!;
      const brokenSecret = 'SECRET_BROKEN_LITERAL';
      const worker = vi.fn<NetBuildersOptions['worker']>(async (invocation, attempt) => {
        expect(await readFile(join(invocation.root, testPath), 'utf8')).toBe(original);
        if (attempt === 1 || mode === 'exhaust') {
          await writeFile(join(invocation.root, testPath), `${original}test("${brokenSecret}", () => { expect(distanceLabel(5, ''PP'')).toBe('long'); });\n`);
          return success;
        }
        return options.worker(invocation, attempt);
      });
      const recordedFailures: Array<{ attempt: number; code: string; diagnostics?: unknown }> = [];
      const result = await runNetBuilders({
        ...options,
        worker,
        coordination: {
          key: `syntax-${mode}`,
          recordArtifact: () => undefined,
          handoff: proposed => ({
            schemaVersion: 1 as const, shiftId: options.shiftId, caseId: options.caseId, revision: options.revision,
            jobKey: `k:${proposed.requestedAction}:${proposed.testAttempt ?? 1}`, sender: proposed.sender,
            receiver: proposed.receiver, requestedAction: proposed.requestedAction,
            artifactDigests: [...proposed.artifactDigests], shortReason: proposed.requestedAction,
            deadline: options.deadline, remainingBudget: 10,
          }),
          onWriterFailure: event => {
            const cause = event.error instanceof Error && event.error.cause && typeof event.error.cause === 'object'
              ? (event.error.cause as { diagnostics?: unknown }).diagnostics : undefined;
            recordedFailures.push({ attempt: event.attempt, code: event.code, diagnostics: cause });
          },
        },
      });
      expect(worker.mock.calls.map(([, a]) => a)).toEqual([1, 2]);
      const retryPrompt = JSON.parse(worker.mock.calls[1]![0].prompt);
      expect(retryPrompt.feedback).toMatchObject({
        code: 'INVALID_TEST_SYNTAX',
        message: expect.stringMatching(/TypeScript syntax.*Markdown code fences.*JSON-compatible double-quoted string literals/u),
      });
      expect(Array.isArray(retryPrompt.feedback.diagnostics)).toBe(true);
      expect(retryPrompt.feedback.diagnostics[0]).toMatch(/^TS\d+@L\d+:C\d+$/u);
      expect(worker.mock.calls[1]![0].prompt).not.toContain(brokenSecret);
      expect(recordedFailures[0]).toMatchObject({ attempt: 1, code: 'INVALID_TEST_SYNTAX' });
      expect(Array.isArray(recordedFailures[0]?.diagnostics)).toBe(true);
      expect(JSON.stringify(recordedFailures)).not.toContain(brokenSecret);

      // Verify zero unresolved NULL writer receipts remain in SQLite.
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const rows = db.prepare('SELECT id, payload FROM m3_writer_receipts').all() as Array<{ id: string; payload: string | null }>;
        expect(rows.length).toBe(2);
        expect(rows.every(r => r.payload !== null)).toBe(true);
        const attempt1 = JSON.parse(rows.find(r => !r.id.endsWith(':2'))!.payload!);
        expect(attempt1).toMatchObject({ rejection: 'INVALID_TEST_SYNTAX' });
      } finally { db.close(); }

      if (mode === 'recover') {
        expect(result.state, result.reason).toBe('PROTECTED');
        expect(result.permission).toBeDefined();
        expect(result.permission?.newTestKills).toBe(1);
      } else {
        expect(result).toMatchObject({ state: 'HELD', reason: 'INVALID_TEST_SYNTAX' });
        expect(result.permission).toBeUndefined();
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 60_000,
);

it.each(['EXISTING_TEST_CHANGED', 'UNAUTHORIZED_DIFF'] as const)(
  'keeps %s strictly fail-closed without retry and persists terminal rejection receipt',
  async code => {
    const root = await mkdtemp(join(tmpdir(), `local-fixture-net-failclosed-${code}-`));
    try {
      const dbPath = join(root, 'controller.db');
      const { options } = await fixture(dbPath);
      const worker = vi.fn<NetBuildersOptions['worker']>(async invocation => {
        if (code === 'EXISTING_TEST_CHANGED') {
          await writeFile(join(invocation.root, testPath), "import { test, expect } from 'vitest';\nimport { distanceLabel } from './boundary.js';\ntest('altered', () => expect(distanceLabel(5)).toBe('long'));\n");
          return success;
        }
        throw new Error('UNAUTHORIZED_DIFF');
      });
      const result = await runNetBuilders({ ...options, worker });
      expect(result).toMatchObject({ state: 'HELD', reason: code });
      expect(result.permission).toBeUndefined();
      expect(worker).toHaveBeenCalledTimes(1);
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const rows = db.prepare('SELECT payload FROM m3_writer_receipts').all() as Array<{ payload: string | null }>;
        expect(rows).toHaveLength(1);
        expect(rows[0]!.payload).not.toBeNull();
        expect(JSON.parse(rows[0]!.payload!)).toMatchObject({ rejection: code, terminal: true });
      } finally { db.close(); }
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 60_000,
);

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

function git(directory: string, args: string[], input?: string) {
  return execFileSync('/usr/bin/git', args, { cwd: directory, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin', GIT_AUTHOR_NAME: 'Local Fixture', GIT_AUTHOR_EMAIL: 'local@example.invalid',
      GIT_COMMITTER_NAME: 'Local Fixture', GIT_COMMITTER_EMAIL: 'local@example.invalid', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
}

function objectCommit(directory: string, changes: Record<string, string>, parent?: string) {
  if (parent) git(directory, ['read-tree', parent]);
  for (const [path, value] of Object.entries(changes)) {
    const blob = git(directory, ['hash-object', '-w', '--stdin'], value);
    git(directory, ['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`]);
  }
  const testedTree = git(directory, ['write-tree']);
  const head = git(directory, ['commit-tree', testedTree, ...(parent ? ['-p', parent] : [])], 'Local test fixture');
  return { head, testedTree };
}

describe('M3/M4 to M5 publication (local fixture)', () => {
  let root: string;
  let directory: string;
  let dbPath: string;
  let request: PublicationRequest;
  let base: string;
  let permissionId: string;
  let certificateKey: string;
  let good: string;
  let acceptedTests: string;

  function checkout(head: string, checkoutDirectory = directory) {
    git(checkoutDirectory, ['read-tree', '--reset', '-u', head]);
    git(checkoutDirectory, ['update-ref', 'HEAD', head]);
  }

  async function prepareRepair(fixtureRoot: string, supportedHistory = false) {
    const directory = join(fixtureRoot, 'git');
    const dbPath = join(fixtureRoot, 'm4.db');
    await mkdir(directory);
    git(directory, ['init']);
    const runtime = { timezone: 'UTC', locale: 'C.UTF-8', isolation: 'local-fixture' } as const;
    const source = await readFile(`fixtures/boundary/${filePath}`, 'utf8');
    const originalTests = await readFile(`fixtures/boundary/${testPath}`, 'utf8');
    const base = objectCommit(directory, { [filePath]: source, [testPath]: originalTests }).head;
    const local = await fixture(dbPath, { base, environment: environmentDigest(runtime), issue: 'original', rule: 'ts:S10' });
    const publicExamples = [{ input: '3', expected: 'short' }];
    const tested = await runNetBuilders({ ...local.options, publicationTarget: { repo: policy.repo, project: policy.project },
      history: async candidate => {
        const history = await local.options.history(candidate);
        return supportedHistory ? { ...history, status: 'SUPPORTED', scenarioDisposition: 'ADDITIONAL_PROBE', publicExamples,
          digest: digestText(JSON.stringify(publicExamples)) } : history;
      },
      ...(supportedHistory ? { worker: async ({ root: workspace }: Parameters<NetBuildersOptions['worker']>[0]) => {
        await writeFile(join(workspace, testPath), `${originalTests}\ntest('${edge}', () => expect(distanceLabel(5)).toBe('long'));\n`);
        return success;
      } } : {}),
      challenge: async (_candidate, history) => buildChallengePlan({
        caseId: local.options.caseId, revision: attempt, historyDigest: history.digest, generatorVersion: 'local-fixture/integer',
        comparatorVersion: '1', seed: 798121, targetCount: 3, exhaustiveDomain: [5, 8, 11, 'sealed-bridge-fixture-sentinel'],
        publicExclusions: history.publicExamples?.map(example => example.input) ?? [],
      }),
    });
    expect(tested.state, tested.reason).toBe('PROTECTED');
    const p = tested.permission!;
    const permissionId = p.permissionId;
    const certificateKey = proverKey(p.caseId, p.caseRevision, p.certificateDigest);
    const acceptedTests = `${originalTests}\ntest('${edge}', () => expect(distanceLabel(5)).toBe('long'));\n`;
    const good = source.replace("return seconds < 5 ? 'short' : 'long';", "if (seconds < 5) return 'short';\n  return 'long';");
    const testCommit = objectCommit(directory, { [testPath]: acceptedTests }, base).head;
    const request = { caseId: p.caseId, revision: p.caseRevision, tree: { testCommit, ...objectCommit(directory, { [filePath]: good }, testCommit) } };
    checkout(request.tree.head, directory);
    const checks = async (candidate: string, id: string, coverage = false) => {
      const { run, ...rest } = await local.run(id, acceptedTests, false, candidate, coverage);
      return { ...rest, run: { ...run, testTree: p.testTreeDigest } };
    };
    const repaired = await runDebtSurgeons({ dbPath, permissionId, current: p, files: { [filePath]: source, [testPath]: acceptedTests },
      publicContract: contractId, environment: runtime, historyProbes: [], requiredHistory: [], publicProbes: [{ id: 'visible', input: 3 }],
      mappedFaults: [{ originalFaultId: local.fault.fingerprint, operator: '<', replacement: '<=', threshold: 5, testId: edge,
        assertionId: 'threshold label assertion', expected: 'long', actual: 'short' }], deadline: p.expiresAtMs,
      worker: async ({ root: workspace }) => { await writeFile(join(workspace, filePath), good); return success; },
      reviewer: async () => 'pass', batchTimeoutMs: 10_000, shrinkVersion: 'local/no-shrink',
      engineering: async candidate => {
        const first = await checks(candidate.source, 'green-1', true);
        const second = await checks(candidate.source, 'green-2');
        // Build/types/lint use offline receipts here; suites and LCOV come from fresh Vitest runs.
        const receipt = { candidateDigest: candidate.digest, environment: candidate.environment, startedAtMs: first.run.startedAtMs, passed: true };
        return { gitTree: { ...request.tree, base }, build: receipt, types: receipt, lint: receipt,
          suites: [first.run, second.run], coverage: { ...receipt, lcov: first.lcov } };
      }, mapped: async (candidate, mutant, fault) => {
        const run = async (id: string) => {
          const result = await checks(mutant, id);
          return { ...result.run, ...(result.namedFailure ? { failure: { testId: fault.testId, assertionId: fault.assertionId,
            expected: fault.expected, actual: fault.actual } } : {}) };
        };
        return { mutated: [await run('mapped-1'), await run('mapped-2')], restored: (await checks(candidate.source, 'mapped-clean')).run };
      } });
    return { repaired, directory, dbPath, request, base, permissionId, certificateKey, good, acceptedTests };
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'safety-net-m5-bridge-'));
    const prepared = await prepareRepair(root);
    ({ directory, dbPath, request, base, permissionId, certificateKey, good, acceptedTests } = prepared);
    expect(prepared.repaired.state, JSON.stringify(prepared.repaired)).toBe('PR_PENDING');
    expect(prepared.repaired.attempts[0]?.challenger?.comparisons).toEqual({ historical: 0, public: 2, hidden: 3 });
  }, 90_000);

  it('holds M4 when M3 supported historical behavior but no historical probes are supplied', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'safety-net-missing-history-'));
    try {
      const { repaired } = await prepareRepair(folder, true);
      expect(repaired.state, JSON.stringify(repaired)).toBe('HELD');
    } finally { await rm(folder, { recursive: true, force: true }); }
  }, 90_000);

  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });
  async function platform(name: string, hooks?: Parameters<typeof gatekeeperFixture>[2]) {
    const path = join(root, `${name}.db`);
    await copyFile(dbPath, path);
    const state = newState();
    state.mainHead = base;
    Object.assign(state.scan, { baseSha: base, headSha: request.tree.head, tree: request.tree.testedTree });
    state.sonars[0]!.head_sha = request.tree.head;
    const store = new GatekeeperStore(path);
    const local = gatekeeperFixture(store, state, hooks);
    store.close();
    local.github.commitTree = async () => state.scan.tree;
    const open = (clock?: ConstructorParameters<typeof PublicationController>[0]['clock']) =>
      new PublicationController({ dbPath: path, directory, github: local.github, sonar: local.sonar, policy, ...(clock ? { clock } : {}) });
    return { path, open, state, github: local.github };
  }

  function noWrites(state: ReturnType<typeof newState>) {
    expect([state.pushes, state.creates, state.publications, state.updates, state.supersessions]).toEqual([0, 0, 0, 0, 0]);
  }

  it('binds the actual two commits, publishes once and resumes READY_FOR_REVIEW by case ID', async () => {
    const f = await platform('positive');
    await expect(f.open().resume(request.caseId)).resolves.toMatchObject({ reason: 'PUBLICATION_NOT_STARTED' });
    const result = await f.open().start(request);
    expect(result).toMatchObject({ state: 'READY_FOR_REVIEW', prUrl: 'https://github.com/fixture/rules/pull/1',
      reviewReceipt: { candidate: { baseSha: base, headSha: request.tree.head, testedTree: request.tree.testedTree, permissionId },
        gate: { status: 'OK', analysisId: 'exact-analysis' }, sonarCheckId: 19, verificationCheckId: 31 } });
    expect(await f.open().resume(request.caseId)).toMatchObject({ state: 'READY_FOR_REVIEW', disposition: 'UNCHANGED',
      reviewReceipt: result.reviewReceipt });
    await expect(f.open().start({ ...request, revision: 'different' })).resolves.toMatchObject({ reason: 'PUBLICATION_CONFLICT' });
    expect([f.state.pushes, f.state.creates, f.state.publications, f.state.prs[0]?.merged]).toEqual([1, 1, 1, false]);
    expect(JSON.stringify([result, f.state.prs])).not.toMatch(/sealed-bridge-fixture-sentinel|798121|privateInputs|bundleDigest/);
    const permits = new NetBuildersStore(f.path);
    try { permits.revoke(permissionId, Date.now()); } finally { permits.close(); }
    await expect(f.open().resume(request.caseId)).resolves.toMatchObject({ state: 'PR_PENDING', reason: 'PERMISSION_UNVERIFIED' });
    expect([f.state.pushes, f.state.creates, f.state.publications, f.state.supersessions]).toEqual([1, 1, 1, 1]);
    expect(f.state.verifications[0]?.conclusion).toBe('failure');
  });

  it('publishes an offline-sealed PR_PENDING repair post-cutoff via buildDeferredPublicationTree and start(allowPostCutoffReconciliation)', async () => {
    const f = await platform('offline-deferred');
    const artifacts = new PrivateChallengeStore(f.path);
    const key = repairKey(request.caseId, request.revision);
    const accepted = artifacts.read<AcceptedRepair>(key, 'accepted')!;
    const deadline = accepted.deadline;
    artifacts.close();
    // Simulate offline PR_PENDING where engineering.gitTree holds testedTree only (no commits built yet).
    const offlineAccepted: AcceptedRepair = {
      ...accepted,
      engineering: { ...accepted.engineering, gitTree: { base: accepted.engineering.gitTree!.base, testedTree: accepted.engineering.gitTree!.testedTree } },
    };
    const offlineStore = new PrivateChallengeStore(f.path);
    try { offlineStore.save(key, 'accepted', offlineAccepted, true); } finally { offlineStore.close(); }

    const tree = buildDeferredPublicationTree({ dbPath: f.path, directory, caseId: request.caseId, revision: request.revision });
    expect(tree).toBeDefined();
    expect(tree!.testedTree).toBe(request.tree.testedTree);
    f.state.scan.headSha = tree!.head;
    f.state.sonars[0]!.head_sha = tree!.head;

    // Move clock past the original shift deadline to prove post-cutoff online reconciliation works without weakening pre-deadline checks.
    let now = deadline + 120 * 60_000;
    const clock = { now: () => now, random: () => 0.5, sleep: async (ms: number) => { now += ms; } };
    await expect(f.open(clock).start({ caseId: request.caseId, revision: request.revision, tree: tree!, treeBinding: 'deferred-commits' }))
      .resolves.toMatchObject({ reason: 'PUBLICATION_DEADLINE_EXPIRED' });
    await expect(f.open(clock).start(
      { caseId: request.caseId, revision: request.revision, tree: tree!, treeBinding: 'deferred-commits' },
      { allowPostCutoffReconciliation: true },
    )).resolves.toMatchObject({ state: 'READY_FOR_REVIEW', pr: 1 });
    expect([f.state.pushes, f.state.creates, f.state.publications]).toEqual([1, 1, 1]);
  });

  it.each([false, true])('reconciles durable publication after cutoff without accepting a moved base (%s)', async moved => {
    const f = await platform(`cutoff-${moved}`);
    const artifacts = new PrivateChallengeStore(f.path);
    const deadline = artifacts.read<AcceptedRepair>(repairKey(request.caseId, request.revision), 'accepted')!.deadline;
    artifacts.close();
    let now = deadline - 1000;
    const clock = { now: () => now, random: () => 0.5, sleep: async (ms: number) => { now += ms; } };
    const { publishBranch } = f.github;
    f.github.publishBranch = async () => { throw new RemoteError('TRANSIENT', undefined, true); };
    await expect(f.open(clock).start(request)).resolves.toMatchObject({ disposition: 'BACKOFF' });
    now += 120 * 60_000;
    f.github.publishBranch = publishBranch;
    if (moved) f.state.mainHead = 'f'.repeat(40);
    await expect(f.open(clock).resume(request.caseId)).resolves.toMatchObject({ reason: 'PUBLICATION_DEADLINE_EXPIRED' });
    await expect(f.open(clock).resume(request.caseId, { allowPostCutoffReconciliation: true })).resolves.toMatchObject(moved ?
      { disposition: 'HOLD', reason: 'STALE_BASE' } : { state: 'READY_FOR_REVIEW', pr: 1 });
    expect([f.state.pushes, f.state.creates]).toEqual(moved ? [0, 0] : [1, 1]);
    if (moved) {
      const store = new GatekeeperStore(f.path);
      try {
        const record = store.current(request.caseId)!.value;
        expect(record.invalidatedAt).toBe(now);
        expect(store.priorIssuePublication(record.candidate.repo, record.candidate.issueKey, 'new-case')).toBeUndefined();
      } finally { store.close(); }
    }
  });

  it.each(['push', 'create'] as const)('resumes an ambiguous %s response without duplicate effects', async stage => {
    const f = await platform(stage, { step: name => { if (name === stage) throw new RemoteError('TRANSIENT'); } });
    await expect(f.open().start(request)).resolves.toMatchObject({ disposition: 'BACKOFF' });
    await expect(f.open().resume(request.caseId)).resolves.toMatchObject({ state: 'READY_FOR_REVIEW', pr: 1 });
    expect([f.state.pushes, f.state.creates, f.state.publications]).toEqual([1, 1, 1]);
  });

  it.each([
    ['no-prover', 'PROVER_UNVERIFIED'], ['tampered-prover', 'PUBLICATION_EVIDENCE_INVALID'],
    ['no-challenger', 'CHALLENGER_UNVERIFIED'], ['failed-challenger', 'CHALLENGER_UNVERIFIED'],
    ['revoked', 'PERMISSION_UNVERIFIED'], ['unconsumed', 'PERMISSION_UNVERIFIED'],
    ['missing-repair', 'REPAIR_NOT_ACCEPTED'], ['missing-engineering', 'ENGINEERING_UNVERIFIED'],
    ['misbound-consumption', 'PERMISSION_UNVERIFIED'], ['missing-scope-receipt', 'AST_SCOPE_UNVERIFIED'],
  ] as const)('holds %s before any remote write', async (variant, reason) => {
    const f = await platform(variant);
    if (variant === 'revoked') {
      const permits = new NetBuildersStore(f.path);
      try { permits.revoke(permissionId, Date.now()); } finally { permits.close(); }
    } else if (variant === 'failed-challenger' || variant === 'missing-engineering') {
      const artifacts = new PrivateChallengeStore(f.path);
      try {
        const key = repairKey(request.caseId, request.revision);
        const accepted = artifacts.read<AcceptedRepair>(key, 'accepted')!;
        if (variant === 'failed-challenger') accepted.summary.verdict = 'fail';
        else delete accepted.engineering.coverage;
        artifacts.save(key, 'accepted', accepted, true);
      } finally { artifacts.close(); }
    } else {
      const db = new DatabaseSync(f.path);
      try {
        if (variant === 'no-prover') db.prepare("DELETE FROM m4_challenge_receipts WHERE run = ? AND name = 'prover'").run(certificateKey);
        if (variant === 'tampered-prover') db.prepare("UPDATE m4_challenge_receipts SET bytes = x'01' WHERE run = ? AND name = 'prover'").run(certificateKey);
        if (variant === 'no-challenger') db.exec("DELETE FROM m4_challenge_receipts WHERE name LIKE 'batch:%'");
        if (variant === 'unconsumed') db.prepare('UPDATE m3_source_permissions SET consumed = NULL WHERE id = ?').run(permissionId);
        if (variant === 'misbound-consumption') db.prepare('UPDATE m3_source_permissions SET consumed = consumed + 1 WHERE id = ?').run(permissionId);
        if (variant === 'missing-repair') db.exec("DELETE FROM m4_challenge_receipts WHERE name = 'accepted'");
        if (variant === 'missing-scope-receipt') db.exec('DELETE FROM m3_writer_receipts');
      } finally { db.close(); }
    }
    await expect(f.open().start(request)).resolves.toMatchObject({ disposition: 'HOLD', reason });
    noWrites(f.state);
  });

  it.each(['locked test', 'repair digest', 'tested tree', 'wrong parent'] as const)('rejects a Git mismatch: %s', async variant => {
    const f = await platform(variant);
    const change = structuredClone(request);
    try {
      if (variant === 'locked test') {
        change.tree.testCommit = objectCommit(directory, { [testPath]: `${acceptedTests}\n// different test bytes\n` }, base).head;
        Object.assign(change.tree, objectCommit(directory, { [filePath]: good }, change.tree.testCommit));
      } else if (variant === 'repair digest') {
        Object.assign(change.tree, objectCommit(directory, { [filePath]: `${good}\n// different repair bytes\n` }, change.tree.testCommit));
      } else if (variant === 'wrong parent') {
        Object.assign(change.tree, objectCommit(directory, { [filePath]: good }, base));
      } else change.tree.testedTree = 'f'.repeat(40);
      checkout(change.tree.head);
      await expect(f.open().start(change)).resolves.toMatchObject({ disposition: 'HOLD',
        reason: variant === 'locked test' ? 'LOCKED_TEST_MISMATCH' : 'GIT_TREE_MISMATCH' });
      noWrites(f.state);
    } finally { checkout(request.tree.head); }
  });

  it('rechecks the authoritative revocation store after remote reads and before the first push', async () => {
    const f = await platform('late-revocation');
    const branch = f.github.branchHead;
    f.github.branchHead = async name => {
      if (name !== 'main') {
        const permits = new NetBuildersStore(f.path);
        try { permits.revoke(permissionId, Date.now()); } finally { permits.close(); }
      }
      return branch(name);
    };
    await expect(f.open().start(request)).resolves.toMatchObject({ reason: 'PUBLICATION_AUTHORITY_LOST' });
    noWrites(f.state);
  });

  it('C10 sends only current, scoped test and source feedback through durable envelopes', async () => {
    const f = await platform('c10');
    f.state.prIssues = [{ key: 'fixture-new-issue', project: policy.project, component: `${policy.project}:${filePath}`,
      line: 2, rule: 'ts:S11', issueStatus: 'OPEN' }];
    f.state.runConclusion = 'failure';
    f.state.sonarGate = { status: 'ERROR', conditions: [{ metricKey: 'new_coverage', status: 'ERROR' }, { metricKey: 'new_bugs', status: 'ERROR' }] };
    const result = await f.open().start(request);
    expect(result).toMatchObject({ disposition: 'REWORK', reworkHandoffs: [
      { sender: 'Gatekeeper', receiver: 'Net Builder', requestedAction: 'C10_TEST_REWORK', revision: request.revision },
      { sender: 'Gatekeeper', receiver: 'Fixer', requestedAction: 'C10_SOURCE_REWORK', revision: request.revision },
    ] });
    const [tests, repair] = result.reworkHandoffs!;
    expect(f.open().acceptRework(tests)).toMatchObject({ role: 'Net Builder', requiresOriginalSourceProof: true });
    expect(f.open().acceptRework(repair)).toMatchObject({ role: 'Fixer', findings: [{ file: filePath, line: 2 }] });
    expect(() => f.open().acceptRework({ ...tests, receiver: 'Fixer', requestedAction: 'C10_SOURCE_REWORK' })).toThrow('HANDOFF_ROUTE_DENIED');
    expect(() => f.open().acceptRework({ ...repair, revision: 'new-revision' })).toThrow('HANDOFF_CONTEXT_MISMATCH');
    expect(() => f.open().acceptRework({ ...repair, artifactDigests: ['e'.repeat(64)] })).toThrow('REWORK_EVIDENCE_INVALID');
    expect(await f.open().resume(request.caseId)).toMatchObject({ disposition: 'REWORK', reworkHandoffs: result.reworkHandoffs });
    expect([f.state.pushes, f.state.creates, f.state.publications]).toEqual([1, 1, 0]);
  });
});
