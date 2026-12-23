import { describe, expect, it } from 'vitest';
import { permissionDecisionSnapshotSchema } from '../../domain/src/permission-decision-evidence.js';
import { caseSchema } from './model.js';
import { projectMutationProof, type MutationProofCaseEvidence, type MutationProofReceipt } from './mutation-proof-projection.js';

const caseId = 'threshold-case';
const targetRevision = 'a'.repeat(40);
const testCommit = 'b'.repeat(40);
const repairCommit = 'c'.repeat(40);
const mergeRevision = 'd'.repeat(40);
const faultId = 'e'.repeat(64);
const prUrl = 'https://github.com/example/project/pull/42';
const binding = { caseId, targetRevision, caseRevision: 'attempt-1', issueKey: 'sonar-threshold', symbol: 'distanceLabel',
  testPath: 'src/threshold.test.ts', sourcePath: 'src/threshold.ts', lockedTestTreeDigest: 'f'.repeat(64),
  environmentDigest: '0'.repeat(64), requiredFaultIds: [faultId] };
const receiptBinding = { binding, status: 'VALID' } as const;
const snapshot = permissionDecisionSnapshotSchema.parse({ ...binding, policyVersion: 'm3-net-builders-v1',
  recordedAtUtc: '2026-04-10T01:00:00.000Z', recorded: { verdict: 'APPROVED', reason: 'PERMISSION_GRANTED' }, receipts: [
    { ...receiptBinding, id: 'mutation-proof', kind: 'MUTATION_PROOF', required: true },
    { ...receiptBinding, id: 'test-lock', kind: 'TEST_LOCK', required: true },
    { ...receiptBinding, id: 'required-verification', kind: 'REQUIRED_VERIFICATION', required: true },
    { ...receiptBinding, id: 'baseline-corroboration', kind: 'BASELINE_CORROBORATION', required: false },
  ] });
const receipt = (key: string) => ({ caseId, targetRevision, result: 'VERIFIED', evidenceRef: `public-proof.json#${key}` } as const);
const caseIdentity = { caseId, shiftId: 'shift-1', mode: 'drill', eligible: true, investigated: true } as const;

function completedRepair(): MutationProofCaseEvidence {
  // Bundle-shaped fixture with a recorded post-merge confirmation and explicit attestations for the granular stages.
  const publicCase = caseSchema.parse({ ...caseIdentity, outcome: 'CONFIRMED_FIXED', reason: 'MAIN_VERIFIED',
    issue: binding.issueKey, symbol: binding.symbol, mergeRevision, permissionDecisionSnapshot: snapshot,
    faults: [{ faultId, disposition: 'NEWLY_CAUGHT', baselineSurvival: 'Survived two original-suite runs', testFailure: 'Edge assertion failed' }],
    review: { newTest: 'Threshold equality', testCommit, repairCommit, prUrl }, challenge: { status: 'COMPLETE', verdict: 'pass' },
  });
  return { ...publicCase, receipts: [
    { ...receipt('threshold'), kind: 'SOURCE_DECISION' },
    { ...receipt('edge-assertion'), kind: 'NAMED_ASSERTION', faultId },
    { ...receipt('kill-1'), kind: 'MUTATION_KILL', faultId, replay: 1, runId: 'kill-run-1' },
    { ...receipt('kill-2'), kind: 'MUTATION_KILL', faultId, replay: 2, runId: 'kill-run-2' },
    { ...receipt('removal'), kind: 'TEST_REMOVAL_CONTROL', faultId },
    { ...receipt('repair-check'), kind: 'REPAIRED_SOURCE_CHECK', repairRevision: repairCommit },
    { ...receipt('mapped-check'), kind: 'MAPPED_FAULT_CHECK', faultId, repairRevision: repairCommit },
    { ...receipt('ci'), kind: 'CI_CHECK', prUrl, repairRevision: repairCommit },
    { ...receipt('sonar'), kind: 'SONAR_GATE', repairRevision: repairCommit },
  ] };
}

const observations = (evidence: MutationProofCaseEvidence) => Object.fromEntries(projectMutationProof(evidence).stages.map(row => [row.stage, row]));

describe('projectMutationProof', () => {
  it('projects the nineteen distinct stages of a completed repair with explicit recorded evidence', () => {
    const evidence = completedRepair();
    const result = projectMutationProof(evidence);
    expect(result.faultId).toBe(faultId);
    expect(result.stages.map(row => row.stage)).toEqual([
      'ORIGINAL_SONAR_FINDING', 'AFFECTED_SOURCE_DECISION', 'SELECTED_MUTATION', 'BASELINE_MUTANT_SURVIVAL', 'BASELINE_TEST_BEHAVIOR',
      'GENERATED_REGRESSION_TEST', 'NAMED_ASSERTION', 'FIRST_MUTATION_KILL', 'SECOND_MUTATION_KILL', 'TEST_REMOVAL_CONTROL',
      'LOCKED_TEST_DIGEST', 'AUTHORIZED_SOURCE_REPAIR', 'REPAIRED_SOURCE_VERIFICATION', 'MAPPED_FAULT_VERIFICATION', 'CHALLENGER_VERDICT',
      'SEPARATE_GIT_COMMITS', 'GITHUB_PR_AND_CI', 'SONAR_QUALITY_GATE', 'CONFIRMED_POST_MERGE',
    ]);
    expect(result.stages.every(row => row.status === 'COMPLETED' && row.evidenceRefs.length > 0 && row.detail.length > 0)).toBe(true);
    const stages = observations(evidence);
    expect(stages.FIRST_MUTATION_KILL?.evidenceRefs).toEqual(['public-proof.json#kill-1']);
    expect(stages.SECOND_MUTATION_KILL?.evidenceRefs).toEqual(['public-proof.json#kill-2']);
    expect(stages.SEPARATE_GIT_COMMITS?.detail).toContain(`Commit B (repair): ${repairCommit}`);
    expect(Object.isFrozen(result.stages[0]?.evidenceRefs)).toBe(true);
  });

  it('leaves absent stages missing, and reports pending, held and failed only where observed', () => {
    const stages = observations({ caseId, targetRevision, outcome: 'MERGED_PENDING_MAIN', mergeRevision,
      selectedFaultId: faultId, review: { testCommit, repairCommit, prUrl }, challenge: { status: 'COMPLETE', verdict: 'insufficient' },
      receipts: [{ ...receipt('kill-1'), kind: 'MUTATION_KILL', faultId, replay: 1, runId: 'kill-run-1', result: 'FAILED' },
        { ...receipt('gate'), kind: 'SONAR_GATE', repairRevision: repairCommit, result: 'PENDING' }],
    });
    expect(stages.ORIGINAL_SONAR_FINDING).toMatchObject({ status: 'MISSING', evidenceRefs: [] });
    expect(stages.AUTHORIZED_SOURCE_REPAIR?.status).toBe('MISSING');
    expect(stages.TEST_REMOVAL_CONTROL?.status).toBe('MISSING');
    expect(stages.FIRST_MUTATION_KILL?.status).toBe('FAILED');
    expect(stages.SECOND_MUTATION_KILL?.status).toBe('MISSING');
    expect(stages.CHALLENGER_VERDICT?.status).toBe('HELD');
    expect(stages.GITHUB_PR_AND_CI?.status).toBe('PENDING');
    expect(stages.SONAR_QUALITY_GATE?.status).toBe('PENDING');
    expect(stages.CONFIRMED_POST_MERGE?.status).toBe('PENDING');
  });

  it('does not fill granular proof or gate stages from approval, aggregate mutation results, or a final fixed outcome', () => {
    const { receipts: _receipts, ...evidence } = completedRepair();
    const stages = observations(evidence);
    expect(stages.AUTHORIZED_SOURCE_REPAIR?.status).toBe('COMPLETED');
    expect(stages.CONFIRMED_POST_MERGE?.status).toBe('COMPLETED');
    for (const key of ['NAMED_ASSERTION', 'FIRST_MUTATION_KILL', 'SECOND_MUTATION_KILL', 'TEST_REMOVAL_CONTROL',
      'REPAIRED_SOURCE_VERIFICATION', 'MAPPED_FAULT_VERIFICATION', 'SONAR_QUALITY_GATE']) {
      expect(stages[key]?.status).toBe('MISSING');
    }
    expect(observations({ caseId, outcome: 'CONFIRMED_FIXED' }).CONFIRMED_POST_MERGE?.status).toBe('MISSING');
  });

  it('rejects cross-case, cross-revision, wrong-fault and mismatched CI attestations', () => {
    const evidence = completedRepair();
    const invalid: MutationProofReceipt[] = [
      { ...receipt('other-case'), kind: 'SOURCE_DECISION', caseId: 'other-case' },
      { ...receipt('stale'), kind: 'NAMED_ASSERTION', faultId, targetRevision: repairCommit },
      { ...receipt('other-fault'), kind: 'TEST_REMOVAL_CONTROL', faultId: 'other-fault' },
      { ...receipt('wrong-repair'), kind: 'SONAR_GATE', repairRevision: testCommit },
      { ...receipt('other-pr'), kind: 'CI_CHECK', prUrl: 'https://github.com/example/project/pull/43', repairRevision: repairCommit },
    ];
    const stages = observations({ ...evidence, receipts: invalid });
    for (const key of ['AFFECTED_SOURCE_DECISION', 'NAMED_ASSERTION', 'TEST_REMOVAL_CONTROL', 'SONAR_QUALITY_GATE']) {
      expect(stages[key]?.status).toBe('MISSING');
    }
    expect(stages.GITHUB_PR_AND_CI?.status).toBe('PENDING');
    expect(observations({ ...evidence, targetRevision: '1'.repeat(40) }).LOCKED_TEST_DIGEST?.status).toBe('MISSING');
  });

  it('does not accept the same kill run or Git commit twice', () => {
    const evidence = completedRepair();
    const stages = observations({ ...evidence, review: { testCommit, repairCommit: testCommit }, receipts: [
      { ...receipt('kill-1'), kind: 'MUTATION_KILL', faultId, replay: 1, runId: 'same-run' },
      { ...receipt('kill-2'), kind: 'MUTATION_KILL', faultId, replay: 2, runId: 'same-run' },
    ] });
    expect(stages.FIRST_MUTATION_KILL?.status).toBe('HELD');
    expect(stages.SECOND_MUTATION_KILL?.status).toBe('HELD');
    expect(stages.SEPARATE_GIT_COMMITS?.status).toBe('FAILED');
  });
});
