import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildChallengePlan } from '../../challenger/src/index.js';
import { parseStrykerReport, type MutatedRun, type SuiteRun } from '../../mutation/src/index.js';
import { projectDashboardBundle, readVerifiedShiftBundle, writeShiftBundle, type CaseEvidence, type MutationProofReceipt,
  type RecoveryReceipt, type ShiftEvent } from '../../reports/src/index.js';
import { ModelBudgetStore, resolveModelBudgetLimits } from './budget-store.js';
import { publicCaseReceiptSchema, publicFaultEvidence } from './case-evidence.js';
import { DurableToolJournal, HandoffLedgerStore } from './durable-tool-journal.js';
import { buildInvestigatorEvidenceInput, diagnoseCaseDeterministically, runInvestigatorDiagnosis } from './investigator.js';
import { captureInvestigatorReport, investigatorEvidenceFromCase } from './investigator-report.js';
import { runNetBuilders, type NetBuildersOptions } from './net-builders.js';
import { createLocalOllamaProvider, createSafetyNetAgents } from './omega-agents.js';
import { evaluateCounterfactualPermission } from './permission-counterfactual.js';
import { digestText } from './scout.js';

const identity = { shiftId: 'signature-shift', mode: 'drill' } as const;
const targetRevision = 'a'.repeat(40);
const revision = 'case-revision-1';
const now = Date.UTC(2026, 3, 10, 2);
const time = (second: number) => new Date(now + second * 1_000).toISOString();
const privateInput = 'sealed-challenger-sentinel';
const sourcePath = 'threshold.ts';
const testPath = 'threshold.test.ts';
const source = 'export function label(x: number) { return x < 5 ? "short" : "long"; }\n';
const tests = "import { test, expect } from 'vitest';\nimport { label } from './threshold.js';\ntest('below', () => expect(label(3)).toBe('short'));\n";
const edited = `${tests}test('edge', () => expect(label(5)).toBe('long'));\n`;
const dayBudget = { maxTirionSessions: 24, totalLocalCeiling: 240, omegaReasoningCeiling: 48, roleCaps: { Scout: 12, Challenger: 24 } };
let root: string;
beforeEach(async () => { root = await mkdtemp(join(os.tmpdir(), 'signature-integration-')); });
afterEach(async () => { vi.unstubAllGlobals(); await rm(root, { recursive: true, force: true }); });

function netOptions(dbPath: string, caseId: string, held = false): NetBuildersOptions {
  const start = source.indexOf('x < 5');
  const end = start + 'x < 5'.length;
  const environment = digestText('signature-fixture');
  const sourceTree = digestText(source);
  const issueKey = `fixture/${caseId}`;
  const decisionId = 'x < 5';
  const contractId = 'threshold label';
  const witness = { input: '5', original: 'long', mutated: 'short' };
  const [fault] = parseStrykerReport({ schemaVersion: '1.0', files: { [sourcePath]: { language: 'typescript', source,
    mutants: [{ id: '1', status: 'Survived', mutatorName: 'EqualityOperator', replacement: 'x <= 5',
      location: { start: { line: 1, column: start + 1 }, end: { line: 1, column: end + 1 } } }],
  } } }).faults.values();
  const suite = (runId: string, strengthened = false): SuiteRun => {
    const collected = strengthened ? ['below', 'edge'] : ['below'];
    return { runId, sourceTree, environment, testTree: digestText(strengthened ? edited : tests), collected, executed: collected,
      fullSuite: true, outcome: 'PASS' };
  };
  const mutate = (id: string, killed = false): MutatedRun => ({ ...suite(id, killed), faultFingerprint: fault!.fingerprint, covered: true,
    status: killed ? 'Killed' : 'Survived', ...(killed ? { outcome: 'FAIL', assertion: { testId: 'edge', assertionId: 'edge-check', difference: witness } } : {}) });
  return { dbPath, ...identity, caseId, revision, pinnedSha: targetRevision, environment, now: () => now, deadline: now + 60_000,
    files: { [sourcePath]: source, [testPath]: tests }, finding: { issueKey, filePath: sourcePath, symbol: 'label', baselineSha: targetRevision,
      sourceHash: sourceTree, start, end, rule: 'fixture/threshold', message: 'Threshold condition' },
    scope: { testPath, contractId, decisionId, directPublicContract: true, clearDecisionLink: true, isolatedTest: true,
      fastRunner: true, singleSmallEdit: true, baselineMs: 100, exclusions: [] },
    history: async () => ({ baselineSha: targetRevision, sourcePath, testPath, status: 'NO_MATCH', limitations: [], commits: [], digest: digestText('history') }),
    freeze: async () => ({ baseline: [suite('base-1'), suite('base-2')], faults: [{ fault: fault!, witness,
      coupling: { issueKey, filePath: sourcePath, decisionId, contractId, evidenceId: 'boundary-probe', faultFingerprint: fault!.fingerprint },
      originalRuns: [mutate('original-1'), mutate('original-2')],
    }] }),
    challenge: async (_candidate, history) => buildChallengePlan({ caseId, revision, historyDigest: history.digest, generatorVersion: 'signature-fixture',
      comparatorVersion: '1', seed: 98701, exhaustiveDomain: [privateInput] }),
    worker: async ({ root: workerRoot }) => {
      await writeFile(join(workerRoot, testPath), edited);
      return { code: 0, stdout: JSON.stringify({ schema_version: 1, exit_code: 0, outcome: { status: 'completed' }, session_id: 'fixture-writer' }) };
    },
    verify: async () => ({ additive: [suite('add-1', true), suite('add-2', true)], restored: suite('restored', true), exposedInputs: [5],
      faults: [{ fingerprint: fault!.fingerprint, intendedAssertion: { testId: 'edge', assertionId: 'edge-check' },
        strengthenedRuns: [mutate('kill-1', true), mutate('kill-2', true)], removal: { ...mutate('removal'), disposable: !held } }],
    }),
  };
}

async function recover(dbPath: string, caseId: string) {
  const checkpoint = { taskId: 'fixture-workflow', epochId: 'v1', stepId: 'checkpoint', idempotencyKey: 'checkpoint-protected',
    stepKind: 'compute', input: { caseId }, execute: vi.fn(() => ({ checkpointId: 'cp-protected' })), reconcileUncertain: () => ({ outcome: 'retry_safe' } as const) } as const;
  const publicIndex = new Set<string>();
  const effect = { ...checkpoint, stepKind: 'activity', stepId: 'index', idempotencyKey: 'index-case', execute: vi.fn((): { indexed: boolean } => {
    publicIndex.add(caseId);
    throw new Error('response lost after indexing');
  }), reconcileUncertain: vi.fn(() => publicIndex.has(caseId) ? { outcome: 'recovered', result: { indexed: true } } as const
    : { outcome: 'hold', reason: 'INDEX_UNCONFIRMED' } as const) } as const;
  let journal = await DurableToolJournal.open(dbPath);
  try {
    expect((await journal.executeDurableStep(checkpoint)).status).toBe('executed');
    await expect(journal.executeDurableStep(effect)).rejects.toThrow('response lost');
    expect((await journal.getRecord(effect.idempotencyKey))?.status).toBe('running');
  } finally { journal.close(); }
  journal = await DurableToolJournal.open(dbPath);
  try {
    expect(await journal.executeDurableStep(checkpoint)).toEqual({ status: 'replayed', result: { checkpointId: 'cp-protected' } });
    expect(await journal.executeDurableStep(effect)).toEqual({ status: 'reconciled', result: { indexed: true } });
    expect(checkpoint.execute).toHaveBeenCalledTimes(1);
    expect(effect.execute).toHaveBeenCalledTimes(1);
    const row = (second: number, receiptKey: string) => ({ ...identity, caseId, workflowRunId: checkpoint.taskId,
      timestamp: time(second), receiptKey, evidenceRef: `public-journal.json#${receiptKey}` });
    return [
      { ...row(1, 'checkpoint-saved'), source: 'CHECKPOINT', operationType: 'CHECKPOINT_SAVED', checkpointId: 'cp-protected' },
      { ...row(5, 'checkpoint-restored'), source: 'CHECKPOINT', operationType: 'CHECKPOINT_RESTORED', checkpointId: 'cp-protected' },
      { ...row(6, 'checkpoint-result'), source: 'JOURNAL', operationType: 'OPERATION_REUSED', operationKey: checkpoint.idempotencyKey },
      { ...row(7, 'index-reconciled'), source: 'RECONCILIATION', operationType: 'EXTERNAL_EFFECT_RECONCILED' },
    ] as const satisfies readonly RecoveryReceipt[];
  } finally { journal.close(); }
}

function assertReplayUnchanged(dbPath: string, snapshot: NonNullable<Awaited<ReturnType<typeof runNetBuilders>>['permissionDecisionSnapshot']>) {
  const store = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const content = () => ['m3_source_permissions', 'm4_revocations'].map(table => store.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
    const before = content();
    expect(before[0]).toHaveLength(1);
    expect(evaluateCounterfactualPermission(snapshot).hypothetical.verdict).toBe('APPROVED');
    expect(evaluateCounterfactualPermission(snapshot, { withheldReceiptId: 'mutation-proof' }).hypothetical).toEqual({ verdict: 'DENIED', reason: 'PROOF_DENIED' });
    expect(evaluateCounterfactualPermission(snapshot, { withheldReceiptId: 'baseline-corroboration' }).hypothetical.verdict).toBe('APPROVED');
    expect(evaluateCounterfactualPermission(snapshot, { targetRevision: 'b'.repeat(40) }).hypothetical.reason).toBe('REVISION_MISMATCH');
    expect(evaluateCounterfactualPermission(undefined).hypothetical.verdict).toBe('UNAVAILABLE');
    expect(content()).toEqual(before);
  } finally { store.close(); }
}

it('projects protected and held cases, resumed work, and grounded Investigator results from one sealed shift', async () => {
  const dbPath = join(root, 'controller.sqlite');
  const budget = new ModelBudgetStore(dbPath, dayBudget);
  const ledger = new HandoffLedgerStore(dbPath);
  try {
    const approved = netOptions(dbPath, 'protected-case');
    const run = await runNetBuilders(approved);
    expect(run.state, run.reason).toBe('PROTECTED');
    const snapshot = run.permissionDecisionSnapshot!;
    expect(snapshot.lockedTestTreeDigest).toBe(run.permission?.testTreeDigest);
    assertReplayUnchanged(dbPath, snapshot);

    const recoveryReceipts = await recover(dbPath, approved.caseId);
    const heldCases: CaseEvidence[] = [];
    const mutationReceipts: MutationProofReceipt[] = [];
    const { shiftId } = identity;
    expect(budget.reserveModelRequest({ shiftId, caseId: approved.caseId, role: 'Scout', provider: 'fixture-local',
      reservationId: 'shift-scout-proof', kind: 'omega' })).toBe(true);
    const overnight = budget.getSnapshot(shiftId);
    expect(overnight.remaining).toMatchObject({ totalLocalRequests: 239, omegaRequests: 47, tirionSessions: 24, byRole: { Scout: 11, Challenger: 24 } });
    const mockFetch = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', mockFetch);
    const model = { phase: 'post-shift', provider: createLocalOllamaProvider({ model: 'signature-fixture' }), maxCallsPerShift: 2 } as const;
    for (const [caseId, variant] of [['held-model', 'MODEL'], ['held-invalid', 'INVALID'], ['held-budget', 'EXHAUSTED']] as const) {
      const options = netOptions(dbPath, caseId, true);
      const held = await runNetBuilders(options);
      expect(held).toMatchObject({ state: 'HELD', reason: 'PROOF_DENIED' });
      const publicEvidence = publicCaseReceiptSchema.parse({ ...publicFaultEvidence(held.gap!.faults, true),
        issue: options.finding.issueKey, symbol: options.finding.symbol, permissionDecisionSnapshot: held.permissionDecisionSnapshot });
      const observed = { shiftId, caseId, revision, state: held.state, reason: held.reason!, publicEvidence,
        netBuilders: { transitions: held.transitions } };
      await expect(captureInvestigatorReport(ledger, observed, 'DEFERRED', now + 65_000, options.deadline)).resolves.toEqual({});
      const evidence = investigatorEvidenceFromCase(observed)!;
      const safe = buildInvestigatorEvidenceInput(evidence)!;
      const recorded = ledger.listHandoffs(caseId, revision).find(row => row.envelope.receiver === 'Investigator')!;
      expect(recorded.envelope).toMatchObject({ sender: 'Reporter', artifactDigests: [safe.evidenceDigest] });
      const baseline = diagnoseCaseDeterministically(safe);
      const response = { ...baseline, diagnosisSource: 'MODEL', evidenceRefs: variant === 'INVALID' ? ['challenge.json#verdict'] : baseline.evidenceRefs };
      if (variant !== 'EXHAUSTED') mockFetch.mockResolvedValueOnce(Response.json({ message: { content: JSON.stringify(response) } }));
      const diagnosis = await runInvestigatorDiagnosis({ ledger, evidence, model });
      expect(diagnosis).toMatchObject({ diagnosisSource: variant === 'MODEL' ? 'MODEL' : 'DETERMINISTIC_FALLBACK', category: 'MUTATION_PROOF_FAILURE' });
      await expect(runInvestigatorDiagnosis({ ledger, evidence, model })).resolves.toEqual(diagnosis);
      await expect(runInvestigatorDiagnosis({ ledger, evidence: { ...evidence, privateInputs: [privateInput], credentials: { token: 'ghp_fixture' } }, model }))
        .resolves.toBeUndefined();
      mutationReceipts.push({ caseId, targetRevision, kind: 'TEST_REMOVAL_CONTROL', faultId: held.gap!.faults[0]!.fault.fingerprint,
        result: 'FAILED', evidenceRef: `public-verification.json#${caseId}-removal` });
      heldCases.push({ ...identity, caseId, outcome: held.state, reason: held.reason!, eligible: true, investigated: true, ...publicEvidence, diagnosis });
    }
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(mockFetch.mock.calls)).not.toMatch(/sealed-challenger-sentinel|ghp_fixture/iu);
    expect(budget.getSnapshot(shiftId)).toEqual(overnight);

    const event = (sequence: number, second: number, kind: string, agent?: string): ShiftEvent => ({ ...identity, sequence, ts: time(second),
      kind, caseId: approved.caseId, summary: kind, ...(agent ? { agent } : {}) });
    const outputDir = join(root, 'sealed-shift');
    await writeShiftBundle({ outputDir, shift: { ...identity, targetRepo: 'fixture/repo', targetRevision, startedAtUtc: time(0), endedAtUtc: time(8),
      budget: { totalLocalRequests: overnight.totalLocalRequests, verifiedFreeRequests: 0, paidSpendUsdCents: 0 } },
    cases: [{ ...identity, ...publicFaultEvidence(run.gap!.faults, true), caseId: approved.caseId, outcome: 'PROTECTED', reason: 'PROTECTED',
      eligible: true, investigated: true, issue: approved.finding.issueKey, symbol: approved.finding.symbol, permissionDecisionSnapshot: snapshot }, ...heldCases],
    events: [event(1, 0, 'AGENT_ACTIVATED', 'Net Builder'), event(2, 2, 'INTERRUPTED'), event(3, 4, 'RESTARTED'), event(4, 6, 'OPERATION_REUSED')] });
    const sealed = await readVerifiedShiftBundle(outputDir);
    const original = structuredClone(sealed);
    const dashboard = projectDashboardBundle({ ...sealed, mutationReceipts,
      events: sealed.events.map(row => row.sequence === 4 ? { ...row, receiptKey: 'checkpoint-result' } : row),
      recoveryReceipts: [...recoveryReceipts, ...recoveryReceipts, { ...recoveryReceipts[2], receiptKey: 'unsafe',
        evidenceRef: 'public-journal.json#unsafe', operationKey: 'unexpected-operation', privateInputs: [privateInput] } as RecoveryReceipt] },
    { selectedCaseId: approved.caseId });
    expect(dashboard.morningBriefing.counts).toMatchObject({ total: 4, held: 3 });
    expect(dashboard.nineAgentActivity.roster).toHaveLength(9);
    expect(dashboard.nineAgentActivity.activities[0]?.agent).toBe('Net Builder');
    expect(dashboard.repairExplorer.selectedCaseId).toBe(approved.caseId);
    expect(dashboard.whatUnlockedTheFix?.snapshot).toEqual(snapshot);
    expect(dashboard.recoveryTimeline.entries.map(row => row.operationType)).toEqual(['SHIFT_STARTED', 'AGENT_ACTIVATED',
      'CHECKPOINT_SAVED', 'INTERRUPTED', 'RESTARTED', 'CHECKPOINT_RESTORED', 'OPERATION_REUSED', 'EXTERNAL_EFFECT_RECONCILED', 'SHIFT_COMPLETED']);
    expect(dashboard.recoveryTimeline.verifiedSavings).toEqual({ supportedByReceipts: true, reusedOperations: 1,
      preventedDuplicateEffects: 0, avoidedCalls: null, savedTimeMs: null });
    const plain = projectDashboardBundle(sealed, { selectedCaseId: 'held-model' });
    expect(plain.recoveryTimeline.verifiedSavings.supportedByReceipts).toBe(false);
    expect(plain.investigatorDiagnosis).toMatchObject({ status: 'READY', diagnosis: { diagnosisSource: 'MODEL' } });
    expect(dashboard.caseProjections.map(row => row.mutationProofLab.stages.length)).toEqual([19, 19, 19, 19]);
    const stages = dashboard.caseProjections.flatMap(row => row.mutationProofLab.stages);
    expect(new Set(stages.map(row => row.status))).toEqual(new Set(['COMPLETED', 'PENDING', 'HELD', 'FAILED', 'MISSING']));
    expect(dashboard.mutationProofLab?.stages.find(row => row.stage === 'SECOND_MUTATION_KILL')?.status).toBe('MISSING');
    expect(dashboard.reviewQueue.items.map(row => row.caseId)).toEqual(['held-budget', 'held-invalid', 'held-model']);
    expect(dashboard.evidenceCenter.artifacts.some(row => row.evidenceRef === 'cases/held-model/outcome.json')).toBe(true);
    expect(JSON.stringify(dashboard)).not.toMatch(/sealed-challenger-sentinel|ghp_fixture|98701/u);
    expect(sealed).toEqual(original);
    assertReplayUnchanged(dbPath, snapshot);
  } finally { ledger.close(); budget.close(); }
}, 30_000);

it('keeps the existing eight-role registry and both legacy and configurable Batch C policies', () => {
  const core = createSafetyNetAgents();
  const extended = createSafetyNetAgents({ includeInvestigator: true });
  expect(extended.agents.slice(0, 8).map(({ spec }) => spec.id)).toEqual(core.agents.map(({ spec }) => spec.id));
  expect(extended.roleDigests).toEqual(core.roleDigests);
  expect(extended.agents[8]?.spec.name).toBe('Investigator');
  expect(resolveModelBudgetLimits()).toMatchObject({ totalLocalCeiling: 108, omegaReasoningCeiling: 24, maxTirionSessions: 6 });
  expect(resolveModelBudgetLimits(dayBudget)).toMatchObject({ ...dayBudget, roleCaps: { Scout: 12, Challenger: 24, Gatekeeper: 0 } });
});
