import { z } from 'zod';

export const INVESTIGATOR_HANDOFF = 'DIAGNOSE_PUBLIC_FAILURE';
export const INVESTIGATOR_ARTIFACT = 'public-investigator-evidence';

export const investigatorIdentifier = z.string().min(1).max(160).regex(/^[\w][\w./:@-]*$/u);
export const investigatorStage = z.enum(['SCOUT', 'HISTORY', 'BASELINE', 'TEST_BUILD', 'MUTATION_PROOF', 'SOURCE_REPAIR',
  'CHALLENGER', 'PUBLICATION', 'POST_MERGE', 'UNKNOWN']);
const message = z.string().trim().min(1).max(360).refine(value => !/[\r\n\0]/u.test(value));
const messages = z.array(message).max(8).readonly();
export const investigatorEvidenceRef = z.enum(['outcome.json#reason', 'outcome.json#faults',
  'outcome.json#permissionDecisionSnapshot/recorded', 'challenge.json#verdict', 'outcome.json#outcome']);

export const InvestigatorDiagnosisSchema = z.strictObject({
  caseId: investigatorIdentifier,
  failedStage: investigatorStage,
  category: z.enum(['INFRASTRUCTURE_FAILURE', 'MODEL_FAILURE', 'MUTATION_PROOF_FAILURE', 'BEHAVIORAL_DIFFERENCE',
    'AUTHORIZATION_FAILURE', 'EXTERNAL_SERVICE_FAILURE', 'POLICY_VIOLATION', 'UNKNOWN']),
  diagnosis: message,
  confirmedCauses: messages,
  hypotheses: messages,
  evidenceRefs: z.array(investigatorEvidenceRef).max(5).refine(refs => refs.length === new Set(refs).size).readonly(),
  missingEvidence: messages,
  retryClassification: z.enum(['SAFE_RETRY', 'INFRA_RETRY', 'HUMAN_REVIEW', 'DO_NOT_RETRY']),
  recommendedAction: message,
  diagnosisSource: z.enum(['MODEL', 'DETERMINISTIC_FALLBACK']),
  evidenceDigest: z.string().regex(/^[a-f0-9]{64}$/u),
}).readonly();
export type InvestigatorDiagnosis = z.infer<typeof InvestigatorDiagnosisSchema>;
