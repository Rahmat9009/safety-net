import { z } from 'zod';

// Public identifiers only. No free-form reasons, run logs, test names or input values.
const identifier = z.string().max(256).regex(/^[\w@][\w@.:/#-]*$/u);
const repoPath = z.string().max(512).regex(/^[\w@.-]+(?:\/[\w@.-]+)*$/u)
  .refine(path => path.split('/').every(part => part !== '.' && part !== '..'));
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const binding = z.strictObject({
  caseId: identifier, issueKey: identifier, caseRevision: identifier,
  targetRevision: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u),
  symbol: identifier, testPath: repoPath, sourcePath: repoPath,
  lockedTestTreeDigest: digest, environmentDigest: digest,
  requiredFaultIds: z.array(digest).min(1).max(3).refine(ids => new Set(ids).size === ids.length).readonly(),
});
export type PermissionDecisionBinding = Readonly<z.infer<typeof binding>>;

const receiptBinding = binding.readonly();
const status = z.enum(['VALID', 'INVALID', 'NOT_RUN']);
const receipt = z.discriminatedUnion('id', [
  z.strictObject({ id: z.literal('mutation-proof'), kind: z.literal('MUTATION_PROOF'), required: z.literal(true), status, binding: receiptBinding }),
  z.strictObject({ id: z.literal('test-lock'), kind: z.literal('TEST_LOCK'), required: z.literal(true), status, binding: receiptBinding }),
  z.strictObject({ id: z.literal('required-verification'), kind: z.literal('REQUIRED_VERIFICATION'), required: z.literal(true), status, binding: receiptBinding }),
  z.strictObject({ id: z.literal('baseline-corroboration'), kind: z.literal('BASELINE_CORROBORATION'), required: z.literal(false), status, binding: receiptBinding }),
]).readonly();
export type ProofReceiptSummary = z.infer<typeof receipt>;

const recordedDecision = z.discriminatedUnion('verdict', [
  z.strictObject({ verdict: z.literal('APPROVED'), reason: z.literal('PERMISSION_GRANTED') }),
  z.strictObject({ verdict: z.literal('DENIED'), reason: z.enum(['PROOF_DENIED', 'TEST_LOCK_MISSING_OR_INVALID', 'REQUIRED_VERIFICATION_MISSING_OR_INVALID']) }),
]).readonly();
export type RecordedPermissionDecision = z.infer<typeof recordedDecision>;

export const permissionDecisionSnapshotSchema = binding.extend({
  policyVersion: z.literal('m3-net-builders-v1'),
  receipts: z.array(receipt).max(4).readonly(),
  recorded: recordedDecision,
  recordedAtUtc: z.iso.datetime({ precision: 3 }),
}).readonly();
export type PermissionDecisionSnapshot = z.infer<typeof permissionDecisionSnapshotSchema>;
