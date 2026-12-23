import { createHash } from 'node:crypto';
import { z } from 'zod';
import { InvestigatorDiagnosisSchema, investigatorEvidenceRef, investigatorIdentifier, investigatorStage,
  type InvestigatorDiagnosis } from '../../domain/src/investigator-diagnosis.js';
import { scanForLeaks } from '../../reports/src/redact.js';

type Category = InvestigatorDiagnosis['category'];
type Retry = InvestigatorDiagnosis['retryClassification'];
type Finding = readonly [category: Category, retry: Retry, fact: string, missing: string, action: string];
const infra = ['INFRASTRUCTURE_FAILURE', 'INFRA_RETRY', 'The execution window expired before a conclusive receipt was recorded.',
  'A completed execution receipt for the failed stage.', 'Confirm the prior attempt has stopped, then schedule fresh capacity without bypassing its gates.'] as const;
const proof = ['MUTATION_PROOF_FAILURE', 'HUMAN_REVIEW', 'The required mutation proof was not established.',
  'A clean baseline, both bound mutation kills and the test-removal control.', 'Inspect the bound replay receipts and repair the test proof before considering a source edit.'] as const;
const authorization = ['AUTHORIZATION_FAILURE', 'DO_NOT_RETRY', 'The source permission check did not authorize this repair.',
  'A current permission decision matching the case revision and locked tests.', 'Re-establish authorization against the current revision; do not reuse the rejected permit.'] as const;
const model = ['MODEL_FAILURE', 'SAFE_RETRY', 'The model decision did not yield an accepted structured result.',
  'An accepted structured decision from an authorized model attempt.', 'Review the recorded model outcome; consider a fresh bounded decision only after the original dispatch is resolved.'] as const;
const behavior = ['BEHAVIORAL_DIFFERENCE', 'HUMAN_REVIEW', 'The independent comparison reported a behavioral difference.',
  'An authorized, sanitized description of the differing behavior.', 'Have an operator review the public behavioral difference; do not repeat or expose sealed comparisons.'] as const;
const external = ['EXTERNAL_SERVICE_FAILURE', 'INFRA_RETRY', 'The external service did not supply the required result.',
  'The provider’s current result and any reconciliation receipt for this operation.', 'Reconcile the prior effect read-only before deciding whether an operator should retry.'] as const;
const rules = {
  DEADLINE_EXPIRED: infra, PUBLICATION_DEADLINE_EXPIRED: infra,
  WORKER_TIMEOUT: ['INFRASTRUCTURE_FAILURE', 'INFRA_RETRY', 'The worker timed out.', 'A worker termination and final execution receipt.',
    'Verify the worker exited and inspect the scope before rescheduling.'],
  INFRA_FAILED: ['INFRASTRUCTURE_FAILURE', 'INFRA_RETRY', 'The controller recorded an infrastructure failure; the failing component is not identified.',
    'A sanitized worker or runner failure receipt.', 'Check runner availability and the last completed journal operation before rescheduling.'],
  INVALID_AGENT_OUTPUT: model, MODEL_UNAVAILABLE: model,
  MODEL_DECISION_UNCERTAIN: ['MODEL_FAILURE', 'HUMAN_REVIEW', 'The prior model dispatch outcome is uncertain.',
    'A final model decision receipt or confirmation of an undispatched attempt.', 'Reconcile the prior dispatch; do not send a replacement on uncertainty.'],
  PROOF_DENIED: proof, PROVER_UNVERIFIED: proof, PROOF_REJECTED: proof, NO_VERIFIED_GAP: proof,
  MAPPED_FAULT_DENIED: proof, MAPPED_FAULT_MISSING: proof, VERIFICATION_INSUFFICIENT: proof,
  PERMISSION_DENIED: authorization, PERMISSION_REVOKED: authorization, TEST_LOCK_MISSING_OR_INVALID: authorization,
  BEHAVIOR_DIFFERENCE: behavior, REVIEWER_DENIED: ['UNKNOWN', 'HUMAN_REVIEW', 'Independent review did not accept the candidate; a specific difference is not confirmed.',
    'An executed public comparison verdict.', 'Review the independent verdict; keep the repair held until the evidence is conclusive.'],
  EXTERNAL_SERVICE_FAILURE: external, REMOTE_UNAVAILABLE: external, RATE_LIMITED: external, CI_UNAVAILABLE: external, SONAR_UNAVAILABLE: external,
  WRITER_RECONCILIATION_REQUIRED: ['INFRASTRUCTURE_FAILURE', 'HUMAN_REVIEW', 'A prior writer attempt has an uncertain outcome.',
    'A reconciled writer receipt for the existing attempt.', 'Inspect the existing attempt without relaunching the writer.'],
  BUDGET_EXHAUSTED: ['AUTHORIZATION_FAILURE', 'DO_NOT_RETRY', 'The recorded budget prevented continuation; no policy bypass is authorized.',
    'An operator-approved new budget window, if continuation is warranted.', 'Defer the case; do not consume another agent’s budget.'],
  UNAUTHORIZED_DIFF: ['POLICY_VIOLATION', 'DO_NOT_RETRY', 'The observed edit exceeded its authorized scope.',
    'A new independently checked diff within the approved paths.', 'Preserve evidence and review the scope violation before allowing any new edit.'],
  SEALED_PLAN_MISMATCH: ['AUTHORIZATION_FAILURE', 'DO_NOT_RETRY', 'The controller rejected a binding for independent verification.',
    'A public binding check for the current case and revision.', 'Do not reuse the rejected binding or disclose any sealed material.'],
} as const satisfies Record<string, Finding>;

type ReasonCode = keyof typeof rules;
export function publicInvestigatorReason(reason: string): ReasonCode | undefined {
  return Object.hasOwn(rules, reason) ? reason as ReasonCode : undefined;
}

const publicInput = z.strictObject({
  shiftId: investigatorIdentifier, caseId: investigatorIdentifier, revision: investigatorIdentifier, failedStage: investigatorStage,
  reasonCode: z.custom<ReasonCode>(value => typeof value === 'string' && publicInvestigatorReason(value) !== undefined).optional(),
  proof: z.enum(['COVERED_SURVIVOR', 'NEWLY_CAUGHT', 'UNPROVEN']).optional(),
  permission: z.enum(['APPROVED', 'DENIED']).optional(),
  challenge: z.enum(['pass', 'fail', 'insufficient']).optional(),
  publication: z.enum(['PR_PENDING', 'CLOSED_UNMERGED', 'MERGED_PENDING_MAIN']).optional(),
}).readonly();
export type InvestigatorPublicInput = z.input<typeof publicInput>;
export type InvestigatorEvidenceInput = Readonly<z.output<typeof publicInput> & {
  evidenceRefs: readonly z.infer<typeof investigatorEvidenceRef>[]; evidenceDigest: string;
}>;

/** Strict, closed boundary: no notes, raw artifacts, credentials, witnesses, comparison inputs, or unknown nested fields. */
export function buildInvestigatorEvidenceInput(raw: unknown): InvestigatorEvidenceInput | undefined {
  const parsed = publicInput.safeParse(raw);
  if (!parsed.success) return undefined;
  // Explicit order makes the key independent of property order and omits undefined optional fields.
  const { shiftId, caseId, revision, failedStage, reasonCode, proof, permission, challenge, publication } = parsed.data;
  const data = { shiftId, caseId, revision, failedStage, reasonCode, proof, permission, challenge, publication };
  const text = JSON.stringify(data);
  if (scanForLeaks(text).length) return undefined;
  const evidenceRefs: z.infer<typeof investigatorEvidenceRef>[] = [];
  if (reasonCode) evidenceRefs.push('outcome.json#reason');
  if (proof) evidenceRefs.push('outcome.json#faults');
  if (permission) evidenceRefs.push('outcome.json#permissionDecisionSnapshot/recorded');
  if (challenge) evidenceRefs.push('challenge.json#verdict');
  if (publication) evidenceRefs.push('outcome.json#outcome');
  return Object.freeze({ ...data, evidenceRefs: Object.freeze(evidenceRefs),
    evidenceDigest: createHash('sha256').update(`investigator-evidence/v1\n${text}`).digest('hex') });
}

export function diagnoseCaseDeterministically(input: InvestigatorEvidenceInput): InvestigatorDiagnosis {
  const observed = input.reasonCode ? rules[input.reasonCode] : undefined;
  const finding: Finding | undefined = input.challenge === 'fail' && input.failedStage === 'CHALLENGER' ? behavior :
    input.permission === 'DENIED' && input.failedStage === 'SOURCE_REPAIR' ? authorization : observed;
  const [category, retryClassification, fact, missing, recommendedAction] = finding ?? ['UNKNOWN', 'HUMAN_REVIEW',
    `The ${input.failedStage} stage did not complete; the public receipts do not identify the cause.`,
    `The terminal reason and last completed receipt for ${input.failedStage}.`, 'Use the last completed receipt to locate the first unchecked requirement before an operator considers retry.'];
  const detail = input.proof === 'COVERED_SURVIVOR' ? 'A covered survivor is recorded, but it does not prove both strengthened-test kills.' :
    input.challenge === 'insufficient' ? 'The independent comparison was inconclusive, not a confirmed behavioral difference.' : undefined;
  return InvestigatorDiagnosisSchema.parse({ caseId: input.caseId, failedStage: input.failedStage, category, diagnosis: fact,
    confirmedCauses: finding ? [fact] : [], hypotheses: !finding && input.failedStage === 'MUTATION_PROOF'
      ? ['The failed stage may be missing a bound replay or removal-control receipt.'] : [], evidenceRefs: input.evidenceRefs,
    missingEvidence: detail ? [missing, detail] : [missing], retryClassification, recommendedAction,
    diagnosisSource: 'DETERMINISTIC_FALLBACK', evidenceDigest: input.evidenceDigest });
}
