import type { AgentRole, CaseState } from '@safety-net/domain';
import { assertTwoStageCommitTree, type PublicationTree } from '@safety-net/integrations';
import { readTirionAttempt, type WorkerDiagnosticMeta, type WorkerDriver } from '@safety-net/workers';
import { canonicalSerialize, environmentDigest, PrivateChallengeStore, sealedDigest } from '../../challenger/src/index.js';
import { BudgetExhaustedError, type ModelBudgetStore } from './budget-store.js';
import { runCaseComputeExclusive } from './case-compute-lane.js';
import type { CaseCommitIntent, CaseControllerOptions, CaseOutcomeReport } from './case-controller.js';
import { publicChallenge, publicFaultEvidence, publicHistory, publicPermissionEvidence, publicReview } from './case-evidence.js';
import { runDebtSurgeons } from './debt-surgeons.js';
import { isLeaseInterruption, type DurableToolJournal, type HandoffLedgerStore } from './durable-tool-journal.js';
import type { Handoff } from './handoff.js';
import { runNetBuilders, type NetBuildersHandoff } from './net-builders.js';
import { NetBuildersStore, type ScopedPermission } from './net-builders-store.js';
import { runOmegaChallengerPlan, runOmegaChallengerReview, runOmegaScout, type OmegaChallengerPlanResult, type OmegaScoutResult } from './omega-model-roles.js';
import { PublicationController, publicationTreeSchema, type PublicationResult } from './publication-controller.js';
import { challengeProbes, proverKey, repairKey, type AcceptedRepair, type ProverArtifact } from './publication-evidence.js';
import { getRoleDigest, ROLE_INSTRUCTION_DIGESTS, ROLE_POLICY_VERSION } from './role-instructions.js';
import { digestText, rankInventory, type Candidate } from './scout.js';
import { createControllerTirionDriver } from './tirion-controller-adapter.js';
import { verifyPermission } from './verify-publication.js';
import { captureInvestigatorReport } from './investigator-report.js';
import { WorkerDiagnosticsStore, type WorkerDiagnosticCode, type WorkerDiagnosticInput } from './worker-diagnostics-store.js';

type RoleResults = Pick<CaseOutcomeReport, 'scoutDecision' | 'challengerPlan' | 'challengerReview' | 'netBuilders' | 'debtSurgeons' | 'publication' | 'publicEvidence'>;
export type CaseProgress = RoleResults & { state: CaseState; reason: string; selected?: Candidate;
  protectedCase?: { permission: ScopedPermission; testReceiptKey: string }; commitTree?: PublicationTree };
interface StageContext {
  options: CaseControllerOptions;
  ledger: HandoffLedgerStore;
  budget: ModelBudgetStore;
  activities: DurableToolJournal;
  binding: string;
  generation: number;
  assertActive(): void;
  signal?: AbortSignal;
}

function setState(progress: CaseProgress, state: CaseState, reason: string = state) {
  progress.state = state;
  progress.reason = reason;
}

function reportSender(progress: CaseProgress): AgentRole {
  if (progress.publication || progress.state === 'PR_PENDING') return 'Gatekeeper';
  if (progress.debtSurgeons) return 'Challenger';
  if (!progress.netBuilders) return 'Scout';
  const transitions = progress.netBuilders.transitions;
  if (transitions.includes('GAP_CONFIRMED')) return 'Challenger';
  if (transitions.includes('BASELINING')) return 'Prover';
  return transitions.includes('HISTORY_REVIEW') ? 'Historian' : 'Scout';
}

function publicationSummary({ state, disposition, reason, pr, prUrl, retryAfterMs, reviewReceipt }:
  PublicationResult): NonNullable<CaseOutcomeReport['publication']> {
  return { state, disposition, reason, ...(pr === undefined ? {} : { pr }), ...(prUrl === undefined ? {} : { prUrl }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(reviewReceipt?.mergeSha ? { mergeRevision: reviewReceipt.mergeSha } : {}) };
}

export function createCaseStages({ options, ledger, budget, activities, binding, generation, assertActive, signal }: StageContext) {
  const { shiftId, caseId, revision, deadline, dbPath, netBuilders, debtSurgeons, publication, executionMode } = options;
  const identity = { shiftId, caseId, revision };
  const now = options.now ?? Date.now;
  const recordDiagnostic = (input: Omit<WorkerDiagnosticInput, 'shiftId' | 'caseId' | 'revision' | 'recordedAtMs'>) => {
    const store = new WorkerDiagnosticsStore(dbPath);
    try {
      store.record({ ...identity, recordedAtMs: now(), ...input });
    } catch { /* Private diagnostic capture must never alter workflow outcomes. */ }
    finally { store.close(); }
  };
  const classifyDiagnosticCode = (rawCode: string, error: unknown, phase: 'net_builder' | 'fixer' = 'net_builder'): WorkerDiagnosticCode | undefined => {
    if (isLeaseInterruption(error) || rawCode === 'STALE_LEASE_TOKEN') return 'STALE_LEASE_TOKEN';
    if (rawCode === 'EMPTY_DIFF') return 'EMPTY_DIFF';
    if (rawCode === 'WORKER_TIMEOUT') return 'WORKER_TIMEOUT';
    if (rawCode === 'MALFORMED_WORKER_RESULT') return 'MALFORMED_WORKER_RESULT';
    if (rawCode === 'INVALID_AGENT_OUTPUT') return 'INVALID_AGENT_OUTPUT';
    if (phase === 'fixer') {
      if (['SOURCE_EDIT_REJECTED', 'WORKER_EXIT', 'UNAUTHORIZED_DIFF', 'INVALID_SOURCE_SYNTAX', 'ANALYZER_SUPPRESSION',
        'SOURCE_SCOPE_OR_API_CHANGED', 'NO_SEMANTIC_SOURCE_EDIT', 'UNSUPPORTED_SOURCE_ESCAPE', 'AMBIGUOUS_SOURCE_SCOPE',
        'UNBOUND_SOURCE_SPAN', 'MISSING_AUTHORIZED_SYMBOL', 'LOCKED_TREE_MISMATCH'].includes(rawCode)) {
        return 'SOURCE_EDIT_REJECTED';
      }
      return undefined;
    }
    if (['TESTS_REJECTED', 'WORKER_EXIT', 'UNAUTHORIZED_DIFF', 'NO_ADDITIVE_TEST', 'UNSUPPORTED_ASSERTION',
      'UNSUPPORTED_TEST', 'EXISTING_TEST_CHANGED', 'INVALID_TEST_SYNTAX', 'ASSERTION_REQUIRED', 'DUPLICATE_TEST',
      'SELF_COMPARISON', 'SOURCE_READ', 'MUTATION_AWARE', 'UNSUPPORTED_DIRECTIVE', 'DATE_FNS_PROOF_INPUT_MISMATCH'].includes(rawCode)) {
      return 'TESTS_REJECTED';
    }
    return undefined;
  };
  const lastWriterMeta = new Map<string, WorkerDiagnosticMeta>();
  const lastWriterTimings = new Map<string, { wallClockDurationMs: number; monotonicDurationMs: number }>();
  const writerKey = (role: 'Net Builder' | 'Fixer', attempt: number) => `${role}:${attempt}`;
  const snapshot = () => budget.getSnapshot(shiftId);
  const allowed = () => ledger.listAllowedArtifacts(caseId, revision);
  const receipts = () => ledger.listHandoffs(caseId, revision);
  const compute = <T>(run: () => Promise<T>) => runCaseComputeExclusive(() => {
    assertActive();
    return run();
  });
  const register = (producerRole: AgentRole, kind: string, digest: string) => {
    ledger.recordArtifact({ caseId, revision, producerRole, kind, digest });
    return digest;
  };
  const job = (step: string) => `${binding}:${step}`;
  const model = (step: string) => ({ ...identity, ...options.model, budgetStore: budget, allowedArtifacts: allowed(),
    artifactLedger: ledger, artifactScopeKey: job(step) });

  function handoff(state: CaseState, sender: Handoff['sender'], receiver: AgentRole, requestedAction: string,
    artifactDigests: readonly string[], step = requestedAction, allowAfterDeadline = false) {
    const jobKey = job(step);
    const fields = { ...identity, jobKey, deadline };
    const prior = receipts().find(receipt => receipt.envelope.jobKey === jobKey);
    const senderRoleDigest = getRoleDigest(sender === 'Debt Surgeons' ? 'Challenger' : sender);
    const recordedAtMs = prior?.recordedAtMs ?? now();
    const remainingBudget = prior?.envelope.remainingBudget ?? snapshot().remaining.totalLocalRequests;
    return ledger.recordHandoff({ state, senderRoleDigest, recordedAtMs, envelope: { ...fields, schemaVersion: 1, remainingBudget,
      sender, receiver, requestedAction, shortReason: requestedAction, artifactDigests: [...artifactDigests] },
    }, { ...fields, remainingBudget, allowAfterDeadline }).envelope;
  }

  async function decide<T>(step: string, execute: () => Promise<T>, uncertain: T): Promise<T> {
    const idempotencyKey = job(step);
    const result = await activities.executeDurableStep({ taskId: binding, epochId: ROLE_POLICY_VERSION, stepId: step,
      idempotencyKey, stepKind: 'activity', input: identity, execute: async () => JSON.stringify(await compute(execute)),
      reconcileUncertain: () => ({ outcome: 'hold', reason: 'MODEL_DECISION_UNCERTAIN' }) });
    // A crashed dispatch keeps its budget charge. Never issue a replacement on uncertainty.
    if (result.status === 'held' && result.reason === 'JOURNAL_STEP_BUSY') throw new Error(result.reason);
    return result.status === 'held' ? uncertain : JSON.parse(result.result) as T;
  }

  function writer(role: 'Net Builder' | 'Fixer', attempt: number): WorkerDriver {
    const attemptId = job(`${role === 'Fixer' ? 'source' : 'test'}:${attempt}`);
    const config = role === 'Fixer' ? options.writers.fixer : options.writers.netBuilder;
    const fixtureDriver = config.fixtureDriver;
    const driver: WorkerDriver = fixtureDriver ? async invocation => {
      // The scoped writers also own a write-once receipt. An unfinished fixture exit must not reapply file edits.
      const result = await activities.executeDurableStep({ taskId: binding, epochId: ROLE_POLICY_VERSION, stepId: attemptId,
        idempotencyKey: `${attemptId}:fixture-writer`, stepKind: 'activity', input: { ...identity, role,
          invocationDigest: sealedDigest([invocation.testPath, invocation.prompt]) },
        reconcileUncertain: () => ({ outcome: 'hold', reason: 'WRITER_RECONCILIATION_REQUIRED' }), execute: async () => {
          if (snapshot().remaining.totalLocalRequests <= 0 ||
              !budget.reserveTirionSession({ shiftId, caseId, role, sessionKey: attemptId })) throw new Error('BUDGET_EXHAUSTED');
          const { code, stdout } = await fixtureDriver(attemptId)(invocation);
          return { code, stdout };
        } });
      if (result.status !== 'executed') throw new Error('WRITER_RECONCILIATION_REQUIRED');
      return result.result;
    } : createControllerTirionDriver({ ...config, ...identity, role, attemptId, budgetStore: budget,
      journal: activities, stateDir: options.writers.stateDir, ...(signal ? { signal } : {}),
      onDiagnosticMeta: meta => { lastWriterMeta.set(writerKey(role, attempt), meta); } });
    return async invocation => {
      const wallStart = now();
      const monoStart = performance.now();
      try {
        const queuedAtMs = now();
        return await compute(() => {
          const timeoutMs = invocation.timeoutMs - Math.max(0, now() - queuedAtMs);
          if (timeoutMs <= 0) throw new Error('INVALID_WORKER_BUDGET');
          return driver({ ...invocation, timeoutMs });
        });
      }
      catch (error) {
        const timings = {
          wallClockDurationMs: Math.max(0, Math.round(now() - wallStart)),
          monotonicDurationMs: Math.max(0, Math.round(performance.now() - monoStart)),
        };
        lastWriterTimings.set(writerKey(role, attempt), timings);
        if (signal?.aborted) {
          try { assertActive(); }
          catch (leaseError) {
            const meta = lastWriterMeta.get(writerKey(role, attempt));
            const sessionStats = budget.caseSessions(shiftId, caseId).find(s => s.sessionKey === attemptId);
            recordDiagnostic({
              phase: role === 'Fixer' ? 'fixer' : 'net_builder',
              attempt,
              code: 'STALE_LEASE_TOKEN',
              modelId: meta?.modelId ?? config.loopback?.model,
              ...(meta?.toolNames ? { toolNames: meta.toolNames } : {}),
              ...(meta?.toolCounts ? { toolCounts: meta.toolCounts } : {}),
              rejectionCodes: ['STALE_LEASE_TOKEN'],
              ...(meta?.patchAttempted !== undefined ? { patchAttempted: meta.patchAttempted } : {}),
              ...(meta?.workspaceBytesChanged !== undefined ? { workspaceBytesChanged: meta.workspaceBytesChanged } : {}),
              wallClockDurationMs: meta?.wallClockDurationMs ?? timings.wallClockDurationMs,
              monotonicDurationMs: meta?.monotonicDurationMs ?? timings.monotonicDurationMs,
              requestCount: meta?.requestCount ?? sessionStats?.requests ?? 0,
              metadataRequestCount: meta?.metadataRequestCount ?? sessionStats?.metadataRequests ?? 0,
              leaseOwnership: 'expired_or_stale',
            });
            throw leaseError;
          }
        }
        if (error instanceof BudgetExhaustedError) throw new Error('BUDGET_EXHAUSTED', { cause: error });
        throw error;
      } finally {
        if (!lastWriterTimings.has(writerKey(role, attempt))) {
          lastWriterTimings.set(writerKey(role, attempt), {
            wallClockDurationMs: Math.max(0, Math.round(now() - wallStart)),
            monotonicDurationMs: Math.max(0, Math.round(performance.now() - monoStart)),
          });
        }
      }
    };
  }

  /** Reconcile an incomplete NULL writer receipt strictly from durable controller evidence. */
  async function reconcileIncompleteWriter(role: 'Net Builder' | 'Fixer', attempt: number, permissionId?: string): Promise<'retry_safe' | 'hold'> {
    const attemptId = job(`${role === 'Fixer' ? 'source' : 'test'}:${attempt}`);
    const taskId = `tirion:${digestText(attemptId)}`;
    const [writerRecord, exitRecord, fixtureRecord, diskAttempt] = await Promise.all([
      activities.getRecord(`${taskId}:writer`),
      activities.getRecord(`${taskId}:exit`),
      activities.getRecord(`${attemptId}:fixture-writer`),
      readTirionAttempt({ stateDir: options.writers.stateDir, attemptId }).catch(() => 'corrupt' as const),
    ]);
    if (writerRecord !== undefined || exitRecord !== undefined || fixtureRecord !== undefined || diskAttempt !== undefined) {
      return 'hold';
    }
    if (budget.hasTirionSession(attemptId)) return 'hold';
    if (role === 'Fixer' && permissionId !== undefined) {
      const permits = new NetBuildersStore(dbPath);
      try {
        const permit = permits.get(permissionId);
        if (!permit || permit.consumedAtMs !== null || permit.revokedAtMs !== null) return 'hold';
      } finally { permits.close(); }
    }
    return 'retry_safe';
  }

  async function scout(progress: CaseProgress) {
    if (generation > 0) return;
    const ranking = rankInventory(options.inventory.issues, path => Object.hasOwn(netBuilders.files, path)
      ? { sha: netBuilders.pinnedSha, source: netBuilders.files[path]! } : undefined, options.inventory.scopeFor);
    const inventory = register('Scout', 'ranked-inventory', sealedDigest([netBuilders.pinnedSha, ranking]));
    const only = options.inventory.issues.length === 1 ? options.inventory.issues[0] : undefined;
    if (only) progress.publicEvidence = { issue: only.issueKey, symbol: only.symbol, rule: only.rule, filePath: only.filePath };
    if (!ranking.candidates.length) {
      const stale = ranking.rejected.find(issue => issue.state === 'STALE');
      const denied = stale ?? ranking.rejected[0];
      setState(progress, denied?.state ?? 'OUT_OF_SCOPE', denied?.reason ?? 'NO_ELIGIBLE_CANDIDATES');
      return;
    }
    if (now() >= deadline && !await activities.getRecord(job('scout-decision'))) { setState(progress, 'HELD', 'DEADLINE_EXPIRED'); return; }
    const step = 'scout-decision';
    const scoutWallStart = now();
    const scoutMonoStart = performance.now();
    const result = await decide<OmegaScoutResult>(step, () => runOmegaScout({ ...model(step), candidates: ranking.candidates, now }),
      { status: 'HOLD', reason: 'INVALID_AGENT_OUTPUT', roleDigest: getRoleDigest('Scout'), attempts: 0 });
    if (result.status === 'HOLD') {
      if (result.reason === 'INVALID_AGENT_OUTPUT') {
        recordDiagnostic({
          phase: 'scout',
          attempt: result.attempts,
          code: 'INVALID_AGENT_OUTPUT',
          modelId: options.model.modelId ?? options.model.provider.id,
          ...(result.validationReasons ? { rejectionCodes: result.validationReasons } : { rejectionCodes: ['INVALID_AGENT_OUTPUT'] }),
          wallClockDurationMs: Math.max(0, Math.round(now() - scoutWallStart)),
          monotonicDurationMs: Math.max(0, Math.round(performance.now() - scoutMonoStart)),
          requestCount: result.attempts,
          leaseOwnership: signal?.aborted ? 'expired_or_stale' : 'active',
        });
      }
      progress.scoutDecision = result; setState(progress, 'HELD', result.reason); return;
    }
    const { selected, ...decision } = result;
    progress.publicEvidence = { issue: selected.issueKey, symbol: selected.symbol, rule: selected.rule, filePath: selected.filePath };
    progress.scoutDecision = decision;
    const candidate = register('Scout', 'selected-candidate', digestText(canonicalSerialize(selected)));
    try { handoff('DISCOVERED', 'Scout', 'Historian', 'REVIEW_HISTORY', [inventory, candidate]); }
    catch (error) {
      if (!(error instanceof Error) || error.message !== 'HANDOFF_BUDGET_EXHAUSTED') throw error;
      setState(progress, 'HELD', now() >= deadline ? 'DEADLINE_EXPIRED' : 'BUDGET_EXHAUSTED'); return;
    }
    progress.selected = selected;
  }

  function receiveNetEvidence({ state, sender, receiver, requestedAction, artifactDigests, testAttempt }: NetBuildersHandoff): Handoff {
    if (sender === 'Scout') {
      const envelope = receipts().find(receipt => receipt.envelope.jobKey === job('REVIEW_HISTORY'))?.envelope;
      if (!envelope || !artifactDigests.every(digest => envelope.artifactDigests.includes(digest))) throw new Error('UNKNOWN_ARTIFACT');
      return envelope;
    }
    // Net Builders cannot route work to the Night Desk. Only Reporter authorizes an investigation.
    if (receiver === 'Investigator') throw new Error('HANDOFF_ROUTE_DENIED');
    // Intake validates references against the ledger; it never registers artifacts from the proposed handoff.
    return handoff(state, sender, receiver, requestedAction, artifactDigests, testAttempt ? `${requestedAction}:2` : requestedAction);
  }

  async function buildNet(progress: CaseProgress) {
    if (generation > 0 || !progress.selected) return;
    const { selected } = progress;
    const { allowedGenerators, challenge, files, pinnedSha, history, freeze, verify, workerTimeoutMs } = netBuilders;
    const planStep = 'challenger-plan';
    const planHold = { status: 'HOLD', reason: 'INVALID_AGENT_OUTPUT', roleDigest: getRoleDigest('Challenger'), attempts: 0 } as const;
    const target = publication?.controller.policy ?? options.publicationTarget;
    const buildNetWallStart = now();
    const buildNetMonoStart = performance.now();
    let net: Awaited<ReturnType<typeof runNetBuilders>>;
    try {
      net = await runNetBuilders({ ...identity, dbPath, deadline, now, files, pinnedSha,
      history: candidate => { assertActive(); return history(candidate); },
      freeze: candidate => compute(() => freeze(candidate)), verify: (...args) => compute(() => verify(...args)),
      ...(workerTimeoutMs === undefined ? {} : { workerTimeoutMs }),
      finding: selected, scope: selected.scope, environment: environmentDigest(debtSurgeons.environment),
      ...(target ? { publicationTarget: { repo: target.repo, project: target.project } } : {}), worker: (invocation, attempt) => writer('Net Builder', attempt)(invocation),
      coordination: {
        key: binding,
        recordArtifact: register,
        handoff: receiveNetEvidence,
        assertActive,
        reconcileIncompleteWriter: attempt => reconcileIncompleteWriter('Net Builder', attempt),
        onWriterFailure: ({ attempt, error, code: rawCode, workspaceBytesChanged }) => {
          const diagCode = classifyDiagnosticCode(rawCode, error);
          if (!diagCode) return;
          const k = writerKey('Net Builder', attempt);
          const meta = lastWriterMeta.get(k);
          const timings = lastWriterTimings.get(k);
          const attemptId = job(`test:${attempt}`);
          const sessionStats = budget.caseSessions(shiftId, caseId).find(s => s.sessionKey === attemptId);
          const stale = diagCode === 'STALE_LEASE_TOKEN' || Boolean(signal?.aborted);
          const syntaxDiags = (() => {
            if (!(error instanceof Error) || !error.cause || typeof error.cause !== 'object') return [];
            const raw = (error.cause as { diagnostics?: unknown }).diagnostics;
            return Array.isArray(raw)
              ? raw.filter((v): v is string => typeof v === 'string' && /^TS(?:\d+|_ERR)(?:@L\d+:C\d+)?$/u.test(v)).slice(0, 8)
              : [];
          })();
          const rejectionCodes = [...new Set([diagCode, ...(rawCode === diagCode ? [] : [rawCode]), ...syntaxDiags])];
          recordDiagnostic({
            phase: 'net_builder',
            attempt,
            code: diagCode,
            modelId: meta?.modelId ?? options.writers.netBuilder.loopback?.model,
            ...(meta?.toolNames ? { toolNames: meta.toolNames } : {}),
            ...(meta?.toolCounts ? { toolCounts: meta.toolCounts } : {}),
            rejectionCodes,
            ...(meta?.patchAttempted !== undefined ? { patchAttempted: meta.patchAttempted } : {}),
            ...(workspaceBytesChanged !== undefined ? { workspaceBytesChanged } :
              meta?.workspaceBytesChanged !== undefined ? { workspaceBytesChanged: meta.workspaceBytesChanged } : {}),
            ...(meta?.wallClockDurationMs !== undefined ? { wallClockDurationMs: meta.wallClockDurationMs } :
              timings ? { wallClockDurationMs: timings.wallClockDurationMs } : {}),
            ...(meta?.monotonicDurationMs !== undefined ? { monotonicDurationMs: meta.monotonicDurationMs } :
              timings ? { monotonicDurationMs: timings.monotonicDurationMs } : {}),
            requestCount: meta?.requestCount ?? sessionStats?.requests ?? 0,
            metadataRequestCount: meta?.metadataRequestCount ?? sessionStats?.metadataRequests ?? 0,
            leaseOwnership: stale ? 'expired_or_stale' : 'active',
          });
        },
      },
      challenge: async (candidate, observedHistory) => {
        const planWallStart = now();
        const planMonoStart = performance.now();
        const plan = await decide<OmegaChallengerPlanResult>(planStep, () => runOmegaChallengerPlan({ ...model(planStep), allowedGenerators,
          symbol: candidate.symbol, rule: candidate.rule, publicContract: debtSurgeons.publicContract,
          historySummary: `${observedHistory.status}; ${observedHistory.publicExamples?.length ?? 0} supported public examples.` }), planHold);
        if (plan.status === 'HOLD') {
          if (plan.reason === 'INVALID_AGENT_OUTPUT') {
            recordDiagnostic({
              phase: 'challenger_plan',
              attempt: plan.attempts,
              code: 'INVALID_AGENT_OUTPUT',
              modelId: options.model.modelId ?? options.model.provider.id,
              ...(plan.validationReasons ? { rejectionCodes: plan.validationReasons } : { rejectionCodes: ['INVALID_AGENT_OUTPUT'] }),
              wallClockDurationMs: Math.max(0, Math.round(now() - planWallStart)),
              monotonicDurationMs: Math.max(0, Math.round(performance.now() - planMonoStart)),
              requestCount: plan.attempts,
              leaseOwnership: signal?.aborted ? 'expired_or_stale' : 'active',
            });
          }
          return undefined;
        }
        return challenge(candidate, observedHistory, [...plan.decision.selectedGenerators], caseId);
      },
      });
    } catch (error) {
      if (isLeaseInterruption(error)) {
        recordDiagnostic({
          phase: 'net_builder',
          attempt: 0,
          code: 'STALE_LEASE_TOKEN',
          modelId: options.writers.netBuilder.loopback?.model,
          rejectionCodes: ['STALE_LEASE_TOKEN'],
          wallClockDurationMs: Math.max(0, Math.round(now() - buildNetWallStart)),
          monotonicDurationMs: Math.max(0, Math.round(performance.now() - buildNetMonoStart)),
          leaseOwnership: 'expired_or_stale',
        });
      }
      throw error;
    }
    const decision = await activities.getRecord(job(planStep));
    if (decision?.status === 'succeeded' && typeof decision.result === 'string') {
      progress.challengerPlan = JSON.parse(decision.result) as OmegaChallengerPlanResult;
    } else if (net.reason === 'CHALLENGE_PLAN_HOLD') progress.challengerPlan = planHold;
    delete progress.selected;
    const permission = net.permission;
    let prover: ProverArtifact | undefined;
    if (permission) {
      const artifacts = new PrivateChallengeStore(dbPath);
      try {
        const stored = artifacts.read<ProverArtifact>(proverKey(caseId, revision, permission.certificateDigest), 'prover');
        if (stored && sealedDigest(stored) === permission.publicationProverDigest) prover = stored;
      } finally { artifacts.close(); }
    }
    progress.publicEvidence = { ...progress.publicEvidence, ...publicPermissionEvidence(net.permissionDecisionSnapshot),
      ...(net.history ? { history: publicHistory(net.history) } : {}),
      ...(net.gap ? publicFaultEvidence(net.gap.faults, net.transitions.includes('GAP_CONFIRMED'), prover) : {}) };
    progress.netBuilders = { state: net.state, transitions: net.transitions, ...(net.reason ? { reason: net.reason } : {}),
      ...(net.permission ? { certificateDigest: net.permission.certificateDigest } : {}) };
    setState(progress, net.state, net.reason);
    if (net.state !== 'PROTECTED') return;
    if (!net.permission || !net.testReceiptKey) { setState(progress, 'HELD', 'PROVER_UNVERIFIED'); return; }
    const references = [register('Prover', 'permission', sealedDigest(net.permission)),
      register('Prover', 'certificate', net.permission.certificateDigest)];
    try { handoff('PROTECTED', 'Prover', 'Fixer', 'REFACTOR_SOURCE', references); }
    catch (error) {
      if (!(error instanceof Error) || error.message !== 'HANDOFF_BUDGET_EXHAUSTED') throw error;
      const permits = new NetBuildersStore(dbPath);
      try { permits.revoke(net.permission.permissionId, now()); } finally { permits.close(); }
      setState(progress, 'HELD', now() >= deadline ? 'DEADLINE_EXPIRED' : 'BUDGET_EXHAUSTED');
      return;
    }
    progress.protectedCase = { permission: net.permission, testReceiptKey: net.testReceiptKey };
  }

  function lockedTest(permission: ScopedPermission, testReceiptKey: string) {
    const permits = new NetBuildersStore(dbPath);
    const artifacts = new PrivateChallengeStore(dbPath);
    try {
      const saved = permits.readWriterReceipt<{ test: string; after: string }>(testReceiptKey);
      const prover = artifacts.read<ProverArtifact>(proverKey(caseId, revision, permission.certificateDigest), 'prover');
      if (!prover || prover.caseId !== caseId || prover.revision !== revision || prover.shiftId !== shiftId ||
          sealedDigest(prover) !== permission.publicationProverDigest ||
          digestText(canonicalSerialize(prover.evidence)) !== permission.certificateDigest) return;
      return saved?.after === permission.testTreeDigest && typeof saved.test === 'string' &&
        digestText(saved.test) === prover.evidence.newTestTree ? saved.test : undefined;
    } catch (error) {
      if (error instanceof Error && error.message === 'CORRUPT_CHALLENGE_RECEIPT') return undefined;
      throw error;
    } finally { artifacts.close(); permits.close(); }
  }

  async function repair(progress: CaseProgress) {
    if (generation > 0 || progress.state !== 'PROTECTED' || !progress.protectedCase) return;
    const { permission, testReceiptKey } = progress.protectedCase;
    delete progress.protectedCase;
    const test = lockedTest(permission, testReceiptKey);
    if (test === undefined || !permission.lockedTestPath) { setState(progress, 'HELD', 'PROVER_UNVERIFIED'); return; }
    const repairWallStart = now();
    const repairMonoStart = performance.now();
    let debt: Awaited<ReturnType<typeof runDebtSurgeons>>;
    try {
      debt = await runDebtSurgeons({ ...debtSurgeons, dbPath, deadline, now, permissionId: permission.permissionId, current: permission,
      engineering: candidate => compute(() => debtSurgeons.engineering(candidate)),
      mapped: (...args) => compute(() => debtSurgeons.mapped(...args)),
      files: { ...netBuilders.files, [permission.lockedTestPath]: test },
      worker: (invocation, attempt) => writer('Fixer', attempt)(invocation),
      coordination: {
        ...identity,
        key: binding,
        assertActive,
        reconcileIncompleteWriter: (attempt, permissionId) => reconcileIncompleteWriter('Fixer', attempt, permissionId),
        onWriterFailure: ({ attempt, error, code: rawCode, workspaceBytesChanged }) => {
          const diagCode = classifyDiagnosticCode(rawCode, error, 'fixer');
          if (!diagCode) return;
          const attemptId = job(`source:${attempt}`);
          const meta = lastWriterMeta.get(writerKey('Fixer', attempt));
          const timings = lastWriterTimings.get(writerKey('Fixer', attempt));
          const sessionStats = budget.caseSessions(shiftId, caseId).find(s => s.sessionKey === attemptId);
          recordDiagnostic({
            phase: 'fixer',
            attempt,
            code: diagCode,
            modelId: meta?.modelId ?? options.writers.fixer.loopback?.model,
            ...(meta?.toolNames ? { toolNames: meta.toolNames } : {}),
            ...(meta?.toolCounts ? { toolCounts: meta.toolCounts } : {}),
            rejectionCodes: [rawCode],
            ...(meta?.patchAttempted !== undefined ? { patchAttempted: meta.patchAttempted } : {}),
            ...((meta?.workspaceBytesChanged ?? workspaceBytesChanged) !== undefined
              ? { workspaceBytesChanged: meta?.workspaceBytesChanged ?? workspaceBytesChanged } : {}),
            ...(meta?.wallClockDurationMs !== undefined ? { wallClockDurationMs: meta.wallClockDurationMs } :
              timings?.wallClockDurationMs !== undefined ? { wallClockDurationMs: timings.wallClockDurationMs } : {}),
            ...(meta?.monotonicDurationMs !== undefined ? { monotonicDurationMs: meta.monotonicDurationMs } :
              timings?.monotonicDurationMs !== undefined ? { monotonicDurationMs: timings.monotonicDurationMs } : {}),
            requestCount: meta?.requestCount ?? sessionStats?.requests ?? 0,
            metadataRequestCount: meta?.metadataRequestCount ?? sessionStats?.metadataRequests ?? 0,
            leaseOwnership: diagCode === 'STALE_LEASE_TOKEN' || signal?.aborted ? 'expired_or_stale' : 'active',
          });
        },
        handoff(attempt, candidateDigest, repairDiffDigest) {
          register('Fixer', 'candidate-source', candidateDigest);
          register('Fixer', 'repair-diff', repairDiffDigest);
          handoff('REFACTORING', 'Fixer', 'Challenger', 'VERIFY_BEHAVIOR', [candidateDigest, repairDiffDigest], `VERIFY_BEHAVIOR:${attempt}`);
        },
      },
      reviewer: ({ candidateDigest, challenge }) => {
        register('Challenger', 'differential-summary', sealedDigest([candidateDigest, challenge]));
        // Scope the review to this exact candidate; no Fixer transcript enters its model context.
        const step = `challenger-review:${candidateDigest}`;
        return decide(step, () => runOmegaChallengerReview({ ...model(step), candidateDigest, challenge }), 'insufficient');
      },
      });
    } catch (error) {
      if (isLeaseInterruption(error)) {
        recordDiagnostic({
          phase: 'fixer',
          attempt: 0,
          code: 'STALE_LEASE_TOKEN',
          modelId: options.writers.fixer.loopback?.model,
          rejectionCodes: ['STALE_LEASE_TOKEN'],
          wallClockDurationMs: Math.max(0, Math.round(now() - repairWallStart)),
          monotonicDurationMs: Math.max(0, Math.round(performance.now() - repairMonoStart)),
          leaseOwnership: 'expired_or_stale',
        });
      }
      throw error;
    }
    progress.debtSurgeons = debt;
    const attempt = debt.attempts.at(-1);
    if (attempt?.engineeringChecks) {
      progress.publicEvidence = { ...progress.publicEvidence, review: { ...progress.publicEvidence?.review,
        checks: [...attempt.engineeringChecks, `Mapped fault replay: ${attempt.mappedFaultsDetected} passed`] } };
    }
    const differential = attempt?.challenger;
    if (differential) {
      const evidence = new NetBuildersStore(dbPath);
      try {
        const plan = permission.selectionRef && evidence.readPlan(permission.selectionRef);
        const probes = [...debtSurgeons.historyProbes.map(probe => ({ ...probe, lane: 'historical' as const })),
          ...debtSurgeons.publicProbes.map(probe => ({ ...probe, lane: 'public' as const }))];
        const plannedDistinct = plan && plan.status === 'READY' ? challengeProbes(probes, plan).length : undefined;
        progress.publicEvidence = { ...progress.publicEvidence, challenge: publicChallenge(differential, plannedDistinct) };
      } finally { evidence.close(); }
    }
    const review = debt.attempts.at(-1)?.reviewer;
    if (review) progress.challengerReview = review;
    setState(progress, debt.state, debt.reason);
    if (debt.state !== 'PR_PENDING') return;
    const artifacts = new PrivateChallengeStore(dbPath);
    try {
      const accepted = artifacts.read<AcceptedRepair>(repairKey(caseId, revision), 'accepted');
      if (!accepted || accepted.state !== 'PR_PENDING' || accepted.caseId !== caseId || accepted.revision !== revision) {
        setState(progress, 'HELD', 'REPAIR_NOT_ACCEPTED'); return;
      }
      register('Challenger', 'accepted-repair', sealedDigest(accepted));

    } finally { artifacts.close(); }
  }

  async function commitRepair(progress: CaseProgress) {
    if (!publication?.buildCommits || (generation === 0 && progress.state !== 'PR_PENDING')) return;
    const { buildCommits, controller } = publication;
    const stepId = 'build-publication-commits';
    const idempotencyKey = job(stepId);
    const record = await activities.getRecord(idempotencyKey);
    if (record?.status === 'succeeded') { progress.commitTree = publicationTreeSchema.parse(record.result); return; }
    if (now() >= deadline) return;
    const artifacts = new PrivateChallengeStore(dbPath);
    const permits = new NetBuildersStore(dbPath);
    try {
      const accepted = artifacts.read<AcceptedRepair>(repairKey(caseId, revision), 'accepted');
      if (!accepted || accepted.caseId !== caseId || accepted.revision !== revision || accepted.state !== 'PR_PENDING') return;
      const permit = verifyPermission(permits, accepted);
      const testPath = permit.lockedTestPath!;
      const testContent = accepted.files[testPath];
      const tested = accepted.engineering.gitTree;
      if (testContent === undefined || tested?.base !== permit.baselineSha) return;
      const intent: CaseCommitIntent = { baseSha: permit.baselineSha, sourcePath: permit.approvedFile, sourceContent: accepted.scope.source,
        testPath, testContent, timestampSec: Math.floor(accepted.verifiedAtMs / 1_000),
        testMessage: 'test: protect verified behavior', sourceMessage: 'refactor: repair verified finding',
        authorName: 'Safety Net', authorEmail: 'safety-net@users.noreply.github.com' };
      const result = await activities.executeDurableStep({ taskId: binding, epochId: ROLE_POLICY_VERSION, stepId, idempotencyKey,
        stepKind: 'compute', input: { ...identity, timestampSec: intent.timestampSec, intentDigest: sealedDigest(intent),
          repairDigest: sealedDigest(accepted), testedTree: tested.testedTree },
        // A dead owner cannot change a ref or publish; object writes with the same input converge to the same SHAs.
        reconcileUncertain: () => ({ outcome: 'retry_safe' }), execute: async () => {
          const { testCommit, head, testedTree } = await buildCommits(intent);
          const tree = { testCommit, head, testedTree };
          assertTwoStageCommitTree(controller.directory, tree, intent.baseSha, intent.sourcePath, testPath);
          if (testedTree !== tested.testedTree) throw new Error('GIT_TREE_MISMATCH');
          return tree;
        } });
      if (result.status === 'held') throw new Error(result.reason);
      progress.commitTree = result.result;
    } finally { permits.close(); artifacts.close(); }
  }

  async function gatekeeper(progress: CaseProgress) {
    if (!publication || (generation === 0 && progress.state !== 'PR_PENDING')) return;
    const action = 'PUBLISH_VERIFIED_REPAIR';
    const prior = receipts().find(receipt => receipt.envelope.jobKey === job(action));
    if (!prior && now() >= deadline) { setState(progress, 'PR_PENDING', 'PUBLICATION_DEADLINE_EXPIRED'); return; }
    handoff('PR_PENDING', 'Debt Surgeons', 'Gatekeeper', action, prior?.envelope.artifactDigests ?? [...allowed()]);
    const permits = new NetBuildersStore(dbPath);
    let started: boolean;
    try { started = permits.publication(caseId) !== undefined; } finally { permits.close(); }
    const controller = new PublicationController(publication.controller);
    const tree = publication.request.tree ?? progress.commitTree;
    if (tree) progress.publicEvidence = { ...progress.publicEvidence, review: { ...progress.publicEvidence?.review,
      testCommit: tree.testCommit, repairCommit: tree.head } };
    const published = started ? await controller.resume(caseId) : tree ? await controller.start({ caseId, revision, tree,
      ...(publication.buildCommits ? { treeBinding: 'deferred-commits' as const } : {}) }) : undefined;
    if (!published) { setState(progress, 'PR_PENDING', 'PUBLICATION_COMMIT_INTENT_MISSING'); return; }
    progress.publication = publicationSummary(published);
    if (published.reviewReceipt) {
      const { checks, ...links } = publicReview(published.reviewReceipt);
      const local = (progress.publicEvidence?.review?.checks ?? []).filter(check => !/^(?:CI run |Sonar quality gate:|Safety Net check )/u.test(check));
      progress.publicEvidence = { ...progress.publicEvidence,
        review: { ...progress.publicEvidence?.review, ...links, checks: [...local, ...checks ?? []] } };
    }
    setState(progress, published.state, published.reason);
  }

  async function reporter(progress: CaseProgress) {
    const { state, reason, scoutDecision, challengerPlan, challengerReview, netBuilders, debtSurgeons, publication } = progress;
    if (publication?.disposition !== 'BACKOFF') {
      const outcome = register('Reporter', 'case-outcome', sealedDigest([identity, generation, state, reason]));
      handoff(state, reportSender(progress), 'Reporter', 'RECORD_OUTCOME', [outcome], `report:${generation}`, true);
    }
    const diagnosis = publication?.disposition !== 'BACKOFF' && options.investigator
      ? await captureInvestigatorReport(ledger, { ...identity, ...progress }, options.investigator, now(), deadline)
      : {};
    const report: CaseOutcomeReport = { schemaVersion: 1, ...identity, executionMode, finalState: state, reason,
      rolePolicyVersion: ROLE_POLICY_VERSION, roleDigests: ROLE_INSTRUCTION_DIGESTS, handoffs: receipts(), budgetSnapshot: snapshot(),
      publicEvidence: { ...progress.publicEvidence, ...diagnosis, tirionSessions: budget.caseSessions(shiftId, caseId) },
      ...(scoutDecision ? { scoutDecision } : {}), ...(challengerPlan ? { challengerPlan } : {}),
      ...(challengerReview ? { challengerReview } : {}), ...(netBuilders ? { netBuilders } : {}),
      ...(debtSurgeons ? { debtSurgeons } : {}), ...(publication ? { publication } : {}),
    };
    return { report: JSON.stringify(report) };
  }

  const stage = (name: string, run: (progress: CaseProgress) => Promise<void>) => ({ name, async run(progress: CaseProgress) {
    await run(progress);
    return { snapshot: JSON.stringify(progress) };
  } });
  return [stage('scout', scout), stage('net_builders', buildNet), stage('debt_surgeons', repair),
    ...(publication?.buildCommits ? [stage('commit_repair', commitRepair)] : []),
    stage('gatekeeper', gatekeeper), { name: 'reporter', run: reporter }];
}
