import { permissionDecisionSnapshotSchema, type PermissionDecisionSnapshot, type ProofReceiptSummary } from '../../domain/src/permission-decision-evidence.js';
import type { CaseEvidence } from './model.js';

export const MUTATION_PROOF_STAGES = Object.freeze([
  'ORIGINAL_SONAR_FINDING', 'AFFECTED_SOURCE_DECISION', 'SELECTED_MUTATION', 'BASELINE_MUTANT_SURVIVAL',
  'BASELINE_TEST_BEHAVIOR', 'GENERATED_REGRESSION_TEST', 'NAMED_ASSERTION', 'FIRST_MUTATION_KILL',
  'SECOND_MUTATION_KILL', 'TEST_REMOVAL_CONTROL', 'LOCKED_TEST_DIGEST', 'AUTHORIZED_SOURCE_REPAIR',
  'REPAIRED_SOURCE_VERIFICATION', 'MAPPED_FAULT_VERIFICATION', 'CHALLENGER_VERDICT', 'SEPARATE_GIT_COMMITS',
  'GITHUB_PR_AND_CI', 'SONAR_QUALITY_GATE', 'CONFIRMED_POST_MERGE',
] as const);
export type MutationProofStage = typeof MUTATION_PROOF_STAGES[number];
export type MutationProofStatus = 'COMPLETED' | 'PENDING' | 'HELD' | 'FAILED' | 'MISSING';

interface ReceiptBase {
  readonly caseId: string;
  readonly targetRevision: string;
  readonly evidenceRef: string;
  /** Explicit conclusion from the underlying public artifact, not inferred from case outcome. */
  readonly result: 'VERIFIED' | 'PENDING' | 'HELD' | 'FAILED';
}

/** Granular public attestations that schema-v1 outcomes do not carry on their own. */
export type MutationProofReceipt = ReceiptBase & (
  | { readonly kind: 'SOURCE_DECISION' | 'BASELINE_TEST_BEHAVIOR' | 'REGRESSION_TEST_EDIT' }
  | { readonly kind: 'MUTATION_SELECTION' | 'BASELINE_MUTANT_SURVIVAL' | 'NAMED_ASSERTION' | 'TEST_REMOVAL_CONTROL'; readonly faultId: string }
  | { readonly kind: 'MUTATION_KILL'; readonly faultId: string; readonly replay: 1 | 2; readonly runId: string }
  | { readonly kind: 'REPAIRED_SOURCE_CHECK' | 'SONAR_GATE'; readonly repairRevision: string }
  | { readonly kind: 'MAPPED_FAULT_CHECK'; readonly faultId: string; readonly repairRevision: string }
  | { readonly kind: 'CI_CHECK'; readonly prUrl: string; readonly repairRevision: string }
);

type CaseReview = NonNullable<CaseEvidence['review']>;
type CaseFault = NonNullable<CaseEvidence['faults']>[number];

/** Structural adapter: an existing public case is directly usable, even without extra receipts. */
export interface MutationProofCaseEvidence {
  readonly caseId: string;
  readonly outcome?: CaseEvidence['outcome'];
  readonly issue?: CaseEvidence['issue'];
  readonly symbol?: CaseEvidence['symbol'];
  readonly mergeRevision?: CaseEvidence['mergeRevision'];
  readonly review?: Readonly<Pick<CaseReview, 'newTest' | 'testCommit' | 'repairCommit' | 'prUrl'>> | undefined;
  readonly faults?: readonly Readonly<CaseFault>[] | undefined;
  readonly challenge?: Readonly<NonNullable<CaseEvidence['challenge']>> | undefined;
  readonly permissionDecisionSnapshot?: CaseEvidence['permissionDecisionSnapshot'];
  readonly targetRevision?: string;
  readonly selectedFaultId?: string;
  readonly receipts?: readonly MutationProofReceipt[];
}

export interface MutationProofStageProjection {
  readonly stage: MutationProofStage;
  readonly status: MutationProofStatus;
  readonly evidenceRefs: readonly string[];
  readonly detail: string;
}

export interface MutationProofProjection {
  readonly caseId: string;
  readonly faultId: string | null;
  readonly stages: readonly MutationProofStageProjection[];
}

type Observation = Omit<MutationProofStageProjection, 'stage'>;
const textOrder = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const revision = (value: string | undefined): value is string => !!value && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(value);
const present = (value: string | undefined): value is string => !!value?.trim();
const observation = (status: MutationProofStatus, detail: string, ...refs: string[]): Observation => ({
  status, detail, evidenceRefs: [...new Set(refs)].sort((a, b) => textOrder(a, b)),
});
const missing = (artifact: string) => observation('MISSING', `No ${artifact} evidence was recorded for this case or fault.`);

function usableSnapshot(evidence: MutationProofCaseEvidence, supplied?: PermissionDecisionSnapshot): PermissionDecisionSnapshot | undefined {
  const parsed = permissionDecisionSnapshotSchema.safeParse(supplied ?? evidence.permissionDecisionSnapshot);
  if (!parsed.success) return undefined;
  const snap = parsed.data;
  const expectedRevision = evidence.targetRevision ?? evidence.permissionDecisionSnapshot?.targetRevision;
  if (snap.caseId !== evidence.caseId || (expectedRevision !== undefined && expectedRevision !== snap.targetRevision) ||
      (evidence.issue !== undefined && evidence.issue !== snap.issueKey) || (evidence.symbol !== undefined && evidence.symbol !== snap.symbol) ||
      new Set(snap.receipts.map(({ id }) => id)).size !== snap.receipts.length) return undefined;
  const fields = ['caseId', 'issueKey', 'symbol', 'caseRevision', 'targetRevision', 'testPath', 'sourcePath', 'lockedTestTreeDigest', 'environmentDigest'] as const;
  return snap.receipts.every(({ binding }) => fields.every(field => binding[field] === snap[field]) &&
    binding.requiredFaultIds.length === snap.requiredFaultIds.length && binding.requiredFaultIds.every(id => snap.requiredFaultIds.includes(id)))
    ? snap : undefined;
}

function permissionReceipt(snapshot: PermissionDecisionSnapshot | undefined, id: ProofReceiptSummary['id'], artifact: string): Observation {
  const receipt = snapshot?.receipts.find(row => row.id === id);
  if (!receipt) return missing(artifact);
  const status = receipt.status === 'VALID' ? 'COMPLETED' : receipt.status === 'INVALID' ? 'FAILED' : 'PENDING';
  return observation(status, `Decision-time ${artifact} receipt: ${receipt.status}.`, `outcome.json#permissionDecisionSnapshot/receipts/${id}`);
}

function receiptObservation(receipts: readonly MutationProofReceipt[], artifact: string): Observation {
  if (!receipts.length) return missing(artifact);
  const statuses = receipts.map(receipt => receipt.result);
  const status = statuses.includes('FAILED') ? 'FAILED' : statuses.includes('HELD') ? 'HELD' :
    statuses.includes('VERIFIED') ? 'COMPLETED' : 'PENDING';
  return observation(status, `${artifact}: ${status.toLowerCase()}.`, ...receipts.map(receipt => receipt.evidenceRef));
}

function gitCommits(review: MutationProofCaseEvidence['review']): Observation {
  const { testCommit, repairCommit } = review ?? {};
  if (!present(testCommit) && !present(repairCommit)) return missing('separate Git commits');
  const refs = [...(present(testCommit) ? ['outcome.json#review/testCommit'] : []),
    ...(present(repairCommit) ? ['outcome.json#review/repairCommit'] : [])];
  if ((present(testCommit) && !revision(testCommit)) || (present(repairCommit) && !revision(repairCommit)) || testCommit === repairCommit) {
    return observation('FAILED', 'Commit A and Commit B are not recorded as distinct valid revisions.', ...refs);
  }
  return observation(revision(testCommit) && revision(repairCommit) ? 'COMPLETED' : 'PENDING',
    `Commit A (tests): ${testCommit || 'not recorded'}; Commit B (repair): ${repairCommit || 'not recorded'}.`, ...refs);
}

function postMerge(evidence: MutationProofCaseEvidence): Observation {
  if (evidence.outcome === 'CONFIRMED_FIXED' && revision(evidence.mergeRevision)) {
    return observation('COMPLETED', 'Post-merge confirmation is recorded for the merge revision.', 'outcome.json#outcome', 'outcome.json#mergeRevision');
  }
  if (evidence.outcome === 'MERGED_PENDING_MAIN') {
    return observation('PENDING', 'Merge reported; post-merge confirmation is still pending.', 'outcome.json#outcome');
  }
  return missing('revision-bound post-merge confirmation');
}

function challenger(challenge: MutationProofCaseEvidence['challenge']): Observation {
  if (!challenge) return missing('Challenger verdict');
  if (challenge.status === 'NOT_RUN') return observation('PENDING', 'The Challenger review was not run.', 'challenge.json#status');
  const verdict = challenge.verdict;
  return observation(verdict === 'pass' ? 'COMPLETED' : verdict === 'fail' ? 'FAILED' : 'HELD',
    `Recorded Challenger verdict: ${verdict}.`, 'challenge.json#verdict');
}

function githubPr(prUrl: string | undefined, receipts: readonly MutationProofReceipt[]): Observation {
  if (!prUrl || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\/?$/u.test(prUrl)) return missing('GitHub pull request and CI');
  const ci = receiptObservation(receipts.filter(row => row.kind === 'CI_CHECK' && row.prUrl.replace(/\/$/u, '') === prUrl.replace(/\/$/u, '')), 'PR CI conclusion');
  return observation(ci.status === 'MISSING' ? 'PENDING' : ci.status, `GitHub PR recorded. ${ci.detail}`,
    'outcome.json#review/prUrl', ...ci.evidenceRefs);
}

function defaultFault(evidence: MutationProofCaseEvidence, snapshot: PermissionDecisionSnapshot | undefined,
  receipts: readonly MutationProofReceipt[]): string | null {
  if (present(evidence.selectedFaultId)) return evidence.selectedFaultId;
  const ordered = (ids: readonly string[]) => [...ids].sort((a, b) => textOrder(a, b))[0];
  const caught = (evidence.faults ?? []).filter(row => row.disposition === 'NEWLY_CAUGHT' &&
    (!snapshot || snapshot.requiredFaultIds.includes(row.faultId)));
  const survivors = (evidence.faults ?? []).filter(row => row.disposition === 'COVERED_SURVIVOR');
  return ordered(caught.map(row => row.faultId)) ?? ordered(snapshot?.requiredFaultIds ?? []) ??
    ordered(receipts.flatMap(row => row.kind === 'MUTATION_SELECTION' && row.result === 'VERIFIED' ? [row.faultId] : [])) ??
    ordered(survivors.map(row => row.faultId)) ?? null;
}

/** Project one fault's experiment and its case's later repair evidence without replaying or inferring any checks. */
export function projectMutationProof(evidence: MutationProofCaseEvidence, permissionSnapshot?: PermissionDecisionSnapshot): MutationProofProjection {
  const snapshot = usableSnapshot(evidence, permissionSnapshot);
  const targetRevision = evidence.targetRevision ?? snapshot?.targetRevision;
  const repairCommit = evidence.review?.repairCommit;
  const receipts = (evidence.receipts ?? []).filter(row => row.caseId === evidence.caseId && revision(targetRevision) &&
    row.targetRevision === targetRevision && present(row.evidenceRef) && (!('repairRevision' in row) ||
    (revision(repairCommit) && repairCommit === row.repairRevision)));
  const faultId = defaultFault(evidence, snapshot, receipts);
  const faultReceipts = receipts.filter(row => !('faultId' in row) || row.faultId === faultId);
  const verify = (kind: MutationProofReceipt['kind'], artifact: string) => receiptObservation(faultReceipts.filter(row => row.kind === kind), artifact);
  const fault = evidence.faults?.find(row => row.faultId === faultId &&
    (row.disposition === 'COVERED_SURVIVOR' || row.disposition === 'NEWLY_CAUGHT') && present(row.baselineSurvival));
  const kill = (replay: 1 | 2) => faultReceipts.flatMap(row => row.kind === 'MUTATION_KILL' && row.replay === replay && present(row.runId) ? [row] : []);
  const first = kill(1);
  const second = kill(2);
  const sameRun = first.some(a => a.result === 'VERIFIED' && second.some(b => b.result === 'VERIFIED' &&
    (a.runId === b.runId || a.evidenceRef === b.evidenceRef)));
  const conflict = sameRun ? observation('HELD', 'The two mutation kills cite the same replay; independent kills are not established.',
    ...[...first, ...second].map(row => row.evidenceRef)) : undefined;
  const lock = permissionReceipt(snapshot, 'test-lock', 'test lock');
  const stages: Record<MutationProofStage, Observation> = {
    ORIGINAL_SONAR_FINDING: present(evidence.issue) ? observation('COMPLETED', 'The originating issue key is recorded.', 'outcome.json#issue') : missing('original Sonar finding'),
    AFFECTED_SOURCE_DECISION: verify('SOURCE_DECISION', 'affected source decision'),
    SELECTED_MUTATION: faultId && snapshot?.requiredFaultIds.includes(faultId)
      ? observation('COMPLETED', 'The selected fault is in the required decision-time fault set.', 'outcome.json#permissionDecisionSnapshot/requiredFaultIds')
      : verify('MUTATION_SELECTION', 'mutation selection'),
    BASELINE_MUTANT_SURVIVAL: fault ? observation('COMPLETED', 'The selected mutant was recorded surviving the unchanged tests.',
      `outcome.json#faults/${fault.faultId}/baselineSurvival`) : verify('BASELINE_MUTANT_SURVIVAL', 'baseline mutant survival'),
    BASELINE_TEST_BEHAVIOR: faultReceipts.some(row => row.kind === 'BASELINE_TEST_BEHAVIOR') ? verify('BASELINE_TEST_BEHAVIOR', 'baseline test behavior')
      : permissionReceipt(snapshot, 'baseline-corroboration', 'baseline suite result'),
    GENERATED_REGRESSION_TEST: present(evidence.review?.newTest) ? observation('COMPLETED', 'The generated regression test is named in the review evidence.',
      'outcome.json#review/newTest') : verify('REGRESSION_TEST_EDIT', 'generated regression test'),
    NAMED_ASSERTION: verify('NAMED_ASSERTION', 'named assertion'),
    FIRST_MUTATION_KILL: conflict ?? receiptObservation(first, 'first mutation kill'),
    SECOND_MUTATION_KILL: conflict ?? receiptObservation(second, 'second mutation kill'),
    TEST_REMOVAL_CONTROL: verify('TEST_REMOVAL_CONTROL', 'test-removal control'),
    LOCKED_TEST_DIGEST: lock.status === 'COMPLETED' && snapshot ? observation('COMPLETED', `Locked test digest: ${snapshot.lockedTestTreeDigest}.`,
      'outcome.json#permissionDecisionSnapshot/lockedTestTreeDigest', ...lock.evidenceRefs) : lock,
    AUTHORIZED_SOURCE_REPAIR: snapshot ? observation(snapshot.recorded.verdict === 'APPROVED' ? 'COMPLETED' : 'HELD',
      `Recorded source permission decision: ${snapshot.recorded.reason}.`, 'outcome.json#permissionDecisionSnapshot/recorded') : missing('source authorization'),
    REPAIRED_SOURCE_VERIFICATION: verify('REPAIRED_SOURCE_CHECK', 'repaired source verification'),
    MAPPED_FAULT_VERIFICATION: verify('MAPPED_FAULT_CHECK', 'mapped fault verification'),
    CHALLENGER_VERDICT: challenger(evidence.challenge),
    SEPARATE_GIT_COMMITS: gitCommits(evidence.review),
    GITHUB_PR_AND_CI: githubPr(evidence.review?.prUrl, receipts),
    SONAR_QUALITY_GATE: verify('SONAR_GATE', 'Sonar quality gate conclusion'),
    CONFIRMED_POST_MERGE: postMerge(evidence),
  };
  return Object.freeze({ caseId: evidence.caseId, faultId, stages: Object.freeze(MUTATION_PROOF_STAGES.map(stage => {
    const item = stages[stage];
    return Object.freeze({ stage, ...item, evidenceRefs: Object.freeze(item.evidenceRefs) });
  })) });
}
