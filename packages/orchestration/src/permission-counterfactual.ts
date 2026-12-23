import {
  permissionDecisionSnapshotSchema, type PermissionDecisionBinding, type PermissionDecisionSnapshot,
  type ProofReceiptSummary, type RecordedPermissionDecision,
} from '../../domain/src/permission-decision-evidence.js';

export type { PermissionDecisionSnapshot, ProofReceiptSummary };

type Receipt = ProofReceiptSummary['id'];
type Status = ProofReceiptSummary['status'];
type Evidence = Readonly<Partial<Record<Receipt, Status>>>;
export const permissionPolicyVersion = 'm3-net-builders-v1';

/** Early exit before production performs the remaining private verification. */
export function evaluatePermissionPrerequisites(evidence: Evidence): Extract<RecordedPermissionDecision, { verdict: 'DENIED' }> | undefined {
  if (evidence['mutation-proof'] !== 'VALID') return { verdict: 'DENIED', reason: 'PROOF_DENIED' };
  if (evidence['test-lock'] !== 'VALID') return { verdict: 'DENIED', reason: 'TEST_LOCK_MISSING_OR_INVALID' };
  return undefined;
}

/** Production issuance policy, distinct from validation/consumption of an already-issued permit. */
export function evaluatePermissionIssuance(evidence: Evidence): RecordedPermissionDecision {
  const denied = evaluatePermissionPrerequisites(evidence);
  if (denied) return denied;
  if (evidence['required-verification'] !== 'VALID') {
    return { verdict: 'DENIED', reason: 'REQUIRED_VERIFICATION_MISSING_OR_INVALID' };
  }
  return { verdict: 'APPROVED', reason: 'PERMISSION_GRANTED' };
}

export function capturePermissionDecision(binding: PermissionDecisionBinding, evidence: Required<Evidence>,
  recorded: RecordedPermissionDecision, recordedAtMs: number): PermissionDecisionSnapshot | undefined {
  const result = permissionDecisionSnapshotSchema.safeParse({ ...binding, policyVersion: permissionPolicyVersion,
    recordedAtUtc: new Date(recordedAtMs).toISOString(), recorded, receipts: [
      { id: 'mutation-proof', kind: 'MUTATION_PROOF', required: true, status: evidence['mutation-proof'], binding },
      { id: 'test-lock', kind: 'TEST_LOCK', required: true, status: evidence['test-lock'], binding },
      { id: 'required-verification', kind: 'REQUIRED_VERIFICATION', required: true, status: evidence['required-verification'], binding },
      // The baseline result is already part of the aggregate mutation proof. This is a corroborating receipt only.
      { id: 'baseline-corroboration', kind: 'BASELINE_CORROBORATION', required: false, status: evidence['baseline-corroboration'], binding },
    ] });
  return result.success ? result.data : undefined;
}

export interface CounterfactualEvaluationRequest {
  readonly withheldReceiptId?: string | undefined;
  readonly caseId?: string;
  readonly caseRevision?: string;
  readonly targetRevision?: string;
}

type ReplayDecision = RecordedPermissionDecision | Readonly<{ verdict: 'DENIED'; reason: 'REVISION_MISMATCH' | 'EVIDENCE_BINDING_MISMATCH' }> |
  Readonly<{ verdict: 'UNAVAILABLE'; reason: 'HISTORICAL_INPUTS_MISSING_OR_INVALID' | 'RECORDED_DECISION_MISMATCH' | 'UNKNOWN_RECEIPT' }>;

export interface CounterfactualEvaluationResult {
  readonly isHypothetical: true;
  readonly decisionMode: 'COUNTERFACTUAL_REPLAY';
  readonly recorded: RecordedPermissionDecision | null;
  readonly hypothetical: ReplayDecision;
}

function sameEvidenceBinding(a: PermissionDecisionBinding, b: PermissionDecisionBinding): boolean {
  return a.caseId === b.caseId && a.issueKey === b.issueKey && a.symbol === b.symbol && a.testPath === b.testPath &&
    a.sourcePath === b.sourcePath && a.lockedTestTreeDigest === b.lockedTestTreeDigest && a.environmentDigest === b.environmentDigest &&
    a.requiredFaultIds.length === b.requiredFaultIds.length && a.requiredFaultIds.every(id => b.requiredFaultIds.includes(id));
}

/** Replay decision-time attestations, not raw proof runs, a current authorization, or a permit. */
export function evaluateCounterfactualPermission(snapshot: unknown,
  options: CounterfactualEvaluationRequest = {}): CounterfactualEvaluationResult {
  const parsed = permissionDecisionSnapshotSchema.safeParse(snapshot);
  const recorded = parsed.success ? parsed.data.recorded : null;
  const result = (hypothetical: ReplayDecision): CounterfactualEvaluationResult => Object.freeze({
    isHypothetical: true, decisionMode: 'COUNTERFACTUAL_REPLAY', recorded, hypothetical: Object.freeze(hypothetical),
  });
  const incomplete = () => result({ verdict: 'UNAVAILABLE', reason: 'HISTORICAL_INPUTS_MISSING_OR_INVALID' });
  if (!parsed.success) return incomplete();
  const original = parsed.data;
  if ((options.targetRevision !== undefined && options.targetRevision !== original.targetRevision) ||
      (options.caseRevision !== undefined && options.caseRevision !== original.caseRevision) ||
      original.receipts.some(({ binding }) => binding.targetRevision !== original.targetRevision || binding.caseRevision !== original.caseRevision)) {
    return result({ verdict: 'DENIED', reason: 'REVISION_MISMATCH' });
  }
  if ((options.caseId !== undefined && options.caseId !== original.caseId) ||
      original.receipts.some(({ binding }) => !sameEvidenceBinding(original, binding))) {
    return result({ verdict: 'DENIED', reason: 'EVIDENCE_BINDING_MISMATCH' });
  }
  const statuses: Partial<Record<Receipt, Status>> = {};
  for (const { id, status } of original.receipts) {
    if (Object.hasOwn(statuses, id)) return incomplete();
    statuses[id] = status;
  }
  if (statuses['mutation-proof'] === undefined || statuses['test-lock'] === undefined ||
      statuses['required-verification'] === undefined || statuses['baseline-corroboration'] === undefined) return incomplete();
  const originalDecision = evaluatePermissionIssuance(statuses);
  if (originalDecision.verdict !== original.recorded.verdict || originalDecision.reason !== original.recorded.reason) {
    return result({ verdict: 'UNAVAILABLE', reason: 'RECORDED_DECISION_MISMATCH' });
  }
  const { withheldReceiptId } = options;
  if (withheldReceiptId === undefined) return result(originalDecision);
  const withheld = original.receipts.find(({ id }) => id === withheldReceiptId);
  if (!withheld) return result({ verdict: 'UNAVAILABLE', reason: 'UNKNOWN_RECEIPT' });
  delete statuses[withheld.id];
  return result(evaluatePermissionIssuance(statuses));
}
