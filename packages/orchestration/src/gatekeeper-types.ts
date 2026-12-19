import { z } from 'zod';
import { caseBranch, caseKey, gitSha, opaqueId, ownerApproval, positiveInt, projectKeySchema, repository, scannerTaskSchema, sonarGateSchema, workflowPath } from '@safety-net/integrations';
import { artifactDigestSchema } from './handoff.js';

const checkProvider = z.strictObject({ name: z.string().min(1).max(160), appId: positiveInt, slug: opaqueId });
export const gatekeeperPolicy = z.strictObject({ repo: repository, project: projectKeySchema, workflowId: positiveInt, workflowPath,
  ownerId: positiveInt, sonarCheck: checkProvider, verificationApp: checkProvider.omit({ name: true }),
  requiredChecks: z.array(checkProvider).optional() });
export type GatekeeperPolicy = z.infer<typeof gatekeeperPolicy>;

/** Trusted controller receipt from the local Prover/Challenger and engineering gates, not PR/worker input. */
const authorizedPath = z.string().regex(/^[a-zA-Z0-9_./-]{1,500}$/)
  .refine(path => !path.split('/').some(part => !part || part === '..' || part === '.'));

export const verifiedCandidate = z.strictObject({ caseId: caseKey, repo: repository, project: projectKeySchema,
  baseSha: gitSha, headSha: gitSha, testedTree: gitSha, prover: artifactDigestSchema, challenger: artifactDigestSchema,
  permissionId: z.string().min(1).max(240), issueKey: opaqueId, rule: z.string().regex(/^[a-zA-Z0-9_.-]+:[a-zA-Z0-9_.-]+$/),
  sourcePath: authorizedPath, testPath: authorizedPath.optional(),
});
export type VerifiedCandidate = z.infer<typeof verifiedCandidate>;

export const scanBinding = z.strictObject({ repo: repository, project: projectKeySchema, pr: positiveInt, headSha: gitSha,
  baseSha: gitSha, testedTree: gitSha, runId: positiveInt, attempt: positiveInt, scanner: scannerTaskSchema,
  mergeSnapshotSha: gitSha.nullable(), deadline: positiveInt, sonarCheck: checkProvider });
export type ScanBinding = z.infer<typeof scanBinding>;

const gateEvidence = sonarGateSchema.strict().extend({ analysisId: opaqueId });
const approvalReceipt = z.strictObject({ headSha: gitSha, baseSha: gitSha, testedTree: gitSha, runId: positiveInt, attempt: positiveInt,
  sonarCheckId: positiveInt, verificationCheckId: positiveInt, analysisId: opaqueId, ownerReview: ownerApproval,
  mergedAt: z.iso.datetime() });
export type ApprovalReceipt = z.infer<typeof approvalReceipt>;
export const reviewRecord = z.strictObject({ schemaVersion: z.literal(1), candidate: verifiedCandidate, policy: gatekeeperPolicy,
  branch: caseBranch, previousHead: gitSha.optional(), pr: positiveInt.optional(), prUrl: z.url().optional(),
  state: z.enum(['PR_PENDING', 'READY_FOR_REVIEW', 'MERGED_PENDING_MAIN', 'CONFIRMED_FIXED', 'CLOSED_UNMERGED']),
  invalidatedAt: z.number().int().nonnegative().optional(), scan: scanBinding.optional(), gate: gateEvidence.optional(),
  evidenceDigest: artifactDigestSchema.optional(), checkGeneration: positiveInt.optional(), testReworkRequired: z.literal(true).optional(),
  sonarCheckId: positiveInt.optional(), verificationCheckId: positiveInt.optional(), mergeSha: gitSha.optional(), approval: approvalReceipt.optional(),
  mainAnalysisId: opaqueId.optional(), confirmedIssueStatus: z.literal('FIXED').optional(),
});
export type ReviewRecord = z.infer<typeof reviewRecord>;
export type GatekeeperState = ReviewRecord['state'];

export type Rework = {
  metrics: string[];
  findings: { rule: string; file: string; line?: number }[];
} & ({ role: 'Net Builder'; reason: 'COVERAGE_OR_TESTS'; requiresOriginalSourceProof: true } |
  { role: 'Fixer'; reason: 'PRODUCTION_RULE' });

export type GatekeeperResult = {
  state: GatekeeperState; disposition: 'ADVANCED' | 'WAIT' | 'BACKOFF' | 'HOLD' | 'REWORK' | 'UNCHANGED';
  reason: string; retryAfterMs?: number; pr?: number; routes?: Rework[];
};
