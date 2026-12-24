import { defineWorkflow, inputStep, outputStep, SqliteWorkflowRunStore, tool, toolStep } from '@future-agi/omega-core';
import { fenceWorkflowRunStore, isLeaseInterruption, runJournaledWorkflow } from './durable-tool-journal.js';
import { assertTransition, type AgentRole, type CaseState } from '@safety-net/domain';
import { canonicalSerialize, promoteReserve, sha256Hex, type ChallengePlan } from '../../challenger/src/plan.js';
import { PrivateChallengeStore, sealedDigest } from '../../challenger/src/index.js';
import type { HistoryRecord } from '../../history/src/historian.js';
import { classifyMutantForIssue, evaluateProof, type MandatoryFault, type ProverEvidence, type SuiteRun } from '../../mutation/src/index.js';
import { DEFAULT_WORKER_TIMEOUT_MS, defaultAppendTestPath, extractTestImports, runScopedTestEdit, validateCollectedTests,
  validWorkerTimeout, type WorkerDriver } from '../../workers/src/index.js';
import { artifactDigestSchema, validateHandoff, type Handoff } from './handoff.js';
import { NetBuildersStore, type ScopedPermission } from './net-builders-store.js';
import { publicPermissionEvidence } from './case-evidence.js';
import { capturePermissionDecision, evaluatePermissionIssuance, evaluatePermissionPrerequisites, permissionPolicyVersion as policyVersion,
  type PermissionDecisionSnapshot } from './permission-counterfactual.js';
import { proverKey, type ProverArtifact } from './publication-evidence.js';
import { digestText, rankInventory, type Candidate, type Finding, type TargetScope } from './scout.js';
import { sourceLines } from './writer-context.js';

export type FrozenFault = Omit<MandatoryFault, 'strengthenedRuns' | 'removal' | 'intendedAssertion'> & {
  publicTest?: { name: string; callStyle: 'spread'; resultKind?: 'date' };
};
interface FrozenGap { baseline: readonly SuiteRun[]; faults: readonly FrozenFault[] }
interface PublicHistory extends HistoryRecord {
  publicExamples?: readonly { input: string; expected: string }[];
}
interface ProofRuns {
  additive: readonly SuiteRun[];
  restored: SuiteRun;
  faults: readonly (Pick<MandatoryFault, 'strengthenedRuns' | 'removal' | 'intendedAssertion'> & { fingerprint: string })[];
  exposedInputs: readonly unknown[];
}
export interface NetBuildersOptions {
  dbPath: string;
  publicationTarget?: { repo: string; project: string };
  shiftId: string;
  caseId: string;
  revision: string;
  finding: Finding;
  scope: TargetScope;
  pinnedSha: string;
  files: Readonly<Record<string, string>>;
  environment: string;
  deadline: number;
  workerTimeoutMs?: number;
  now?: () => number;
  history(candidate: Candidate): Promise<PublicHistory>;
  freeze(candidate: Candidate): Promise<FrozenGap>;
  /** Undefined is an explicit hold before sealing or launching a writer. */
  challenge(candidate: Candidate, history: PublicHistory): Promise<ChallengePlan | undefined>;
  worker(invocation: Parameters<WorkerDriver>[0], attempt: number): ReturnType<WorkerDriver>;
  /** Optional unified-controller intake of evidence produced inside this workflow. */
  coordination?: {
    key: string;
    recordArtifact(producer: AgentRole, kind: string, digest: string): void;
    handoff(proposed: NetBuildersHandoff): Handoff;
    assertActive?: () => void;
    reconcileIncompleteWriter?: (attempt: 1 | 2) => 'retry_safe' | 'hold' | Promise<'retry_safe' | 'hold'>;
    onWriterFailure?: (event: { attempt: 1 | 2; error: unknown; code: string; workspaceBytesChanged?: boolean }) => void;
  };
  verify(candidate: Candidate, gap: FrozenGap, test: string, added: readonly string[]): Promise<ProofRuns>;
}

export type NetBuildersHandoff = Pick<Handoff, 'receiver' | 'requestedAction' | 'artifactDigests'> & {
  state: CaseState; sender: AgentRole; testAttempt?: 2;
};

const retryCodes = [
  'EMPTY_DIFF',
  'TESTS_REJECTED',
  'MALFORMED_WORKER_RESULT',
  'DATE_FNS_PROOF_INPUT_MISMATCH',
  'INVALID_TEST_SYNTAX',
  'UNSUPPORTED_ASSERTION',
  'UNSUPPORTED_TEST',
  'ASSERTION_REQUIRED',
  'DUPLICATE_TEST',
  'NO_ADDITIVE_TEST',
  'SELF_COMPARISON',
] as const;
const terminalPolicyCodes = new Set([
  'EXISTING_TEST_CHANGED',
  'UNAUTHORIZED_DIFF',
  'UNSUPPORTED_DIRECTIVE',
  'SOURCE_READ',
  'MUTATION_AWARE',
  'WORKER_EXIT',
]);
type RetryCode = typeof retryCodes[number];
type RetryFeedback = { code: RetryCode; diagnostics?: readonly string[] };
const retryFeedbackMessage: Readonly<Record<RetryCode, string>> = {
  EMPTY_DIFF: 'Previous attempt made no validated file change. You MUST call apply_patch create_file on appendFile with non-empty test code before replying "Done.".',
  TESTS_REJECTED: 'Previous attempt failed test policy or timed out. Use ONLY availableImports, literal positional arguments (never spread ...), and the exact matcher.',
  MALFORMED_WORKER_RESULT: 'Previous attempt returned an invalid tool or result state. Call ONLY apply_patch create_file on appendFile once, then reply "Done.".',
  DATE_FNS_PROOF_INPUT_MISMATCH: 'Previous attempt did not match the exact calibrated testId or exact individual positional arguments. Copy testId and pass each args.arg1, args.arg2, ... individually (never wrapped in an array [...]).',
  INVALID_TEST_SYNTAX: 'Previous attempt failed TypeScript syntax parsing. Emit ONLY raw, valid TypeScript statements (no Markdown code fences, no imports, no surrounding file content, no extra closing });) and always use JSON-compatible double-quoted string literals.',
  UNSUPPORTED_ASSERTION: 'Previous attempt used an unsupported assertion shape. Pass literal positional arguments (never spread ...) and use expect(symbol(...)).toBe(...) or .toEqual(new Date(...)).',
  UNSUPPORTED_TEST: 'Previous attempt used an unsupported test structure. Emit ONLY top-level test/it or describe statements with string titles and zero-parameter arrow functions using availableImports.',
  ASSERTION_REQUIRED: 'Previous attempt had a test without a valid assertion. Include an explicit expect(...) assertion calling the target symbol with positionalArgs.',
  DUPLICATE_TEST: 'Previous attempt reused an existing test name. Use the exact calibrated testId or a unique descriptive test name.',
  NO_ADDITIVE_TEST: 'Previous attempt added no executable test statement. Emit at least one valid top-level test/it statement in appendFile.',
  SELF_COMPARISON: 'Previous attempt compared an expression to itself. Compare the target function call against the expected literal value.',
};
const SAFE_SYNTAX_DIAG = /^TS(?:\d+|_ERR)(?:@L\d+:C\d+)?$/u;
function extractSyntaxDiagnostics(error: unknown): readonly string[] | undefined {
  if (!(error instanceof Error) || !error.cause || typeof error.cause !== 'object') return undefined;
  const raw = (error.cause as { diagnostics?: unknown }).diagnostics;
  if (!Array.isArray(raw)) return undefined;
  const safe = raw.filter((v): v is string => typeof v === 'string' && SAFE_SYNTAX_DIAG.test(v)).slice(0, 8);
  return safe.length > 0 ? safe : undefined;
}
const rejection = (error: unknown): RetryCode | undefined => {
  if (!(error instanceof Error)) return;
  if (error.message === 'WORKER_TIMEOUT') return 'TESTS_REJECTED';
  return retryCodes.find(code => code === error.message);
};

function parsePositionalArgs(input: string): readonly unknown[] | undefined {
  try {
    const parsed: unknown = JSON.parse(input);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch { return undefined; }
}

interface Checkpoint {
  state: CaseState;
  transitions: CaseState[];
  handoffs: Handoff[];
  candidate?: Candidate;
  history?: PublicHistory;
  gap?: FrozenGap;
  planDigest?: string;
  edit?: Awaited<ReturnType<typeof runScopedTestEdit>>;
  testReceiptKey?: string;
  permission?: ScopedPermission;
  permissionDecisionSnapshot?: PermissionDecisionSnapshot;
  reason?: string;
}

const digest = (value: unknown) => digestText(canonicalSerialize(value));
const terminal = new Set<CaseState>(['HELD', 'STALE', 'OUT_OF_SCOPE', 'ALREADY_PROTECTED', 'PROTECTED']);

function advance(record: Checkpoint, state: CaseState, reason?: string) {
  assertTransition(record.state, state);
  record.state = state;
  record.transitions.push(state);
  if (reason) record.reason = reason;
}

function related(candidate: Candidate) {
  return { issueKey: candidate.issueKey, filePath: candidate.filePath,
    decisionId: candidate.scope.decisionId, contractId: candidate.scope.contractId };
}

function preflight(options: NetBuildersOptions, candidate: Candidate, gap: FrozenGap) {
  const sourceTree = digestText(options.files[candidate.filePath]!);
  const oldTestTree = digestText(options.files[candidate.scope.testPath]!);
  const tests = gap.baseline[0]?.collected ?? [];
  const unique = (ids: readonly string[]) => ids.every(id => id.trim()) && new Set(ids).size === ids.length;
  const green = (run: SuiteRun) => run.fullSuite && run.outcome === 'PASS' && run.sourceTree === sourceTree &&
    run.testTree === oldTestTree && run.environment === options.environment && unique(run.collected) &&
    run.collected.length === tests.length && tests.every(id => run.collected.includes(id) && run.executed.includes(id));
  if (!tests.length || gap.baseline.length !== 2 || !gap.baseline.every(green) || !gap.faults.length ||
      !unique(gap.faults.map(({ fault }) => fault.fingerprint)) || gap.faults.length > 3 ||
      !unique([...gap.baseline, ...gap.faults.flatMap(item => item.originalRuns)].map(run => run.runId))) return 'HELD';
  const faultChecks = gap.faults.map(({ fault, coupling, witness, originalRuns }) => {
    if (classifyMutantForIssue(fault, related(candidate), coupling) !== 'COUPLED' || originalRuns.length !== 2 ||
        !originalRuns.every(run => run.faultFingerprint === fault.fingerprint && (fault.mutant.static === true || run.covered) &&
          run.status === fault.status)) return 'HELD';
    if (fault.status === 'Survived' && witness?.input.trim() && witness.original !== witness.mutated && originalRuns.every(green)) return 'GAP';
    if (fault.status === 'Killed' && originalRuns.every(run => green({ ...run, outcome: 'PASS' }) && run.outcome === 'FAIL' &&
      run.assertion?.assertionId.trim() && tests.includes(run.assertion.testId)) &&
      digest(originalRuns[0]?.assertion) === digest(originalRuns[1]?.assertion)) return 'ALREADY_PROTECTED';
    return 'HELD';
  });
  return faultChecks.includes('HELD') ? 'HELD' : faultChecks.includes('GAP') ? 'GAP' : 'ALREADY_PROTECTED';
}

export async function runNetBuilders(options: NetBuildersOptions) {
  const now = options.now ?? Date.now;
  const workerTimeoutMs = options.workerTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
  if (!validWorkerTimeout(workerTimeoutMs)) throw new Error('INVALID_WORKER_BUDGET');
  const binding = digest([policyVersion, options.shiftId, options.caseId, options.revision, options.finding,
    options.scope, options.pinnedSha, options.files, options.environment, options.deadline,
    ...(options.publicationTarget ? [options.publicationTarget] : []), ...(options.coordination ? [options.coordination.key] : []),
    ...(options.workerTimeoutMs === undefined ? [] : [options.workerTimeoutMs])]);
  const secure = new NetBuildersStore(options.dbPath);
  const rawStore = await SqliteWorkflowRunStore.open(options.dbPath).catch(error => { secure.close(); throw error; });
  const assertActive = options.coordination?.assertActive;
  const store = fenceWorkflowRunStore(rawStore, assertActive);
  const origin: Checkpoint = { state: 'DISCOVERED', transitions: ['DISCOVERED'], handoffs: [] };
  const planKey = `${binding}:plan`;
  const phases = [
    ['scout', 'Scout', 'Historian', 'REVIEW_HISTORY'],
    ['history', 'Historian', 'Prover', 'FREEZE_GAP'],
    ['baseline', 'Prover', 'Challenger', 'SEAL_PLAN'],
    ['challenge', 'Challenger', 'Net Builder', 'ADD_TESTS'],
    ['tests', 'Net Builder', 'Prover', 'VERIFY_TESTS'],
    ['proof', 'Prover', 'Prover', 'PROVE'],
  ] as const;
  type Phase = typeof phases[number];

  function handoff(record: Checkpoint, phase: Phase, index: number, artifacts: readonly unknown[], testAttempt?: 2) {
    const references = artifacts.map(digest);
    if (options.coordination) {
      // Register evidence at the producer, independently of envelope intake. Scout was registered by the case controller.
      if (phase[0] !== 'scout') for (const reference of references) options.coordination.recordArtifact(phase[1], phase[3], reference);
      record.handoffs.push(options.coordination.handoff({ state: record.state, sender: phase[1], receiver: phase[2],
        requestedAction: phase[3], artifactDigests: references, ...(testAttempt ? { testAttempt } : {}) }));
      return;
    }
    const context = { shiftId: options.shiftId, caseId: options.caseId, revision: options.revision,
      jobKey: `${binding}:${phase[0]}${testAttempt ? ':2' : ''}`, state: record.state, now: now(), deadline: options.deadline,
      remainingBudget: phases.length - index, allowedArtifacts: new Set(references) };
    record.handoffs.push(validateHandoff({ schemaVersion: 1, shiftId: context.shiftId, caseId: context.caseId,
      revision: context.revision, jobKey: context.jobKey, sender: phase[1], receiver: phase[2], requestedAction: phase[3],
      deadline: context.deadline, remainingBudget: context.remainingBudget, artifactDigests: references,
      shortReason: phase[3] }, context));
  }

  const testPhase = phases[4];
  const testReceipt = (attempt: number) => `${binding}:test-writer${attempt === 2 ? ':2' : ''}`;
  const timeLeft = () => {
    const ms = Math.min(workerTimeoutMs, options.deadline - now());
    if (!validWorkerTimeout(ms)) throw new Error('DEADLINE_EXPIRED');
    return ms;
  };

  async function writeTests(record: Checkpoint, attempt: 1 | 2, feedback?: RetryFeedback): Promise<RetryFeedback | undefined> {
    const candidate = record.candidate!;
    const { testPath } = candidate.scope;
    const gap = record.gap!;
    if (!record.planDigest || secure.readPlan(planKey)?.planDigest !== record.planDigest) throw new Error('PLAN_NOT_SEALED');
    const entryPath = candidate.scope.entryPath ?? candidate.filePath;
    const testDir = testPath.split('/').slice(0, -1).join('/');
    if (testDir !== entryPath.split('/').slice(0, -1).join('/')) throw new Error('UNSUPPORTED_TEST_LOCATION');
    const publicModule = `./${entryPath.split('/').at(-1)!.replace(/\.tsx?$/, '.js')}`;
    const lines = sourceLines(options.files[testPath]!);
    const lineCount = lines.length;
    const appendPath = defaultAppendTestPath(testPath, options.files);
    const availableImports = extractTestImports(options.files[testPath]!, publicModule, candidate.symbol);
    const testFn = availableImports.testFn ?? 'it';
    const genericExample = {
      operations: [{
        kind: 'create_file',
        path: appendPath,
        contents: `${testFn}("example description", () => {\n  expect(fn(123, "'x'")).toBe("x");\n});\n`,
      }],
    };
    // Only pinned test bytes and explicitly public fields enter the prompt. Retry feedback is a fixed sanitized code + explanation.
    const prompt = JSON.stringify({
      action: `Create ONLY appendFile ("${appendPath}") using apply_patch with ` +
        `{"operations":[{"kind":"create_file","path":"${appendPath}","contents":"<raw TypeScript test statements>"}]} and omit then_run. ` +
        `The controller appends your authored code strictly after the unchanged original file ("${testPath}"), preserving every original byte. ` +
        `Write ONLY raw, syntactically valid TypeScript ${testFn}(...) or describe(...) statements using availableImports. ` +
        'Do NOT include Markdown code fences (```), import statements, surrounding file content, or extra closing braces like });. ' +
        'Do not use write_file, touch any other file, or call shell tools. ' +
        'For each example, use the exact testId when specified and pass each individual positional argument from args ' +
        '(arg1, arg2, ...) directly as separate arguments (for example, symbol(arg1, arg2)); never wrap positional arguments in an array like symbol([...]) and never use JavaScript spread syntax (...). ' +
        'Always use JSON-compatible double-quoted string literals (for example, "\'x\'") for all string arguments and expected strings; never use single-quoted string literals. ' +
        'Use expect(...).toBe(expected) for strings. ' +
        'For resultKind "date", use expect(...).toEqual(new Date(expected)) with the exact expected string. ' +
        'Reply "Done." only after apply_patch succeeds.',
      file: testPath, appendFile: appendPath, lineCount,
      availableImports, genericExample, symbol: candidate.symbol, contract: candidate.scope.contractId, decision: candidate.scope.decisionId,
      sourceHash: candidate.sourceHash,
      examples: gap.faults.flatMap(item => {
        if (!item.witness) return [];
        const positionalArgs = item.publicTest?.callStyle === 'spread' ? parsePositionalArgs(item.witness.input) : undefined;
        const args = positionalArgs !== undefined
          ? Object.fromEntries(positionalArgs.map((value, index) => [`arg${index + 1}`, value]))
          : undefined;
        return [{
          ...(args !== undefined ? { args } : { input: item.witness.input }),
          expected: item.witness.original,
          ...(item.publicTest ? { test: { testId: item.publicTest.name,
            ...(item.publicTest.resultKind === 'date' ? { resultKind: item.publicTest.resultKind } : {}) } } : {}),
        }];
      }).concat(record.history?.publicExamples ?? []),
      ...(feedback ? {
        feedback: {
          code: feedback.code,
          message: retryFeedbackMessage[feedback.code],
          ...(feedback.diagnostics?.length ? { diagnostics: feedback.diagnostics } : {}),
        },
      } : {}),
    });
    const key = testReceipt(attempt);
    assertActive?.();
    const edit = await secure.writeOnce(key, async () => {
      try {
        return await runScopedTestEdit({ files: options.files, testPath, appendPath, publicModule, publicSymbol: candidate.symbol,
          prompt, timeoutMs: timeLeft() }, invocation => options.worker({ ...invocation, timeoutMs: timeLeft() }, attempt));
      } catch (error) {
        const rawCode = error instanceof Error ? error.message : 'TESTS_REJECTED';
        const workspaceBytesChanged = rawCode === 'EMPTY_DIFF' ? false :
          ['INVALID_TEST_SYNTAX', 'EXISTING_TEST_CHANGED', 'UNSUPPORTED_DIRECTIVE', 'NO_ADDITIVE_TEST',
            'UNSUPPORTED_ASSERTION', 'UNSUPPORTED_TEST', 'DUPLICATE_TEST', 'ASSERTION_REQUIRED',
            'SELF_COMPARISON', 'MUTATION_AWARE', 'SOURCE_READ'].includes(rawCode) ? true : undefined;
        options.coordination?.onWriterFailure?.({ attempt, error, code: rawCode, ...(workspaceBytesChanged === undefined ? {} : { workspaceBytesChanged }) });
        if (isLeaseInterruption(error)) throw error;
        assertActive?.();
        const code = rejection(error);
        if (code) {
          const diagnostics = extractSyntaxDiagnostics(error);
          return { rejection: code, ...(diagnostics ? { diagnostics } : {}) };
        }
        if (terminalPolicyCodes.has(rawCode)) {
          return { rejection: rawCode, terminal: true as const };
        }
        throw error;
      }
    }, {
      ...(assertActive ? { beforeClaim: assertActive, beforeCommit: assertActive } : {}),
      ...(options.coordination?.reconcileIncompleteWriter ? {
        reconcileIncomplete: () => options.coordination!.reconcileIncompleteWriter!(attempt),
      } : {}),
    });
    if ('rejection' in edit) {
      if ('terminal' in edit && edit.terminal) throw new Error(edit.rejection);
      return { code: edit.rejection as RetryCode, ...('diagnostics' in edit && edit.diagnostics ? { diagnostics: edit.diagnostics } : {}) };
    }
    timeLeft();
    handoff(record, testPhase, 4, [{ before: edit.before, after: edit.after, sessionId: edit.sessionId }], attempt === 2 ? 2 : undefined);
    record.edit = edit;
    record.testReceiptKey = key;
    return undefined;
  }

  async function step(record: Checkpoint, phase: Phase, index: number) {
    if (terminal.has(record.state)) return;
    if (now() >= options.deadline) { advance(record, 'HELD', 'DEADLINE_EXPIRED'); return; }
    if (phase[0] === 'scout') {
      const ranking = rankInventory([options.finding], path => {
        const source = Object.hasOwn(options.files, path) ? options.files[path] : undefined;
        return source === undefined ? undefined : { sha: options.pinnedSha, source };
      }, () => options.scope);
      const candidate = ranking.candidates[0];
      if (!candidate) { const denied = ranking.rejected[0]!; advance(record, denied.state, denied.reason); return; }
      if (!Object.hasOwn(options.files, candidate.scope.testPath)) { advance(record, 'HELD', 'MISSING_TEST'); return; }
      handoff(record, phase, index, [candidate]);
      record.candidate = candidate;
      advance(record, 'HISTORY_REVIEW');
      return;
    }
    const candidate = record.candidate!;
    if (phase[0] === 'history') {
      const history = structuredClone(await options.history(candidate));
      if (history.baselineSha !== candidate.baselineSha || history.sourcePath !== candidate.filePath ||
          history.testPath !== candidate.scope.testPath || history.status === 'CONFLICT' || !artifactDigestSchema.safeParse(history.digest).success ||
          (history.status === 'SUPPORTED' && !history.publicExamples?.length) || (history.publicExamples?.length ?? 0) > 3) {
        advance(record, 'HELD', 'HISTORY_UNVERIFIED'); return;
      }
      handoff(record, phase, index, [history]);
      record.history = history;
      advance(record, 'BASELINING');
    } else if (phase[0] === 'baseline') {
      const observed = await options.freeze(candidate);
      const gap = { baseline: observed.baseline, faults: observed.faults.map(({ fault, coupling, originalRuns, witness, publicTest }) =>
        ({ fault, originalRuns, ...(coupling ? { coupling } : {}), ...(witness ? { witness } : {}), ...(publicTest ? { publicTest } : {}) })) };
      const verdict = preflight(options, candidate, gap);
      record.gap = gap;
      if (verdict !== 'GAP') { advance(record, verdict, 'NO_VERIFIED_GAP'); return; }
      handoff(record, phase, index, [gap]);
      advance(record, 'GAP_CONFIRMED');
    } else if (phase[0] === 'challenge') {
      let plan = secure.readPlan(planKey);
      if (!plan) {
        const proposed = await options.challenge(candidate, structuredClone(record.history!));
        if (!proposed) { advance(record, 'HELD', 'CHALLENGE_PLAN_HOLD'); return; }
        assertActive?.();
        plan = secure.seal(planKey, proposed);
      }
      if (!plan || plan.status !== 'READY' || plan.caseId !== options.caseId || plan.revision !== options.revision ||
          plan.historyDigest !== record.history?.digest || !artifactDigestSchema.safeParse(plan.planDigest).success ||
          !artifactDigestSchema.safeParse(plan.selectionDigest).success || !plan.privateInputs.length ||
          !validPlanInputs(plan) ||
          record.history?.publicExamples?.some(example => !plan.publicExclusions.includes(example.input)) ||
          (!plan.finiteDomainExhausted && (plan.targetCount < 32 || plan.privateInputs.length < plan.targetCount))) {
        advance(record, 'HELD', 'CHALLENGE_INSUFFICIENT'); return;
      }
      // The private plan is persisted separately; consult it only from the controller.
      record.planDigest = plan.planDigest;
      handoff(record, phase, index, [{ planDigest: plan.planDigest, historyDigest: plan.historyDigest }]);
      advance(record, 'TESTING');
    } else if (phase[0] === 'tests') {
      const first = await writeTests(record, 1);
      const failed = first && await writeTests(record, 2, first);
      if (failed) advance(record, 'HELD', failed.code);
    } else {
      const gap = record.gap!;
      const verify = () => {
        const { test, addedTests } = record.edit!;
        return options.verify(candidate, structuredClone(gap), test, addedTests);
      };
      let observed: ProofRuns;
      try { observed = await verify(); } catch (error) {
        if (rejection(error) !== 'DATE_FNS_PROOF_INPUT_MISMATCH' || record.testReceiptKey !== testReceipt(1)) throw error;
        const failed = await writeTests(record, 2, { code: 'DATE_FNS_PROOF_INPUT_MISMATCH' });
        if (failed) { advance(record, 'HELD', failed.code); return; }
        observed = await verify();
      }
      const edit = record.edit!;
      for (const run of [...observed.additive, observed.restored]) {
        validateCollectedTests(gap.baseline[0]!.collected, run.collected, edit.addedTests);
      }
      if (observed.faults.length !== gap.faults.length) throw new Error('MANDATORY_FAULT_MISMATCH');
      const mandatoryFaults: MandatoryFault[] = gap.faults.map(item => {
        const matches = observed.faults.filter(run => run.fingerprint === item.fault.fingerprint);
        if (matches.length !== 1) throw new Error('MANDATORY_FAULT_MISMATCH');
        const { strengthenedRuns, removal, intendedAssertion } = matches[0]!;
        return { ...item, strengthenedRuns, ...(removal ? { removal } : {}), ...(intendedAssertion ? { intendedAssertion } : {}) };
      });
      const evidence: ProverEvidence = { issue: related(candidate), sourceTree: candidate.sourceHash,
        oldTestTree: digestText(options.files[candidate.scope.testPath]!), newTestTree: digestText(edit.test),
        environment: options.environment, baseline: gap.baseline, additive: observed.additive, restored: observed.restored,
        addedTests: edit.addedTests, mandatoryFaults };
      const proof = evaluateProof(evidence);
      const requiredFaultIds = mandatoryFaults.map(item => item.fault.fingerprint) as [string, ...string[]];
      const permissionBinding = { caseId: options.caseId, caseRevision: options.revision, issueKey: candidate.issueKey,
        targetRevision: candidate.baselineSha, symbol: candidate.symbol, sourcePath: candidate.filePath,
        testPath: candidate.scope.testPath, lockedTestTreeDigest: edit.after, environmentDigest: options.environment, requiredFaultIds };
      const receiptStatus = (valid: boolean) => valid ? 'VALID' as const : 'INVALID' as const;
      const prerequisites = { 'mutation-proof': receiptStatus(proof.sourceEligible),
        'test-lock': receiptStatus(record.testReceiptKey !== undefined && artifactDigestSchema.safeParse(edit.after).success),
        'baseline-corroboration': receiptStatus(proof.baselinePassed) };
      const prerequisiteDenial = evaluatePermissionPrerequisites(prerequisites);
      if (prerequisiteDenial) {
        Object.assign(record, publicPermissionEvidence(capturePermissionDecision(permissionBinding,
          { ...prerequisites, 'required-verification': 'NOT_RUN' }, prerequisiteDenial, now())));
        advance(record, 'HELD', prerequisiteDenial.reason);
        return;
      }
      const plan = secure.readPlan(planKey);
      if (!plan || plan.planDigest !== record.planDigest) throw new Error('PLAN_MISMATCH');
      const exposed = observed.exposedInputs.map(input => sha256Hex(canonicalSerialize(input)));
      const { plan: final, insufficientReserves } = promoteReserve(plan, exposed);
      if (insufficientReserves || final.privateHashes.some(hash => exposed.includes(hash))) throw new Error('CHALLENGE_RESERVE_EXHAUSTED');
      assertActive?.();
      const savedSelection = secure.seal(`${binding}:final-selection`, final);
      const decisionEvidence = { ...prerequisites,
        'required-verification': receiptStatus(savedSelection?.selectionDigest === final.selectionDigest) };
      const decision = evaluatePermissionIssuance(decisionEvidence);
      const issuedAtMs = now();
      if (decision.verdict === 'DENIED') {
        Object.assign(record, publicPermissionEvidence(capturePermissionDecision(permissionBinding, decisionEvidence, decision, issuedAtMs)));
        throw new Error('SELECTION_CONFLICT');
      }
      if (issuedAtMs >= options.deadline) throw new Error('DEADLINE_EXPIRED');
      Object.assign(record, publicPermissionEvidence(capturePermissionDecision(permissionBinding, decisionEvidence, decision, issuedAtMs)));
      const artifacts = new PrivateChallengeStore(options.dbPath);
      const certificateDigest = digest(evidence);
      const artifact: ProverArtifact = { evidence, candidate, shiftId: options.shiftId, caseId: options.caseId,
        revision: options.revision, before: edit.before, after: edit.after, history: record.history!.status,
        historyDigest: record.history!.digest, selection: sealedDigest(final),
        historyExamples: record.history!.publicExamples ?? [],
        ...(options.publicationTarget ? { target: options.publicationTarget } : {}) };
      assertActive?.();
      try { artifacts.save(proverKey(options.caseId, options.revision, certificateDigest), 'prover', artifact); }
      finally { artifacts.close(); }
      assertActive?.();
      record.permission = secure.issue({ permissionId: digest([binding, 'source-permission']), caseId: options.caseId,
        caseRevision: options.revision, baselineSha: candidate.baselineSha, testTreeDigest: edit.after,
        approvedFile: candidate.filePath, approvedSymbol: candidate.symbol, approvedSpan: { start: candidate.start, end: candidate.end },
        lockedTestPath: candidate.scope.testPath, lockedTestIds: observed.restored.collected,
        priorTests: gap.baseline[0]!.collected.length, newTestKills: proof.newKills,
        testDiffDigest: digest([candidate.scope.testPath, edit.before, edit.after]), selectionRef: `${binding}:final-selection`,
        requiredFaultIds,
        historyDigest: record.history!.digest, challengePlanDigest: plan.planDigest, finalInputSelectionDigest: final.selectionDigest,
        certificateDigest, publicationProverDigest: sealedDigest(artifact), environmentDigest: options.environment, policyVersion,
        attempt: 1, issuedAtMs, expiresAtMs: Math.min(issuedAtMs + 1_800_000, options.deadline), consumedAtMs: null, revokedAtMs: null });
      advance(record, 'PROTECTED');
    }
  }

  try {
    const workflow = defineWorkflow({ id: 'safety-net-m3-net-builders', name: 'M3 Net Builders', steps: [
      inputStep('start'),
      ...phases.map((phase, index) => toolStep(phase[0], tool({
        name: `net_builders_${phase[0]}`, description: `Execute ${phase[0]} stage`, inputSchema: { snapshot: 'string' },
        // The controller's plan decision and the test write have independent durable fences.
        ...(options.coordination ? { annotations: { idempotent: true } } : {}),
        execute: async args => {
          assertActive?.();
          const record: Checkpoint = index === 0 ? structuredClone(origin) : JSON.parse(String(args.snapshot));
          try { await step(record, phase, index); }
          catch (error) {
            // Preserve lease-loss interruptions; never convert STALE_LEASE_TOKEN into a test rejection or HELD workflow.
            if (isLeaseInterruption(error)) throw error;
            assertActive?.();
            // Retain deterministic policy codes, not raw worker/provider errors or plan data.
            const known = [...retryCodes, 'DEADLINE_EXPIRED', 'UNSAFE_PATH', 'UNSAFE_ENTRY', 'UNAUTHORIZED_DIFF', 'WORKER_EXIT',
              'NO_ADDITIVE_TEST', 'UNSUPPORTED_ASSERTION', 'UNSUPPORTED_TEST',
              'EXISTING_TEST_CHANGED', 'PLAN_NOT_SEALED', 'WRITER_RECONCILIATION_REQUIRED', 'COLLECTION_CHANGED',
              'UNKNOWN_ARTIFACT', 'HANDOFF_ROUTE_DENIED', 'HANDOFF_CONTEXT_MISMATCH', 'HANDOFF_BUDGET_EXHAUSTED',
              'INVALID_WORKER_BUDGET', 'INVALID_TEST_SYNTAX', 'ASSERTION_REQUIRED', 'SOURCE_READ', 'MUTATION_AWARE', 'BUDGET_EXHAUSTED'];
            advance(record, 'HELD', error instanceof Error && known.includes(error.message) ? error.message :
              `${phase[0].toUpperCase()}_REJECTED`);
          }
          assertActive?.();
          return { snapshot: JSON.stringify(record) };
        },
      }), { arguments: { snapshot: index === 0 ? '{}' : `{{nodes.${phases[index - 1]![0]}.content.snapshot}}` } })),
      outputStep('done', { inputFrom: 'nodes.proof.content' }),
    ] });
    const threadId = `m3:${binding}`;
    const head = (await store.listByThread(threadId, { limit: 1 }))[0];
    if (head?.status === 'succeeded') return decodeOutput(head.run.output);
    const result = await runJournaledWorkflow(options.dbPath, store, threadId, workflow, { binding }, assertActive);
    assertActive?.();
    if (result.status !== 'succeeded') throw new Error('NET_BUILDERS_WORKFLOW_FAILED');
    return decodeOutput(result.output);
  } finally { await rawStore.close(); secure.close(); }
}

function validPlanInputs(plan: ChallengePlan): boolean {
  const hashes = [...plan.privateHashes, ...plan.reserveHashes];
  const inputs = [...plan.privateInputs, ...plan.reserveInputs];
  return plan.privateInputs.length === plan.privateHashes.length && plan.reserveInputs.length === plan.reserveHashes.length &&
    new Set(hashes).size === hashes.length && inputs.every((input, index) =>
      !plan.publicExclusions.includes(canonicalSerialize(input)) && digest(input) === hashes[index]);
}

function decodeOutput(output: unknown): Checkpoint {
  if (!output || typeof output !== 'object' || !('snapshot' in output) || typeof output.snapshot !== 'string') {
    throw new Error('NET_BUILDERS_OUTPUT_MISSING');
  }
  const { permissionDecisionSnapshot, ...checkpoint } = JSON.parse(output.snapshot) as Checkpoint;
  return { ...checkpoint, ...publicPermissionEvidence(permissionDecisionSnapshot) };
}
