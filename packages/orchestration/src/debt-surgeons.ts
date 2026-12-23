import { defineWorkflow, inputStep, outputStep, SqliteWorkflowRunStore, tool, toolStep } from '@future-agi/omega-core';
import { fenceWorkflowRunStore, isLeaseInterruption, runJournaledWorkflow } from './durable-tool-journal.js';
import { assertTransition, type CaseState, type PermissionCheckContext } from '@safety-net/domain';
import { environmentDigest, OBSERVATION_COMPARATOR, PrivateChallengeStore, runDifferential, sealedDigest,
  sourceDigest, type DifferentialOptions, type ExecutionEnvironment, type Probe, type PublicChallengeResult } from '../../challenger/src/index.js';
import { canonicalSerialize, sha256Hex } from '../../challenger/src/plan.js';
import { DEFAULT_WORKER_TIMEOUT_MS, defaultReplaceSourcePath, runScopedSourceEdit, validWorkerTimeout, type WorkerDriver } from '../../workers/src/index.js';
import { NetBuildersStore, type ScopedPermission } from './net-builders-store.js';
import { challengeProbes, historyProbesMatch, proverKey, repairKey, type AcceptedRepair, type ChallengeInputs, type ProverArtifact } from './publication-evidence.js';
import { engineeringGate, runMappedFaultCheck, type EngineeringEvidence, type FaultMapping,
  type FaultObservation } from './repair-gates.js';
import { compactSourceContext, sourceSpanContext } from './writer-context.js';

export type CandidateSnapshot = Readonly<{ source: string; digest: string; files: Readonly<Record<string, string>>;
  environment: string; acceptedAtMs: number; testTree: string }>;
export interface DebtSurgeonsOptions {
  dbPath: string;
  permissionId: string;
  current: Omit<PermissionCheckContext, 'currentTimeMs'> & { approvedSpan: { start: number; end: number } };
  files: Readonly<Record<string, string>>;
  publicContract: string;
  findingRule?: string;
  findingMessage?: string;
  callStyle?: DifferentialOptions['callStyle'];
  /** Opt into the module graph rooted at the pinned public entrypoint. */
  entryPath?: string;
  environment: ExecutionEnvironment;
  historyProbes: readonly Omit<Probe, 'lane'>[];
  requiredHistory: readonly string[];
  publicProbes: readonly Omit<Probe, 'lane'>[];
  mappedFaults: readonly FaultMapping[];
  deadline: number;
  workerTimeoutMs?: number;
  worker(invocation: Parameters<WorkerDriver>[0], attempt: number): ReturnType<WorkerDriver>;
  onWriterFailure?: (event: { attempt: number; error: unknown; code: string; workspaceBytesChanged?: boolean }) => void;
  /** Optional unified-controller intake, before the independent comparison begins. */
  coordination?: {
    key: string;
    caseId: string;
    revision: string;
    handoff(attempt: number, candidateDigest: string, repairDiffDigest: string): void;
    assertActive?: () => void;
    reconcileIncompleteWriter?: (attempt: number, permissionId: string) => 'retry_safe' | 'hold' | Promise<'retry_safe' | 'hold'>;
    onWriterFailure?: (event: { attempt: number; error: unknown; code: string; workspaceBytesChanged?: boolean }) => void;
  };
  engineering(candidate: CandidateSnapshot): Promise<EngineeringEvidence>;
  mapped(candidate: CandidateSnapshot, mutatedSource: string, mapping: FaultMapping): Promise<FaultObservation>;
  reviewer(input: { candidateDigest: string; challenge: PublicChallengeResult }): Promise<'pass' | 'veto' | 'insufficient'>;
  shrink?: DifferentialOptions['shrink'];
  shrinkVersion: string;
  batchTimeoutMs: number;
  now?: () => number;
}

type EditReceipt = { edit: Awaited<ReturnType<typeof runScopedSourceEdit>>; acceptedAtMs: number } | { rejection: string };
interface AttemptRecord {
  attempt: number;
  testDiffDigest: string;
  repairDiffDigest: string;
  candidateDigest: string;
  mappedFaultsDetected: number;
  engineeringChecks?: string[];
  challenger?: PublicChallengeResult;
  reviewer?: 'pass' | 'veto' | 'insufficient';
  reason?: string;
}
export interface RepairResult {
  state: CaseState;
  transitions: CaseState[];
  attempts: AttemptRecord[];
  retries: number;
  priorTests?: number;
  newTestKills?: number;
  reason?: string;
}

const MAX_FIXER_RULE_LENGTH = 120;
const MAX_FIXER_MESSAGE_LENGTH = 240;

const RETRYABLE_SOURCE_REJECTIONS = new Set([
  'EMPTY_DIFF',
  'NO_SEMANTIC_SOURCE_EDIT',
  'INVALID_SOURCE_SYNTAX',
  'SOURCE_SCOPE_OR_API_CHANGED',
]);

const FIXER_RETRY_GUIDANCE: Readonly<Record<string, string>> = {
  EMPTY_DIFF: 'Previous attempt produced EMPTY_DIFF (identical to targetLines or empty). You MUST change the authorized expression inside targetLines so the file actually differs from targetLines.',
  NO_SEMANTIC_SOURCE_EDIT: 'Previous attempt made no semantic change (NO_SEMANTIC_SOURCE_EDIT). You MUST refactor the authorized logic/regex inside targetLines, not only whitespace or comments.',
  INVALID_SOURCE_SYNTAX: 'Previous attempt failed TypeScript syntax validation (INVALID_SOURCE_SYNTAX). Emit ONLY valid TypeScript replacement line(s) matching the declaration/indentation prefix and trailing punctuation of targetLines.',
  SOURCE_SCOPE_OR_API_CHANGED: 'Previous attempt changed code outside the authorized expression/scope (SOURCE_SCOPE_OR_API_CHANGED). Keep the declaration/indentation prefix and trailing punctuation of targetLines unchanged and edit ONLY the authorized expression.',
};

function ruleRefactoringGuidance(rule: string | undefined): string {
  if (rule === 'typescript:S8786') {
    return 'For typescript:S8786, eliminate redundant/overlapping quantified alternations or super-linear backtracking inside the regex literal while preserving identical match semantics. ';
  }
  if (rule === 'typescript:S5850') {
    return 'For typescript:S5850, make alternation anchor precedence explicit by wrapping the anchored alternation branch in a non-capturing group (?:...) while preserving identical match semantics. ';
  }
  return '';
}

function stripControlAndMarkup(input: string): string {
  let out = '';
  for (let index = 0; index < input.length; index++) {
    const ch = input[index] ?? '';
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x1b && input[index + 1] === '[') {
      index += 2;
      while (index < input.length && !/[A-Za-z]/u.test(input[index] ?? '')) index++;
      out += ' ';
      continue;
    }
    const isControl = code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f);
    const isBidi = (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) || code === 0x200e || code === 0x200f;
    if (isControl || isBidi) {
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out.replaceAll(/<[^>]*>/gu, ' ').replaceAll(/[`<>]/gu, '').replaceAll(/\s+/gu, ' ').trim();
}

function sanitizeFindingField(value: string | undefined, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = stripControlAndMarkup(value);
  return cleaned ? cleaned.slice(0, maxLength).trimEnd() : undefined;
}

function transition(record: RepairResult, state: CaseState) {
  assertTransition(record.state, state);
  record.state = state;
  record.transitions.push(state);
}

/** The coordinator never passes private plans, raw errors, or replay data to the writer or workflow output. */
export async function runDebtSurgeons(options: DebtSurgeonsOptions): Promise<RepairResult> {
  options = { ...options, files: Object.freeze({ ...options.files }), current: structuredClone(options.current),
    environment: { ...options.environment }, historyProbes: structuredClone(options.historyProbes),
    requiredHistory: [...options.requiredHistory], publicProbes: structuredClone(options.publicProbes),
    mappedFaults: structuredClone(options.mappedFaults) };
  const now = options.now ?? Date.now;
  const workerTimeoutMs = options.workerTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
  if (!validWorkerTimeout(workerTimeoutMs)) throw new Error('INVALID_WORKER_BUDGET');
  const binding = sealedDigest(['m4-v1', options.permissionId, options.current, options.files,
    environmentDigest(options.environment), options.publicContract, options.historyProbes, options.publicProbes,
    options.requiredHistory, options.mappedFaults, options.shrinkVersion, options.batchTimeoutMs, options.deadline,
    ...(options.callStyle === undefined && options.entryPath === undefined ? [] : [[options.callStyle, options.entryPath]]),
    ...(options.findingRule === undefined && options.findingMessage === undefined ? [] : [[options.findingRule, options.findingMessage]]),
    ...(options.coordination ? [options.coordination.key] : []),
    ...(options.workerTimeoutMs === undefined ? [] : [options.workerTimeoutMs])]);
  const ctrl = new NetBuildersStore(options.dbPath);
  const privateStore = new PrivateChallengeStore(options.dbPath);
  const rawWorkflowStore = await SqliteWorkflowRunStore.open(options.dbPath).catch(error => {
    privateStore.close(); ctrl.close(); throw error;
  });
  const assertActive = options.coordination?.assertActive;
  const workflowStore = fenceWorkflowRunStore(rawWorkflowStore, assertActive);
  const initial: RepairResult = { state: 'PROTECTED', transitions: ['PROTECTED'], attempts: [], retries: 0 };
  const receiptKey = (attempt: number) => `${binding}:source:${attempt}`;
  const permitId = (attempt: number) => attempt === 1 ? options.permissionId : `${options.permissionId}:retry`;

  function stop(record: RepairResult, reason: string, permissionId?: string) {
    assertActive?.();
    if (permissionId !== undefined) ctrl.revoke(permissionId, now());
    record.reason = reason;
    transition(record, 'HELD');
  }

  function loadPlan(permit: ScopedPermission) {
    const plan = permit.selectionRef && ctrl.readPlan(permit.selectionRef);
    if (!plan || plan.status !== 'READY' || plan.caseId !== permit.caseId || plan.revision !== permit.caseRevision ||
        plan.planDigest !== permit.challengePlanDigest || plan.selectionDigest !== permit.finalInputSelectionDigest ||
        plan.historyDigest !== permit.historyDigest || !plan.privateInputs.length ||
        sha256Hex([plan.planDigest, plan.publicExclusions.join(','), plan.privateHashes.join(',')].join('|')) !== permit.finalInputSelectionDigest ||
        plan.privateInputs.length !== plan.privateHashes.length || new Set(plan.privateHashes).size !== plan.privateHashes.length ||
        !plan.privateInputs.every((input, index) => sha256Hex(canonicalSerialize(input)) === plan.privateHashes[index]) ||
        (!plan.finiteDomainExhausted && (plan.targetCount < 32 || plan.privateInputs.length < plan.targetCount))) throw new Error('SEALED_PLAN_MISMATCH');
    return plan;
  }

  const readProver = (permit: ScopedPermission) =>
    privateStore.read<ProverArtifact>(proverKey(permit.caseId, permit.caseRevision, permit.certificateDigest), 'prover');

  function historyVerified(permit: ScopedPermission, prover: ProverArtifact | undefined) {
    if (!options.coordination && !prover && permit.publicationProverDigest === undefined) return true;
    return prover !== undefined && sealedDigest(prover) === permit.publicationProverDigest &&
      prover.historyDigest === permit.historyDigest && historyProbesMatch(prover, options.historyProbes, options.requiredHistory);
  }

  function challengeEntryMatches(permit: ScopedPermission, scope: ProverArtifact['candidate']['scope'] | undefined) {
    const publicEntry = scope?.entryPath;
    if (publicEntry === undefined) return options.entryPath === undefined || options.entryPath === permit.approvedFile;
    return options.entryPath === publicEntry && publicEntry !== permit.approvedFile && Object.hasOwn(options.files, publicEntry) &&
      !!scope?.decisionId && permit.privateHelper === undefined;
  }

  async function fix(record: RepairResult, attempt: number) {
    if (record.state !== 'PROTECTED') return;
    const permit = ctrl.get(permitId(attempt));
    if (!permit || permit.attempt !== attempt || (options.coordination &&
        (permit.caseId !== options.coordination.caseId || permit.caseRevision !== options.coordination.revision)) ||
        !permit.lockedTestPath || !permit.lockedTestIds?.length ||
        !permit.testDiffDigest || environmentDigest(options.environment) !== options.current.environmentDigest ||
        !Number.isSafeInteger(options.deadline) || now() >= options.deadline) {
      stop(record, 'PERMISSION_DENIED', permit?.permissionId); return;
    }
    const testPath = permit.lockedTestPath;
    const testDiffDigest = permit.testDiffDigest;
    try { loadPlan(permit); } catch { stop(record, 'SEALED_PLAN_MISMATCH', permit.permissionId); return; }
    const prover = readProver(permit);
    if (!historyVerified(permit, prover)) { stop(record, 'HISTORY_PROBES_UNVERIFIED', permit.permissionId); return; }
    const publicEntry = prover?.candidate.scope.entryPath;
    if (!challengeEntryMatches(permit, prover?.candidate.scope)) {
      stop(record, 'CHALLENGE_ENTRY_MISMATCH', permit.permissionId); return;
    }
    const helperRegexBinding = publicEntry === undefined ? undefined : prover?.candidate.scope.decisionId;
    assertActive?.();
    transition(record, 'REFACTORING');
    const receipt = await ctrl.writeOnce(receiptKey(attempt), async (): Promise<EditReceipt | null> => {
      assertActive?.();
      if (!ctrl.consume(permit.permissionId, { ...options.current, currentTimeMs: now() })) {
        ctrl.revoke(permit.permissionId, now()); return null;
      }
      const rule = sanitizeFindingField(options.findingRule ?? prover?.candidate.rule, MAX_FIXER_RULE_LENGTH);
      const findingMessage = sanitizeFindingField(options.findingMessage ?? prover?.candidate.message, MAX_FIXER_MESSAGE_LENGTH);
      const ruleGuidance = ruleRefactoringGuidance(rule);
      const priorReceipt = attempt === 2 ? ctrl.readWriterReceipt<EditReceipt>(receiptKey(1)) : undefined;
      const retryFeedback = attempt !== 2 ? undefined :
        priorReceipt && 'rejection' in priorReceipt
          ? {
            category: priorReceipt.rejection,
            message: FIXER_RETRY_GUIDANCE[priorReceipt.rejection] ?? 'Previous attempt was rejected. Modify ONLY the authorized expression inside targetLines.',
            contract: options.publicContract,
          }
          : { category: 'BEHAVIOR_DIFFERENCE', contract: options.publicContract };
      const useScopedReplace = permit.privateHelper === undefined;
      const replacePath = useScopedReplace ? defaultReplaceSourcePath(permit.approvedFile, options.files) : undefined;
      const compact = useScopedReplace ? compactSourceContext(options.files[permit.approvedFile]!, permit.approvedSpan) : undefined;
      const prompt = JSON.stringify(useScopedReplace && replacePath && compact
        ? {
          action: `Create ONLY replaceFile ("${replacePath}") using apply_patch with ` +
            `{"operations":[{"kind":"create_file","path":"${replacePath}","contents":"<exact replacement TypeScript line(s) for targetLines>"}]} and omit then_run. ` +
            `The controller replaces lines ${compact.targetSpan.startLine}-${compact.targetSpan.endLine} (targetLines) of "${permit.approvedFile}" while preserving every other line unchanged. ` +
            (helperRegexBinding
              ? 'Rewrite ONLY the authorized regex literal inside targetLines to resolve the Sonar finding while preserving exact behavior under contract; keep the declaration/indentation prefix and trailing punctuation unchanged and preserve locked tests and public API. '
              : 'Rewrite ONLY the authorized expression or logic inside targetLines to resolve the Sonar finding while preserving exact behavior under contract; keep the declaration/indentation prefix and trailing punctuation unchanged and preserve locked tests and public API. ') +
            ruleGuidance +
            'Your replacement MUST modify the authorized expression inside targetLines (do NOT copy targetLines unchanged — returning unchanged code fails as EMPTY_DIFF). ' +
            'Do NOT include Markdown code fences (```), line numbers, unrelated surrounding lines, or suppression comments. ' +
            'Do not use read_slice, write_file, touch any other file, or call shell tools. ' +
            'Reply "Done." only after apply_patch succeeds.',
          file: permit.approvedFile, replaceFile: replacePath, symbol: permit.approvedSymbol, contract: options.publicContract,
          ...(rule ? { rule } : {}),
          ...(findingMessage ? { findingMessage } : {}),
          ...compact,
          ...(helperRegexBinding === undefined ? {} : { helperRegexBinding, publicEntry }),
          ...(retryFeedback ? { feedback: retryFeedback } : {}),
        }
        : {
          action: 'You MUST edit the target source file before replying. ' +
            'Inspect the numbered sourceContext around targetSpan. Step 1: call read_slice on file with sourceSlice. Step 2: call apply_patch with ' +
            '{"operations":[{"kind":"search_replace","path":"<file>",' +
            '"search":"<exact existing lines inside the authorized region>",' +
            '"replace":"<refactored lines preserving exact behavior under contract>","expected_sha256":null}]}. ' +
            'Change only the authorized region (a function body or private initializer, plus authorizedPrivateHelper if listed); preserve locked tests and public API. ' +
            ruleGuidance +
            'Your replacement MUST modify the authorized code (do NOT leave it unchanged). ' +
            'Step 3: only after apply_patch succeeds, reply "Done."',
          file: permit.approvedFile, symbol: permit.approvedSymbol, contract: options.publicContract,
          ...(rule ? { rule } : {}),
          ...(findingMessage ? { findingMessage } : {}),
          ...sourceSpanContext(options.files[permit.approvedFile]!, permit.approvedSpan),
          ...(permit.privateHelper ? { authorizedPrivateHelper: permit.privateHelper } : {}),
          ...(helperRegexBinding === undefined ? {} : { helperRegexBinding, publicEntry }),
          ...(retryFeedback ? { feedback: retryFeedback } : {}),
        });
      const startedAtMs = now();
      try {
        const edit = await runScopedSourceEdit({ files: options.files, sourcePath: permit.approvedFile, testPath,
          ...(replacePath && compact ? { replacePath, replaceSpan: compact.targetSpan } : {}),
          acceptedTreeDigest: permit.testTreeDigest, testDiffDigest, prompt,
          scope: { symbol: permit.approvedSymbol, span: permit.approvedSpan,
            ...(helperRegexBinding === undefined ? {} : { helperRegexBinding }),
            ...(permit.privateHelper ? { privateHelper: permit.privateHelper } : {}) },
          timeoutMs: Math.min(workerTimeoutMs, permit.expiresAtMs - startedAtMs, options.deadline - startedAtMs) },
        invocation => options.worker(invocation, attempt));
        return { edit, acceptedAtMs: now() };
      } catch (error) {
        const rawCode = error instanceof Error ? error.message : 'SOURCE_EDIT_REJECTED';
        const workspaceBytesChanged = rawCode === 'EMPTY_DIFF' ? false :
          ['INVALID_SOURCE_SYNTAX', 'ANALYZER_SUPPRESSION', 'SOURCE_SCOPE_OR_API_CHANGED',
            'NO_SEMANTIC_SOURCE_EDIT', 'UNSUPPORTED_SOURCE_ESCAPE'].includes(rawCode) ? true : undefined;
        (options.onWriterFailure ?? options.coordination?.onWriterFailure)?.({
          attempt, error, code: rawCode,
          ...(workspaceBytesChanged === undefined ? {} : { workspaceBytesChanged }),
        });
        if (isLeaseInterruption(error)) throw error;
        assertActive?.();
        if (rawCode === 'BUDGET_EXHAUSTED' || rawCode === 'WRITER_RECONCILIATION_REQUIRED') throw error;
        return { rejection: rawCode };
      }
    }, {
      ...(assertActive ? { beforeClaim: assertActive, beforeCommit: assertActive } : {}),
      ...(options.coordination?.reconcileIncompleteWriter ? {
        reconcileIncomplete: () => options.coordination!.reconcileIncompleteWriter!(attempt, permit.permissionId),
      } : {}),
    });
    if (!receipt) { stop(record, 'PERMISSION_DENIED', permit.permissionId); return; }
    if ('rejection' in receipt) {
      if (attempt === 1 && RETRYABLE_SOURCE_REJECTIONS.has(receipt.rejection) && now() < Math.min(permit.expiresAtMs, options.deadline)) {
        assertActive?.();
        ctrl.retry(permit.permissionId, now(), options.deadline);
        record.retries++;
        transition(record, 'HELD');
        transition(record, 'PROTECTED');
        return;
      }
      stop(record, 'SOURCE_EDIT_REJECTED', permit.permissionId); return;
    }
    const candidateDigest = sourceDigest(receipt.edit.source);
    if (record.attempts.some(item => item.candidateDigest === candidateDigest)) {
      stop(record, 'UNCHANGED_RETRY', permit.permissionId); return;
    }
    if (permit.priorTests !== undefined) record.priorTests = permit.priorTests;
    if (permit.newTestKills !== undefined) record.newTestKills = permit.newTestKills;
    record.attempts.push({ attempt, testDiffDigest, repairDiffDigest: receipt.edit.repairDiffDigest, candidateDigest, mappedFaultsDetected: 0 });
    try { options.coordination?.handoff(attempt, candidateDigest, receipt.edit.repairDiffDigest); }
    catch (error) {
      stop(record, error instanceof Error && error.message === 'HANDOFF_BUDGET_EXHAUSTED'
        ? 'BUDGET_EXHAUSTED' : 'FIXER_HANDOFF_DENIED', permit.permissionId);
      return;
    }
    transition(record, 'VERIFYING');
  }

  async function verify(record: RepairResult, attempt: number) {
    if (record.state !== 'VERIFYING') return;
    const permit = ctrl.get(permitId(attempt));
    const receipt = ctrl.readWriterReceipt<EditReceipt>(receiptKey(attempt));
    const entry = record.attempts.at(-1);
    if (!permit || permit.consumedAtMs === null || permit.revokedAtMs !== null || !receipt || 'rejection' in receipt || !entry || entry.attempt !== attempt ||
        entry.candidateDigest !== sourceDigest(receipt.edit.source) || now() >= options.deadline) {
      stop(record, 'CANDIDATE_UNVERIFIED', permit?.permissionId); return;
    }
    const prover = readProver(permit);
    if (!historyVerified(permit, prover)) { stop(record, 'HISTORY_PROBES_UNVERIFIED', permit.permissionId); return; }
    const publicEntry = prover?.candidate.scope.entryPath;
    if (!challengeEntryMatches(permit, prover?.candidate.scope)) {
      stop(record, 'CHALLENGE_ENTRY_MISMATCH', permit.permissionId); return;
    }
    const plan = loadPlan(permit);
    const snapshot: CandidateSnapshot = Object.freeze({ source: receipt.edit.source, digest: entry.candidateDigest,
      files: Object.freeze({ ...options.files, [permit.approvedFile]: receipt.edit.source }),
      environment: permit.environmentDigest, testTree: permit.testTreeDigest, acceptedAtMs: receipt.acceptedAtMs });
    const publicProbes: Probe[] = [...options.historyProbes.map(probe => ({ ...probe, lane: 'historical' as const })),
      ...options.publicProbes.map(probe => ({ ...probe, lane: 'public' as const }))];
    const graph = options.entryPath === undefined ? {} : { entryPath: options.entryPath,
      ...(publicEntry === undefined ? {} : { sourcePath: permit.approvedFile }),
      files: Object.fromEntries(Object.entries(options.files).filter(([path]) => /\.(?:ts|tsx|js)$/.test(path) && path !== permit.lockedTestPath)) };
    const challenge: ChallengeInputs = { ...graph, ...(options.callStyle === undefined ? {} : { callStyle: options.callStyle }), revision: options.environment.isolation === 'local-fixture' && permit.caseId.startsWith('local-fixture/')
      ? `local-fixture/${permit.caseRevision}` : permit.caseRevision,
      publicProbes, environment: options.environment, requiredHistory: options.requiredHistory,
      comparatorVersion: OBSERVATION_COMPARATOR, batchTimeoutMs: options.batchTimeoutMs, shrinkVersion: options.shrinkVersion };
    const probes = challengeProbes(publicProbes, plan);
    const checked = await runDifferential({ ...challenge, store: privateStore, planDigest: plan.planDigest, selectionDigest: plan.selectionDigest,
      original: options.files[permit.approvedFile]!, candidate: snapshot.source, symbol: permit.approvedSymbol, probes,
      deadline: options.deadline,
      ...(options.shrink ? { shrink: options.shrink } : {}), now });
    if (checked.replay) privateStore.save(binding, `replay:${attempt}`, checked.replay);
    entry.challenger = checked.summary;
    if (checked.summary.verdict !== 'pass') {
      entry.reason = checked.summary.category;
      if (checked.summary.verdict === 'fail' && attempt === 1 && now() < Math.min(permit.expiresAtMs, options.deadline)) {
        assertActive?.();
        ctrl.retry(permit.permissionId, now(), options.deadline);
        record.retries++;
        transition(record, 'PROTECTED'); return;
      }
      stop(record, entry.reason, permit.permissionId); return;
    }
    const reviewer = await options.reviewer({ candidateDigest: snapshot.digest, challenge: structuredClone(checked.summary) });
    entry.reviewer = reviewer === 'pass' ? 'pass' : reviewer === 'veto' ? 'veto' : 'insufficient';
    if (entry.reviewer !== 'pass') { stop(record, 'REVIEWER_DENIED', permit.permissionId); return; }
    const tests = permit.lockedTestIds!;
    const engineering = await options.engineering(snapshot);
    const gate = engineeringGate(engineering, { candidateDigest: snapshot.digest,
      environment: permit.environmentDigest, testTree: permit.testTreeDigest, tests, sourcePath: permit.approvedFile,
      afterMs: snapshot.acceptedAtMs, now: now() });
    entry.engineeringChecks = ([['types', 'Types'], ['lint', 'Lint'], ['build', 'Build'], ['coverage', 'LCOV']] as const)
      .map(([key, label]) => `${label}: ${!engineering[key] ? 'not observed' :
        engineering[key].passed && gate !== `GATE_${key.toUpperCase()}` ? 'passed' : 'failed'}`);
    entry.engineeringChecks.push(`Full test suites: ${engineering.suites.filter(run => run.fullSuite && run.outcome === 'PASS').length}/${engineering.suites.length} passed`);
    if (gate) { stop(record, gate, permit.permissionId); return; }
    if (options.mappedFaults.length !== permit.requiredFaultIds.length) {
      stop(record, 'MAPPED_FAULT_MISSING', permit.permissionId); return;
    }
    const mapped: AcceptedRepair['mapped'] = [];
    const decisionId = prover?.candidate.scope.decisionId;
    for (const id of permit.requiredFaultIds) {
      const matches = options.mappedFaults.filter(fault => fault.originalFaultId === id);
      const fault = matches.length === 1 ? matches[0] : undefined;
      if (!fault) { stop(record, 'MAPPED_FAULT_DENIED', permit.permissionId); return; }
      const check = await runMappedFaultCheck({ source: snapshot.source, symbol: permit.approvedSymbol, helper: permit.privateHelper,
        scope: { original: options.files[permit.approvedFile]!, span: permit.approvedSpan,
          helperModule: publicEntry !== undefined, ...(decisionId === undefined ? {} : { decisionId }) },
        fault, tests, environment: permit.environmentDigest, testTree: permit.testTreeDigest,
        execute: (mutated, mapping) => options.mapped(snapshot, mutated, mapping) });
      if ('reason' in check) { stop(record, check.reason, permit.permissionId); return; }
      mapped.push({ fault, observation: check.observation });
      entry.mappedFaultsDetected++;
    }
    const verifiedAtMs = now();
    if (verifiedAtMs >= options.deadline) { stop(record, 'DEADLINE_EXPIRED', permit.permissionId); return; }
    const key = repairKey(permit.caseId, permit.caseRevision);
    const accepted: AcceptedRepair = { schemaVersion: 1, state: 'PR_PENDING', caseId: permit.caseId, revision: permit.caseRevision,
      deadline: options.deadline, permissionId: permit.permissionId, permissionDigest: sealedDigest(permit),
      acceptedAtMs: snapshot.acceptedAtMs, verifiedAtMs, writerReceiptKey: receiptKey(attempt), scope: receipt.edit,
      files: options.files, engineering, mapped, challenge, summary: checked.summary };
    const prior = privateStore.read<AcceptedRepair>(key, 'accepted');
    // A restart after acceptance must not replace the already durable evidence.
    if (prior) {
      if (prior.writerReceiptKey !== accepted.writerReceiptKey || prior.permissionDigest !== accepted.permissionDigest) throw new Error('ACCEPTANCE_CONFLICT');
    } else {
      assertActive?.();
      privateStore.save(key, 'accepted', accepted);
    }
    transition(record, 'PR_PENDING');
  }

  try {
    const phases = ['fix1', 'verify1', 'fix2', 'verify2'] as const;
    const workflow = defineWorkflow({ id: 'safety-net-m4-debt-surgeons', name: 'M4 Debt Surgeons', steps: [inputStep('start'),
      ...phases.map((phase, index) => toolStep(phase, tool({ name: `debt_surgeons_${phase}`, description: phase,
        inputSchema: { snapshot: 'string' },
        // In a coordinated run, writes, review dispatch and acceptance are independently fenced.
        ...(options.coordination ? { annotations: { idempotent: true } } : {}), execute: async args => {
          assertActive?.();
          const record: RepairResult = index === 0 ? structuredClone(initial) : JSON.parse(String(args.snapshot));
          const attempt = index < 2 ? 1 : 2;
          try {
            if (phase.startsWith('fix')) await fix(record, attempt);
            else await verify(record, attempt);
          } catch (error) {
            if (isLeaseInterruption(error)) throw error;
            assertActive?.();
            stop(record, error instanceof Error && (error.message === 'BUDGET_EXHAUSTED' || error.message === 'WRITER_RECONCILIATION_REQUIRED') ? error.message :
              phase.startsWith('fix') ? 'SOURCE_EDIT_REJECTED' : 'VERIFICATION_INSUFFICIENT', permitId(attempt));
          }
          assertActive?.();
          return { snapshot: JSON.stringify(record) };
        } }), { arguments: { snapshot: index === 0 ? '{}' : `{{nodes.${phases[index - 1]}.content.snapshot}}` } })),
      outputStep('done', { inputFrom: 'nodes.verify2.content' }),
    ] });
    const threadId = `m4:${binding}`;
    const head = (await workflowStore.listByThread(threadId, { limit: 1 }))[0];
    const result = head?.status === 'succeeded' ? head.run :
      await runJournaledWorkflow(options.dbPath, workflowStore, threadId, workflow, { binding }, assertActive);
    assertActive?.();
    if (result.status !== 'succeeded') throw new Error('DEBT_SURGEONS_WORKFLOW_FAILED');
    if (!result.output || typeof result.output !== 'object' || !('snapshot' in result.output) || typeof result.output.snapshot !== 'string') {
      throw new Error('DEBT_SURGEONS_WORKFLOW_FAILED');
    }
    return JSON.parse(result.output.snapshot) as RepairResult;
  } finally { await rawWorkflowStore.close(); privateStore.close(); ctrl.close(); }
}
